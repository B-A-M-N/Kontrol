/**
 * Pluggable external reviewer transport adapters (K-WAKE-003, K-WAKE-011, K-WAKE-012).
 *
 * Invariant: Transport adapters NEVER commit feedback, approve missions, or
 * mutate worker continuation state. HTTP 200 acceptance NEVER sets `picked_up`.
 */
import type { DispatchOutbox } from "../dispatch-outbox.js";
import {
  buildMetadataOnlyEventPayload,
  signEventWebhookPayload,
  validateCallbackUrl,
  type ReviewerEventSubscriptionStore,
} from "./event-subscriptions.js";
import {
  eventTypeForProtocol,
  type ReviewerInvocation,
  type ReviewerInvocationDeliveryReceipt,
  type ReviewerTransport,
} from "./types.js";

export type TransportDispatchOutcome =
  | { status: "no_op_pull" }
  | { status: "dispatched"; receipt: ReviewerInvocationDeliveryReceipt }
  | { status: "accepted"; receipt: ReviewerInvocationDeliveryReceipt }
  | { status: "blocked_quota" | "blocked_auth" | "uncertain"; code: string; reason: string; receipt?: ReviewerInvocationDeliveryReceipt }
  | { status: "failed"; retryable: boolean; reason: string };

export interface ReviewerTransportAdapter {
  readonly transport: ReviewerTransport;
  dispatch(invocation: ReviewerInvocation): Promise<TransportDispatchOutcome>;
}

/** Scheduled pull: makes invocation available for authenticated claim; sends no network request. */
export function createScheduledPullTransport(): ReviewerTransportAdapter {
  return {
    transport: "scheduled_pull",
    async dispatch(): Promise<TransportDispatchOutcome> {
      return { status: "no_op_pull" };
    },
  };
}

/** MCP Events push: delivers metadata-only HMAC-signed webhooks to active subscriptions. */
export function createMcpEventsTransport(deps: {
  subscriptions: ReviewerEventSubscriptionStore;
  fetchImpl?: typeof fetch;
}): ReviewerTransportAdapter {
  const fetchFn = deps.fetchImpl ?? fetch;
  return {
    transport: "mcp_events",
    async dispatch(invocation): Promise<TransportDispatchOutcome> {
      const eventType = eventTypeForProtocol(invocation.protocol);
      const subs = deps.subscriptions.findMatchingSubscriptions(eventType, invocation);
      if (subs.length === 0) {
        return {
          status: "failed",
          retryable: true,
          reason: `No active MCP event subscriptions matched ${eventType} for workspace ${invocation.workspaceSessionId}.`,
        };
      }
      const payload = buildMetadataOnlyEventPayload(eventType, invocation);
      const body = JSON.stringify(payload);
      const timestamp = new Date().toISOString();
      let acceptedCount = 0;
      let lastStatus: number | undefined;
      for (const sub of subs) {
        const secret = deps.subscriptions.getSigningSecret(sub.signingSecretRef);
        if (!secret) continue;
        const signature = signEventWebhookPayload(secret, timestamp, body);
        try {
          const res = await fetchFn(sub.callbackUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-kontrol-event-type": eventType,
              "x-kontrol-subscription-id": sub.id,
              "x-kontrol-timestamp": timestamp,
              "x-kontrol-signature": `sha256=${signature}`,
            },
            body,
            signal: AbortSignal.timeout(10_000),
          });
          lastStatus = res.status;
          if (res.status === 429) {
            return {
              status: "blocked_quota",
              code: "provider_rate_limited",
              reason: `Event callback returned HTTP 429 for subscription ${sub.id}.`,
              receipt: { transport: "mcp_events", attemptedAt: timestamp, httpStatus: 429 },
            };
          }
          if (res.status === 401 || res.status === 403) {
            return {
              status: "blocked_auth",
              code: "callback_auth_rejected",
              reason: `Event callback returned HTTP ${res.status} for subscription ${sub.id}.`,
              receipt: { transport: "mcp_events", attemptedAt: timestamp, httpStatus: res.status },
            };
          }
          if (res.ok) acceptedCount++;
        } catch (error) {
          return {
            status: "uncertain",
            code: "event_delivery_ambiguous",
            reason: `Ambiguous event delivery failure: ${error instanceof Error ? error.message : String(error)}`,
            receipt: { transport: "mcp_events", attemptedAt: timestamp },
          };
        }
      }
      if (acceptedCount === 0) {
        return { status: "failed", retryable: true, reason: `Event callback returned HTTP ${String(lastStatus ?? "unknown")}` };
      }
      return {
        status: "accepted",
        receipt: {
          transport: "mcp_events",
          attemptedAt: timestamp,
          httpStatus: lastStatus ?? 200,
          detail: `Delivered metadata-only event to ${acceptedCount}/${subs.length} subscription(s).`,
        },
      };
    },
  };
}

/**
 * HTTPS webhook trigger adapter (K-WAKE-010 Workspace Agents / K-WAKE-012 Claude Code Routines).
 * Enforces strict host allowlisting, secret-backed auth, metadata-only payload,
 * external execution ID capture, and ambiguous-timeout -> `uncertain`.
 */
export function createHttpsWebhookTransport(deps: {
  endpointUrl: string;
  allowedHosts: readonly string[];
  resolveAuthHeader: () => string | undefined;
  fetchImpl?: typeof fetch;
}): ReviewerTransportAdapter {
  const fetchFn = deps.fetchImpl ?? fetch;
  return {
    transport: "https_webhook",
    async dispatch(invocation): Promise<TransportDispatchOutcome> {
      const check = validateCallbackUrl(deps.endpointUrl, deps.allowedHosts);
      if (!check.ok) {
        return { status: "failed", retryable: false, reason: check.reason };
      }
      const authHeader = deps.resolveAuthHeader();
      if (!authHeader) {
        return { status: "blocked_auth", code: "webhook_credential_missing", reason: "HTTPS webhook trigger credential is not configured." };
      }
      const timestamp = new Date().toISOString();
      const eventType = eventTypeForProtocol(invocation.protocol);
      const body = JSON.stringify(buildMetadataOnlyEventPayload(eventType, invocation));
      try {
        const res = await fetchFn(check.url.href, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: authHeader,
            "idempotency-key": `${invocation.id}:${invocation.revision}`,
          },
          body,
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 429) {
          return {
            status: "blocked_quota",
            code: "provider_quota_exhausted",
            reason: "Provider HTTPS trigger returned HTTP 429 (quota/rate limit).",
            receipt: { transport: "https_webhook", attemptedAt: timestamp, httpStatus: 429 },
          };
        }
        if (res.status === 401 || res.status === 403) {
          return {
            status: "blocked_auth",
            code: "webhook_auth_rejected",
            reason: `Provider HTTPS trigger returned HTTP ${res.status}.`,
            receipt: { transport: "https_webhook", attemptedAt: timestamp, httpStatus: res.status },
          };
        }
        if (!res.ok) {
          return { status: "failed", retryable: res.status >= 500, reason: `Provider HTTPS trigger returned HTTP ${res.status}.` };
        }
        const json = await res.json().catch(() => ({})) as Record<string, unknown>;
        const externalExecutionId = typeof json.executionId === "string"
          ? json.executionId
          : typeof json.runId === "string"
            ? json.runId
            : typeof json.id === "string"
              ? json.id
              : undefined;
        const externalSessionUrl = typeof json.sessionUrl === "string"
          ? json.sessionUrl
          : typeof json.url === "string"
            ? json.url
            : undefined;
        return {
          status: "accepted",
          receipt: {
            transport: "https_webhook",
            attemptedAt: timestamp,
            httpStatus: res.status,
            ...(externalExecutionId ? { externalExecutionId } : {}),
            ...(externalSessionUrl ? { externalSessionUrl } : {}),
          },
        };
      } catch (error) {
        // Ambiguous timeout/network error after request initiation -> uncertain (never blind retry!)
        return {
          status: "uncertain",
          code: "webhook_timeout_ambiguous",
          reason: `Ambiguous HTTPS trigger error: ${error instanceof Error ? error.message : String(error)}`,
          receipt: { transport: "https_webhook", attemptedAt: timestamp },
        };
      }
    },
  };
}

/**
 * Metadata-only email relay adapter (K-WAKE-011 Gemini Gmail-filtered tasks).
 * Email delivery records `dispatched` only — NEVER `picked_up`.
 */
export function createEmailRelayTransport(deps: {
  sendEmail: (message: { subject: string; body: string; metadata: Record<string, unknown> }) => Promise<{ deliveryId?: string }>;
}): ReviewerTransportAdapter {
  return {
    transport: "email_relay",
    async dispatch(invocation): Promise<TransportDispatchOutcome> {
      const timestamp = new Date().toISOString();
      const eventType = eventTypeForProtocol(invocation.protocol);
      const metadata = buildMetadataOnlyEventPayload(eventType, invocation);
      try {
        const result = await deps.sendEmail({
          subject: `[Kontrol] ${eventType} (${invocation.id})`,
          body: `Kontrol external reviewer invocation ready.\ninvocationId=${invocation.id}\nworkspaceId=${invocation.workspaceSessionId}\nprotocol=${invocation.protocol}`,
          metadata,
        });
        return {
          status: "dispatched",
          receipt: {
            transport: "email_relay",
            attemptedAt: timestamp,
            ...(result.deliveryId ? { deliveryId: result.deliveryId } : {}),
            detail: "Email relay dispatched (transport evidence only; review not yet picked up).",
          },
        };
      } catch (error) {
        return {
          status: "failed",
          retryable: true,
          reason: `Email relay failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
  };
}

/** Native CDP delegation adapter: preserves existing browser-turn outbox contract. */
export function createNativeCdpTransport(deps: {
  dispatchOutbox?: DispatchOutbox;
  resolveBrowserPayload: (invocation: ReviewerInvocation) => Record<string, unknown> | undefined;
}): ReviewerTransportAdapter {
  return {
    transport: "native_cdp",
    async dispatch(invocation): Promise<TransportDispatchOutcome> {
      const payload = deps.resolveBrowserPayload(invocation);
      if (!payload || !deps.dispatchOutbox) {
        return { status: "no_op_pull" };
      }
      deps.dispatchOutbox.enqueue({
        eventType: "reviewer.browser_turn.ready",
        aggregateId: String(payload.messageId ?? invocation.id),
        aggregateRevision: Number(payload.revision ?? invocation.revision),
        payload,
      });
      return {
        status: "dispatched",
        receipt: {
          transport: "native_cdp",
          attemptedAt: new Date().toISOString(),
          detail: "Delegated to reviewer.browser_turn.ready outbox.",
        },
      };
    },
  };
}
