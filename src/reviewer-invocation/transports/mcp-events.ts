/**
 * Hardened MCP Events push transport adapter (K-WAKE-R2-010 D, F).
 *
 * - Enforces redirect-free outbound HTTP policy (`safeOutboundPost`).
 * - Tracks per-recipient delivery receipts (`reviewer_event_deliveries`) keyed
 *   by `(invocationId, subscriptionId, eventId)` so retrying a partially failed
 *   fanout NEVER resends to an already-accepted subscriber.
 * - Signs payloads with HMAC-SHA256 over `${timestamp}.${eventId}.${body}`.
 */
import {
  buildMetadataOnlyEventPayload,
  signEventWebhookPayload,
  type ReviewerEventSubscriptionStore,
} from "../event-subscriptions.js";
import { safeOutboundPost } from "../outbound-http-policy.js";
import { eventTypeForProtocol } from "../types.js";
import { retryAfterToRetryAt, type ReviewerTransportAdapter, type TransportDispatchOutcome } from "../transports.js";

export function createMcpEventsTransport(deps: {
  subscriptions: ReviewerEventSubscriptionStore;
  fetchImpl?: typeof fetch;
}): ReviewerTransportAdapter {
  return {
    transport: "mcp_events",
    async dispatch(invocation, context): Promise<TransportDispatchOutcome> {
      const eventType = eventTypeForProtocol(invocation.protocol);
      const subs = deps.subscriptions.findMatchingSubscriptions(eventType, invocation);
      if (subs.length === 0) {
        return {
          status: "failed",
          retryable: true,
          reason: `No active verified MCP event subscriptions matched ${eventType} for invocation ${invocation.id}.`,
        };
      }

      const eventId = `evt_${invocation.id}_e${invocation.routeEpoch}`;
      const alreadyAccepted = deps.subscriptions.getAcceptedSubscriptionIds(invocation.id, eventId);
      const payload = buildMetadataOnlyEventPayload(eventType, invocation, eventId);
      const body = JSON.stringify(payload);
      const timestamp = new Date().toISOString();
      const policy = deps.subscriptions.getOutboundPolicy();

      let acceptedCount = alreadyAccepted.size;
      let failedCount = 0;
      let uncertainCount = 0;
      let lastStatus: number | undefined;
      let lastError: string | undefined;

      for (const sub of subs) {
        // K-WAKE-R2-010 F: Never resend to a subscriber that already accepted this event!
        if (alreadyAccepted.has(sub.id)) continue;

        const secret = deps.subscriptions.getSigningSecret(sub.signingSecretRef);
        if (!secret) {
          failedCount++;
          deps.subscriptions.recordRecipientDelivery({
            invocationId: invocation.id,
            subscriptionId: sub.id,
            eventId,
            eventType,
            state: "failed",
            errorCode: "signing_secret_missing",
            errorReason: "Signing secret unavailable for subscription.",
          });
          continue;
        }

        const signature = signEventWebhookPayload(secret, timestamp, body, eventId);
        let recipientBoundaryCrossed = false;
        const res = await safeOutboundPost({
          url: sub.callbackUrl,
          policy,
          headers: {
            "content-type": "application/json",
            "x-kontrol-event-id": eventId,
            "x-kontrol-event-type": eventType,
            "x-kontrol-subscription-id": sub.id,
            "x-kontrol-timestamp": timestamp,
            "x-kontrol-signature": `sha256=${signature}`,
          },
          body,
          fetchImpl: deps.fetchImpl,
          // K-WAKE-R10-010 & R10-011: Revalidate BOTH live subscription state AND
          // broker authority immediately before wire transmission, and ONLY mark
          // per-recipient `dispatch_boundary_crossed` synchronously once all
          // pre-send checks succeed!
          beforeSend: () => {
            const subCheck = deps.subscriptions.revalidatePreparedRecipient({
              subscriptionId: sub.id,
              enrollmentId: sub.enrollmentId,
              enrollmentGeneration: sub.enrollmentGeneration,
              callbackUrl: sub.callbackUrl,
              signingSecretRef: sub.signingSecretRef,
              verifiedAt: sub.verifiedAt,
              updatedAt: sub.updatedAt,
              workspaceId: invocation.workspaceSessionId,
              routeId: invocation.routeId,
              protocol: invocation.protocol,
            });
            if (!subCheck.ok) return subCheck;
            if (context?.revalidateAuthority) {
              const authCheck = context.revalidateAuthority();
              if (!authCheck.ok) return authCheck;
            }
            deps.subscriptions.recordRecipientDelivery({
              invocationId: invocation.id,
              subscriptionId: sub.id,
              eventId,
              eventType,
              state: "dispatch_boundary_crossed",
            });
            recipientBoundaryCrossed = true;
            return { ok: true };
          },
        });

        if (!res.ok) {
          if (
            res.code === "dispatch_authority_changed"
            || res.code.endsWith("_before_dispatch")
          ) {
            deps.subscriptions.recordRecipientDelivery({
              invocationId: invocation.id,
              subscriptionId: sub.id,
              eventId,
              eventType,
              state: "failed",
              errorCode: res.code,
              errorReason: res.reason,
            });
            return {
              status: "blocked_auth",
              code: res.code,
              reason: res.reason,
            };
          }
          if (recipientBoundaryCrossed && res.ambiguous) {
            uncertainCount++;
            lastError = res.reason;
            deps.subscriptions.recordRecipientDelivery({
              invocationId: invocation.id,
              subscriptionId: sub.id,
              eventId,
              eventType,
              state: "uncertain",
              errorCode: res.code,
              errorReason: res.reason,
            });
          } else {
            failedCount++;
            lastError = res.reason;
            deps.subscriptions.recordRecipientDelivery({
              invocationId: invocation.id,
              subscriptionId: sub.id,
              eventId,
              eventType,
              state: "failed",
              errorCode: res.code,
              errorReason: res.reason,
            });
          }
          continue;
        }

        lastStatus = res.status;
        if (res.status === 429) {
          // K18-015: propagate the provider's Retry-After as the durable
          // quota recovery deadline (K18-003 semantics — never shortened).
          const retryAt = retryAfterToRetryAt(res.responseHeaders?.get("retry-after") ?? undefined);
          deps.subscriptions.recordRecipientDelivery({
            invocationId: invocation.id,
            subscriptionId: sub.id,
            eventId,
            eventType,
            state: "failed",
            httpStatus: 429,
            errorCode: "provider_rate_limited",
            errorReason: `HTTP 429 for subscription ${sub.id}${retryAt ? `; provider instructed retry at ${retryAt}` : ""}`,
          });
          // T-005 partial fan-out: an earlier recipient's ambiguous dispatch
          // outcome must not be erased by a later recipient's quota failure.
          if (uncertainCount > 0) {
            return {
              status: "uncertain",
              code: "event_delivery_ambiguous",
              reason: `An earlier recipient's dispatch outcome was ambiguous; a later recipient returned HTTP 429.`,
              receipt: { transport: "mcp_events", attemptedAt: timestamp, httpStatus: 429 },
            };
          }
          return {
            status: "blocked_quota",
            code: "provider_rate_limited",
            reason: `Event callback returned HTTP 429 for subscription ${sub.id}.${retryAt ? ` Provider instructed retry at ${retryAt}.` : ""}`,
            ...(retryAt ? { retryAt } : {}),
            receipt: { transport: "mcp_events", attemptedAt: timestamp, httpStatus: 429 },
          };
        }
        if (res.status === 401 || res.status === 403) {
          deps.subscriptions.recordRecipientDelivery({
            invocationId: invocation.id,
            subscriptionId: sub.id,
            eventId,
            eventType,
            state: "failed",
            httpStatus: res.status,
            errorCode: "callback_auth_rejected",
            errorReason: `HTTP ${res.status} for subscription ${sub.id}`,
          });
          if (uncertainCount > 0) {
            return {
              status: "uncertain",
              code: "event_delivery_ambiguous",
              reason: `An earlier recipient's dispatch outcome was ambiguous; a later recipient returned HTTP ${res.status}.`,
              receipt: { transport: "mcp_events", attemptedAt: timestamp, httpStatus: res.status },
            };
          }
          return {
            status: "blocked_auth",
            code: "callback_auth_rejected",
            reason: `Event callback returned HTTP ${res.status} for subscription ${sub.id}.`,
            receipt: { transport: "mcp_events", attemptedAt: timestamp, httpStatus: res.status },
          };
        }
        if (res.status >= 200 && res.status < 300) {
          acceptedCount++;
          deps.subscriptions.recordRecipientDelivery({
            invocationId: invocation.id,
            subscriptionId: sub.id,
            eventId,
            eventType,
            state: "accepted",
            httpStatus: res.status,
          });
        } else if (res.status >= 500) {
          // T-005: generic HTTP 5xx on an execution-capable callback does NOT
          // prove nonexecution — the provider may have started execution
          // before the server failed. Same semantics as the webhook adapter:
          // uncertain, never auto-retried.
          uncertainCount++;
          lastError = `HTTP ${res.status}`;
          deps.subscriptions.recordRecipientDelivery({
            invocationId: invocation.id,
            subscriptionId: sub.id,
            eventId,
            eventType,
            state: "uncertain",
            httpStatus: res.status,
            errorCode: `callback_server_error_${res.status}`,
            errorReason: `Event callback returned HTTP ${res.status}; execution outcome is uncertain and requires reconciliation.`,
          });
        } else {
          failedCount++;
          lastError = `HTTP ${res.status}`;
          deps.subscriptions.recordRecipientDelivery({
            invocationId: invocation.id,
            subscriptionId: sub.id,
            eventId,
            eventType,
            state: "failed",
            httpStatus: res.status,
            errorCode: `http_${res.status}`,
            errorReason: `Event callback returned HTTP ${res.status}`,
          });
        }
      }

      if (uncertainCount > 0) {
        return {
          status: "uncertain",
          code: "event_delivery_ambiguous",
          reason: lastError ?? "Ambiguous event delivery failure on one or more subscribers.",
          receipt: { transport: "mcp_events", attemptedAt: timestamp },
        };
      }
      if (failedCount > 0) {
        return {
          status: "failed",
          retryable: true,
          reason: `Event delivery incomplete (${acceptedCount}/${subs.length} accepted): ${lastError ?? "delivery failed"}`,
        };
      }
      return {
        status: "accepted",
        receipt: {
          transport: "mcp_events",
          attemptedAt: timestamp,
          httpStatus: lastStatus ?? 200,
          detail: `Delivered metadata-only event to ${acceptedCount}/${subs.length} verified subscription(s).`,
        },
      };
    },
  };
}
