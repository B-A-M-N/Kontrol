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

/**
 * K20-OBS-2.1: Structured notification delivery summary for fanout transports
 * (e.g. MCP Events). Separates notification delivery health from direct
 * external execution-trigger ambiguity and authoritative invocation claim state.
 */
export interface EventDeliverySummary {
  eventId: string;
  matchedRecipients: number;
  acceptedRecipients: number;
  failedRecipients: number;
  uncertainRecipients: number;
  pendingRecipients: number;
  deliveryHealth: "healthy" | "degraded" | "unavailable" | "uncertain";
}

export type TransportDispatchOutcome =
  | { status: "no_op_pull" }
  | { status: "dispatched"; receipt: ReviewerInvocationDeliveryReceipt; deliverySummary?: EventDeliverySummary }
  | { status: "accepted"; receipt: ReviewerInvocationDeliveryReceipt; deliverySummary?: EventDeliverySummary }
  | {
      status: "delivery_uncertain";
      code: string;
      reason: string;
      receipt?: ReviewerInvocationDeliveryReceipt;
      deliverySummary: EventDeliverySummary;
    }
  | {
      status: "blocked_quota" | "blocked_auth" | "uncertain";
      code: string;
      reason: string;
      receipt?: ReviewerInvocationDeliveryReceipt;
      deliverySummary?: EventDeliverySummary;
      /** K17-014: provider-instructed eligible retry time (durable recovery). */
      retryAt?: string;
    }
  | {
      status: "failed";
      retryable: boolean;
      reason: string;
      code?: string;
      retryAt?: string;
      deliverySummary?: EventDeliverySummary;
    };

/**
 * K17-015: controlled outbound execution capability for execution-triggering
 * adapters. Provider implementations PREPARE requests; the shared transport
 * implementation owns destination validation, credential resolution,
 * authority revalidation, send-boundary commitment, transmission, and outcome
 * classification. Adapters are trusted code components, not a sandbox: an
 * adapter that violates its dispatch contract is quarantined, not retried.
 */
export interface AuthorizedDispatchIO {
  send(prepared: {
    url: string;
    headers: Record<string, string>;
    body: string;
    beforeSend?: () => { ok: true } | { ok: false; code: string; reason: string };
  }): Promise<{
    ok: boolean;
    status: number;
    bodyText: string;
    responseHeaders: Headers;
    ambiguous?: boolean;
    code?: string;
    reason?: string;
  }>;
}

/**
 * T-007: normalized provider dispatch blocker. Transports and provider
 * adapters surface quota/authentication/configuration/unavailability/ambiguity
 * through ONE shape so the dispatcher and CLI can present uniform recovery:
 * bounded retry honoring provider instructions (Retry-After), scoped
 * auth recovery (only invocations on the corrected credential generation),
 * and visible operator action when no automatic path exists.
 */
export interface ProviderDispatchBlocker {
  code: string;
  category:
    | "authentication"
    | "quota"
    | "configuration"
    | "provider_unavailable"
    | "uncertain_execution";
  /** Provider-instructed retry time (Retry-After seconds or HTTP date), normalized. */
  retryAt?: string;
  retryPermitted: boolean;
  operatorActionRequired: boolean;
  reason: string;
}

/** Seconds until retry from a provider `Retry-After` header (delta-seconds). */
export function retryAfterToRetryAt(headerValue: string | undefined, now: number = Date.now()): string | undefined {
  if (!headerValue) return undefined;
  const value = headerValue.trim();
  if (/^\d+$/.test(value)) {
    return new Date(now + Math.min(Number(value), 3600) * 1_000).toISOString();
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

/** Map a TransportDispatchOutcome to a normalized blocker, honoring Retry-After when present. */
export function blockerFromOutcome(
  outcome: Extract<TransportDispatchOutcome, { status: "blocked_quota" | "blocked_auth" | "uncertain" }>,
  responseHeaders?: Headers,
): ProviderDispatchBlocker {
  // K17-014: the outcome's durable retryAt (from Retry-After) takes
  // precedence so the parsed deadline reaches the dispatcher, not just a
  // human-readable reason string.
  const retryAt = outcome.retryAt ?? retryAfterToRetryAt(responseHeaders?.get("retry-after") ?? undefined);
  if (outcome.status === "blocked_quota") {
    return {
      code: outcome.code,
      category: "quota",
      ...(retryAt ? { retryAt } : {}),
      // A quota-exhausted provider is NOT re-invoked until its own retry
      // instruction (or a bounded default backoff) elapses.
      retryPermitted: true,
      operatorActionRequired: retryAt === undefined,
      reason: outcome.reason,
    };
  }
  if (outcome.status === "blocked_auth") {
    return {
      code: outcome.code,
      category: "authentication",
      retryPermitted: false,
      operatorActionRequired: true,
      reason: outcome.reason,
    };
  }
  return {
    code: outcome.code,
    category: "uncertain_execution",
    retryPermitted: false,
    operatorActionRequired: true,
    reason: outcome.reason,
  };
}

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
