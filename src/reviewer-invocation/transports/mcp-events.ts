/**
 * Hardened MCP Events push transport adapter (K-WAKE-R2-010 D, F, K20-OBS-2).
 *
 * - Enforces redirect-free outbound HTTP policy (`safeOutboundPost`).
 * - Tracks authoritative per-recipient delivery states (`reviewer_event_deliveries`)
 *   and append-only attempt history keyed by `(invocationId, subscriptionId, eventId)`
 *   so retrying a partially failed fanout NEVER resends to an already-accepted,
 *   uncertain, or boundary-crossed subscriber.
 * - Separates metadata-only wake delivery health (`EventDeliverySummary`) from
 *   invocation claim authority and direct external execution uncertainty.
 * - Isolates recipient-local failures (429 cooldown, 401/403 quarantine,
 *   subscription-local revocation/revision changes, 5xx uncertainty) so a single
 *   broken subscriber never blocks healthy subscribers or poisons the invocation.
 * - Signs payloads with HMAC-SHA256 over `${timestamp}.${eventId}.${body}`.
 */
import {
  buildMetadataOnlyEventPayload,
  signEventWebhookPayload,
  type ReviewerEventSubscriptionStore,
} from "../event-subscriptions.js";
import { safeOutboundPost } from "../outbound-http-policy.js";
import { eventTypeForProtocol } from "../types.js";
import {
  retryAfterToRetryAt,
  type EventDeliverySummary,
  type ReviewerTransportAdapter,
  type TransportDispatchOutcome,
} from "../transports.js";

function isInvocationWideAuthorityError(code: string): boolean {
  if (code === "dispatch_authority_changed") return true;
  if (code === "dispatch_authority_unavailable") return true;
  if (code === "dispatch_credential_rotated") return true;
  if (code === "dispatch_boundary_persist_failed") return true;
  if (code.startsWith("invocation_")) return true;
  if (code.startsWith("enrollment_")) return true;
  if (code.startsWith("route_")) return true;
  if (code.startsWith("transport_config_")) return true;
  return false;
}

function isSubscriptionLocalPreSendError(code: string): boolean {
  return code.startsWith("subscription_") && code.endsWith("_before_dispatch");
}

function buildDeliverySummary(input: {
  eventId: string;
  matchedRecipients: number;
  acceptedRecipients: number;
  failedRecipients: number;
  uncertainRecipients: number;
  pendingRecipients: number;
  hasRetryableBackoff: boolean;
}): EventDeliverySummary {
  let deliveryHealth: EventDeliverySummary["deliveryHealth"];
  if (input.acceptedRecipients > 0) {
    deliveryHealth =
      input.failedRecipients === 0
      && input.uncertainRecipients === 0
      && input.pendingRecipients === 0
        ? "healthy"
        : "degraded";
  } else if (input.uncertainRecipients > 0) {
    deliveryHealth = "uncertain";
  } else if (input.pendingRecipients > 0 || input.hasRetryableBackoff) {
    deliveryHealth = "degraded";
  } else {
    deliveryHealth = "unavailable";
  }
  return {
    eventId: input.eventId,
    matchedRecipients: input.matchedRecipients,
    acceptedRecipients: input.acceptedRecipients,
    failedRecipients: input.failedRecipients,
    uncertainRecipients: input.uncertainRecipients,
    pendingRecipients: input.pendingRecipients,
    deliveryHealth,
  };
}

export function createMcpEventsTransport(deps: {
  subscriptions: ReviewerEventSubscriptionStore;
  fetchImpl?: typeof fetch;
}): ReviewerTransportAdapter {
  return {
    transport: "mcp_events",
    async dispatch(invocation, context): Promise<TransportDispatchOutcome> {
      const eventType = eventTypeForProtocol(invocation.protocol);
      const eventId = `evt_${invocation.id}_e${invocation.routeEpoch}`;
      const now = new Date();
      const nowMs = now.getTime();
      const subs = deps.subscriptions.findMatchingSubscriptions(eventType, invocation, now);
      if (subs.length === 0) {
        return {
          status: "failed",
          retryable: true,
          code: "delivery_unavailable",
          reason: `No active verified MCP event subscriptions matched ${eventType} for invocation ${invocation.id}.`,
          deliverySummary: buildDeliverySummary({
            eventId,
            matchedRecipients: 0,
            acceptedRecipients: 0,
            failedRecipients: 0,
            uncertainRecipients: 0,
            pendingRecipients: 0,
            hasRetryableBackoff: false,
          }),
        };
      }

      // K20-OBS-2.2: Query complete authoritative per-recipient delivery state.
      const recipientStates = deps.subscriptions.getRecipientDispatchStates(invocation.id, eventId);
      const payload = buildMetadataOnlyEventPayload(eventType, invocation, eventId);
      const body = JSON.stringify(payload);
      const timestamp = now.toISOString();
      const policy = deps.subscriptions.getOutboundPolicy();

      let acceptedCount = 0;
      let failedCount = 0;
      let uncertainCount = 0;
      let pendingCount = 0;
      let quarantinedSkippedCount = 0;
      let earliestRetryAtMs: number | undefined;
      let lastStatus: number | undefined;
      let lastError: string | undefined;
      const subPreSendErrors: Array<{ code: string; reason: string }> = [];

      const noteRetryAt = (iso?: string): void => {
        if (!iso) return;
        const ms = Date.parse(iso);
        if (!Number.isFinite(ms)) return;
        if (earliestRetryAtMs === undefined || ms < earliestRetryAtMs) {
          earliestRetryAtMs = ms;
        }
      };

      for (const sub of subs) {
        const prior = recipientStates.get(sub.id);

        // K20-OBS-2.2: Never blindly resend to accepted, uncertain, or
        // dispatch_boundary_crossed recipients.
        if (prior?.state === "accepted") {
          acceptedCount++;
          continue;
        }
        if (prior?.state === "uncertain" || prior?.state === "dispatch_boundary_crossed") {
          uncertainCount++;
          continue;
        }
        if (prior?.state === "failed" && prior.nextEligibleAt) {
          const eligibleMs = Date.parse(prior.nextEligibleAt);
          if (Number.isFinite(eligibleMs) && eligibleMs > nowMs) {
            pendingCount++;
            noteRetryAt(prior.nextEligibleAt);
            continue;
          }
        }

        // K20-OBS-2.4: Respect per-subscription lifecycle health without
        // blocking healthy siblings or erasing historical uncertainty.
        if (sub.health.health === "quarantined") {
          failedCount++;
          quarantinedSkippedCount++;
          lastError = sub.health.quarantineReason ?? `Subscription ${sub.id} is quarantined.`;
          continue;
        }
        if (
          (sub.health.health === "cooldown" || sub.health.health === "degraded")
          && sub.health.retryEligibleAt
        ) {
          const eligibleMs = Date.parse(sub.health.retryEligibleAt);
          if (Number.isFinite(eligibleMs) && eligibleMs > nowMs) {
            pendingCount++;
            noteRetryAt(sub.health.retryEligibleAt);
            continue;
          }
        }

        const secret = deps.subscriptions.getSigningSecret(sub.signingSecretRef);
        if (!secret) {
          failedCount++;
          lastError = "Signing secret unavailable for subscription.";
          deps.subscriptions.recordRecipientDelivery({
            invocationId: invocation.id,
            subscriptionId: sub.id,
            eventId,
            eventType,
            state: "failed",
            expectedRevision: prior?.revision,
            errorCode: "signing_secret_missing",
            errorReason: lastError,
          });
          continue;
        }

        const signature = signEventWebhookPayload(secret, timestamp, body, eventId);
        let recipientBoundaryCrossed = false;
        let boundaryRevision: number | undefined = prior?.revision;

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
            const sendBoundaryAt = new Date().toISOString();
            const boundaryRec = deps.subscriptions.recordRecipientDelivery({
              invocationId: invocation.id,
              subscriptionId: sub.id,
              eventId,
              eventType,
              state: "dispatch_boundary_crossed",
              expectedRevision: prior?.revision,
              sendBoundaryAt,
            });
            boundaryRevision = boundaryRec.revision;
            recipientBoundaryCrossed = true;
            return { ok: true };
          },
        });

        if (!res.ok) {
          // K20-OBS-2.3: Terminate fanout immediately ONLY for invocation-wide
          // authority changes (enrollment revoked, route superseded, invocation
          // cancelled/expired, credential rotated).
          if (isInvocationWideAuthorityError(res.code)) {
            deps.subscriptions.recordRecipientDelivery({
              invocationId: invocation.id,
              subscriptionId: sub.id,
              eventId,
              eventType,
              state: "failed",
              expectedRevision: boundaryRevision,
              errorCode: res.code,
              errorReason: res.reason,
            });
            return {
              status: "blocked_auth",
              code: res.code,
              reason: res.reason,
              deliverySummary: buildDeliverySummary({
                eventId,
                matchedRecipients: subs.length,
                acceptedRecipients: acceptedCount,
                failedRecipients: failedCount + 1,
                uncertainRecipients: uncertainCount,
                pendingRecipients: pendingCount,
                hasRetryableBackoff: earliestRetryAtMs !== undefined,
              }),
            };
          }

          // Subscription-local pre-send failure (revoked/expired/mutated subscription):
          // record for this recipient and continue fanout to healthy subscribers!
          if (isSubscriptionLocalPreSendError(res.code)) {
            failedCount++;
            lastError = res.reason;
            subPreSendErrors.push({ code: res.code, reason: res.reason });
            deps.subscriptions.recordRecipientDelivery({
              invocationId: invocation.id,
              subscriptionId: sub.id,
              eventId,
              eventType,
              state: "failed",
              expectedRevision: boundaryRevision,
              errorCode: res.code,
              errorReason: res.reason,
            });
            continue;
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
              expectedRevision: boundaryRevision,
              errorCode: res.code,
              errorReason: res.reason,
            });
            deps.subscriptions.recordSubscriptionDeliveryFailure(sub.id, "ambiguous", {
              reason: res.reason,
            });
          } else {
            failedCount++;
            lastError = res.reason;
            const isInvalidDest =
              res.code === "egress_policy_denied"
              || res.code === "invalid_url"
              || res.code === "redirect_blocked";
            const health = deps.subscriptions.recordSubscriptionDeliveryFailure(
              sub.id,
              isInvalidDest ? "invalid_destination" : "connectivity",
              { reason: res.reason },
            );
            noteRetryAt(health?.retryEligibleAt);
            deps.subscriptions.recordRecipientDelivery({
              invocationId: invocation.id,
              subscriptionId: sub.id,
              eventId,
              eventType,
              state: "failed",
              expectedRevision: boundaryRevision,
              errorCode: res.code,
              errorReason: res.reason,
              nextEligibleAt: health?.retryEligibleAt ?? null,
            });
          }
          continue;
        }

        lastStatus = res.status;
        if (res.status === 429) {
          // K20-OBS-2.3 & 2.4: Recipient-specific Retry-After cooldown; do NOT
          // abort fanout or delay other healthy subscribers!
          failedCount++;
          const retryAt = retryAfterToRetryAt(res.responseHeaders?.get("retry-after") ?? undefined)
            ?? new Date(Date.now() + 60_000).toISOString();
          lastError = `HTTP 429 for subscription ${sub.id}; provider instructed retry at ${retryAt}`;
          noteRetryAt(retryAt);
          deps.subscriptions.recordSubscriptionDeliveryFailure(sub.id, "rate_limited", {
            retryAt,
            reason: lastError,
          });
          deps.subscriptions.recordRecipientDelivery({
            invocationId: invocation.id,
            subscriptionId: sub.id,
            eventId,
            eventType,
            state: "failed",
            expectedRevision: boundaryRevision,
            httpStatus: 429,
            errorCode: "provider_rate_limited",
            errorReason: lastError,
            nextEligibleAt: retryAt,
          });
          continue;
        }

        if (res.status === 401 || res.status === 403) {
          // K20-OBS-2.3 & 2.4: Quarantine this subscription pending config
          // correction, record failure, and continue fanout to healthy siblings!
          failedCount++;
          lastError = `HTTP ${res.status} for subscription ${sub.id}`;
          deps.subscriptions.recordSubscriptionDeliveryFailure(sub.id, "auth_rejected", {
            reason: lastError,
          });
          deps.subscriptions.recordRecipientDelivery({
            invocationId: invocation.id,
            subscriptionId: sub.id,
            eventId,
            eventType,
            state: "failed",
            expectedRevision: boundaryRevision,
            httpStatus: res.status,
            errorCode: "callback_auth_rejected",
            errorReason: lastError,
          });
          continue;
        }

        if (res.status >= 200 && res.status < 300) {
          acceptedCount++;
          const acceptedAt = new Date().toISOString();
          deps.subscriptions.recordRecipientDelivery({
            invocationId: invocation.id,
            subscriptionId: sub.id,
            eventId,
            eventType,
            state: "accepted",
            expectedRevision: boundaryRevision,
            httpStatus: res.status,
            acceptedAt,
          });
          deps.subscriptions.recordSubscriptionDeliverySuccess(sub.id);
        } else if (res.status >= 500) {
          // Per-recipient ambiguity: never auto-retried for this recipient,
          // but does NOT poison healthy subscribers or block authorized pickup.
          uncertainCount++;
          lastError = `HTTP ${res.status}`;
          deps.subscriptions.recordRecipientDelivery({
            invocationId: invocation.id,
            subscriptionId: sub.id,
            eventId,
            eventType,
            state: "uncertain",
            expectedRevision: boundaryRevision,
            httpStatus: res.status,
            errorCode: `callback_server_error_${res.status}`,
            errorReason: `Event callback returned HTTP ${res.status}; delivery outcome is uncertain and requires recipient reconciliation.`,
          });
          deps.subscriptions.recordSubscriptionDeliveryFailure(sub.id, "server_error", {
            reason: lastError,
          });
        } else {
          failedCount++;
          lastError = `HTTP ${res.status}`;
          const health = deps.subscriptions.recordSubscriptionDeliveryFailure(sub.id, "connectivity", {
            reason: lastError,
          });
          noteRetryAt(health?.retryEligibleAt);
          deps.subscriptions.recordRecipientDelivery({
            invocationId: invocation.id,
            subscriptionId: sub.id,
            eventId,
            eventType,
            state: "failed",
            expectedRevision: boundaryRevision,
            httpStatus: res.status,
            errorCode: `http_${res.status}`,
            errorReason: `Event callback returned HTTP ${res.status}`,
            nextEligibleAt: health?.retryEligibleAt ?? null,
          });
        }
      }

      const deliverySummary = buildDeliverySummary({
        eventId,
        matchedRecipients: subs.length,
        acceptedRecipients: acceptedCount,
        failedRecipients: failedCount,
        uncertainRecipients: uncertainCount,
        pendingRecipients: pendingCount,
        hasRetryableBackoff: earliestRetryAtMs !== undefined,
      });

      // K20-OBS-2.1: If at least one authorized recipient accepted the wake
      // notification, the invocation remains available for authenticated pickup.
      // Per-recipient failures and uncertainty stay durable in reviewer_event_deliveries.
      if (acceptedCount > 0) {
        return {
          status: "accepted",
          receipt: {
            transport: "mcp_events",
            attemptedAt: timestamp,
            httpStatus: lastStatus ?? 200,
            detail: `Delivered metadata-only event to ${acceptedCount}/${subs.length} verified subscription(s) (health=${deliverySummary.deliveryHealth}, failed=${failedCount}, uncertain=${uncertainCount}, pending=${pendingCount}).`,
          },
          deliverySummary,
        };
      }

      // All attempted recipients are uncertain (0 accepted): preserve durable
      // delivery uncertainty without blindly resending and without blocking
      // authorized pickup.
      if (uncertainCount > 0) {
        return {
          status: "delivery_uncertain",
          code: "event_delivery_ambiguous",
          reason: lastError ?? "Ambiguous event delivery failure on one or more subscribers; awaiting authorized pickup or recipient reconciliation.",
          receipt: { transport: "mcp_events", attemptedAt: timestamp },
          deliverySummary,
        };
      }

      // All matched recipients failed solely due to subscription-local pre-send
      // authority checks (revoked/expired/mutated subscription).
      if (subPreSendErrors.length > 0 && subPreSendErrors.length === failedCount && pendingCount === 0) {
        return {
          status: "blocked_auth",
          code: subPreSendErrors[0]!.code,
          reason: subPreSendErrors[0]!.reason,
          deliverySummary,
        };
      }

      // All matched subscriptions are quarantined — delivery unavailable, but
      // invocation authority remains intact.
      if (quarantinedSkippedCount === subs.length) {
        return {
          status: "failed",
          retryable: true,
          code: "delivery_unavailable",
          reason: `All ${subs.length} matching MCP event subscription(s) are quarantined pending configuration correction or re-verification.`,
          deliverySummary,
        };
      }

      return {
        status: "failed",
        retryable: true,
        ...(earliestRetryAtMs !== undefined ? { retryAt: new Date(earliestRetryAtMs).toISOString() } : {}),
        reason: `Event delivery incomplete (${acceptedCount}/${subs.length} accepted, ${failedCount} failed, ${pendingCount} cooling down): ${lastError ?? "delivery failed"}`,
        deliverySummary,
      };
    },
  };
}
