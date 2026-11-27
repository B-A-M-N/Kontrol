/**
 * Pluggable external reviewer transport adapters barrel (K-WAKE-R2-019).
 *
 * Individual transport implementations live in `src/reviewer-invocation/transports/`.
 * Invariant: Transport adapters NEVER commit feedback, approve missions, or
 * mutate worker continuation state. HTTP 200 acceptance NEVER sets `picked_up`.
 */
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type {
  ReviewerInvocation,
  ReviewerInvocationDeliveryReceipt,
  ReviewerTransport,
} from "./types.js";

export interface DispatchAuthoritySnapshot {
  invocationId: string;
  enrollmentId?: string;
  enrollmentGeneration?: number;
  routeEpoch: number;
  transportConfigId?: string;
  transportConfigRevision?: string;
  credentialRefId?: string;
  credentialGeneration?: number;
  destinationPolicySha256?: string;
}

export type DispatchAuthorityValidator = (prepared?: {
  credentialRefId?: string;
  credentialGeneration?: number;
}) =>
  | { ok: true }
  | { ok: false; code: string; reason: string };

export interface TransportDispatchContext {
  attemptId: string;
  attemptNumber: number;
  dispatchIdempotencyKey: string;
  authoritySnapshot?: DispatchAuthoritySnapshot;
  /**
   * K-WAKE-R8-013 & K-WAKE-R9-011..013: Synchronous final authority
   * revalidation AND durable send-boundary commit invoked immediately before
   * initiating the actual outbound network call.
   */
  revalidateAuthority?: DispatchAuthorityValidator;
}

export type TransportDispatchOutcome =
  | { status: "no_op_pull" }
  | { status: "dispatched"; receipt: ReviewerInvocationDeliveryReceipt }
  | { status: "accepted"; receipt: ReviewerInvocationDeliveryReceipt }
  | { status: "blocked_quota" | "blocked_auth" | "uncertain"; code: string; reason: string; receipt?: ReviewerInvocationDeliveryReceipt }
  | { status: "failed"; retryable: boolean; reason: string };

export interface ReviewerTransportAdapter {
  readonly transport: ReviewerTransport;
  dispatch(invocation: ReviewerInvocation, context?: TransportDispatchContext): Promise<TransportDispatchOutcome>;
}

export { createScheduledPullTransport } from "./transports/scheduled-pull.js";
export { createMcpEventsTransport } from "./transports/mcp-events.js";
export { createHttpsWebhookTransport, type HttpsWebhookTarget } from "./transports/webhook.js";
export { createEmailRelayTransport, createHttpEmailSender, type EmailSender, type EmailSendResult } from "./transports/email-relay.js";
export { ReviewerTransportConfigRegistry, type StoredTransportConfig } from "./transports/registry.js";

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
