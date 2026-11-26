/**
 * Canonical transport-independent ReviewerInvocationBroker (K-WAKE-003, K-WAKE-004, K-WAKE-015).
 *
 * Workflow authorities (such as `submission-service.ts`) call `broker.enqueue(...)`
 * without knowing whether the reviewer uses scheduled pull, MCP Events, HTTPS
 * webhooks, email relays, or native CDP. Reuses `dispatch_outbox` for push
 * delivery retries and watchdog scheduling while keeping invocation pickup and
 * settlement state in `reviewer_invocations`.
 */
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type { ReviewerInvocationStore } from "./invocation-store.js";
import type { ReviewerTransportAdapter, TransportDispatchOutcome } from "./transports.js";
import {
  deriveInvocationMode,
  type ReviewerContextPolicy,
  type ReviewerInvocation,
  type ReviewerInvocationMode,
  type ReviewerInvocationProtocol,
  type ReviewerInvocationPurpose,
  type ReviewerTransport,
} from "./types.js";

export interface EnqueueReviewerInvocationInput {
  routeId: string;
  routeEpoch: number;
  handoffId?: string;
  workSessionId: string;
  workspaceSessionId: string;
  submissionId?: string;
  reviewEpoch?: number;
  packetSha256?: string;
  protocol?: ReviewerInvocationProtocol;
  purpose?: ReviewerInvocationPurpose;
  enrollmentId?: string;
  invocationMode?: ReviewerInvocationMode;
  transport: ReviewerTransport;
  contextPolicy: ReviewerContextPolicy;
  pickupDeadlineAt?: string;
  /** Optional native CDP browser payload when delegating legacy native_cdp routes. */
  browserTurnPayload?: Record<string, unknown>;
}

export interface ReviewerInvocationBroker {
  enqueue(input: EnqueueReviewerInvocationInput, now?: Date): { invocation: ReviewerInvocation; created: boolean; outboxEnqueued: boolean };
  dispatch(invocationId: string, now?: Date): Promise<{ invocation?: ReviewerInvocation; outcome: TransportDispatchOutcome }>;
  sweepWatchdogs(now?: Date): { expiredIds: string[] };
}

export function createReviewerInvocationBroker(deps: {
  invocations: ReviewerInvocationStore;
  dispatchOutbox?: Pick<DispatchOutbox, "enqueue">;
  transports?: Partial<Record<ReviewerTransport, ReviewerTransportAdapter>>;
}): ReviewerInvocationBroker {
  return {
    enqueue(input, now = new Date()) {
      const invocationMode = input.invocationMode ?? deriveInvocationMode(input.transport);
      const { invocation, created } = deps.invocations.createOrGet({
        routeId: input.routeId,
        routeEpoch: input.routeEpoch,
        handoffId: input.handoffId,
        workSessionId: input.workSessionId,
        workspaceSessionId: input.workspaceSessionId,
        submissionId: input.submissionId,
        reviewEpoch: input.reviewEpoch,
        packetSha256: input.packetSha256,
        protocol: input.protocol ?? "kontrol.review-browser-prompt.v1",
        purpose: input.purpose ?? "review_loop",
        enrollmentId: input.enrollmentId,
        invocationMode,
        transport: input.transport,
        contextPolicy: input.contextPolicy,
        pickupDeadlineAt: input.pickupDeadlineAt,
      }, now);

      let outboxEnqueued = false;
      if (!created) {
        return { invocation, created, outboxEnqueued };
      }

      // Scheduled pull and manual require no outbound network push — they are
      // ready immediately for authenticated pull claim.
      if (input.transport === "native_cdp" && input.browserTurnPayload && deps.dispatchOutbox) {
        deps.dispatchOutbox.enqueue({
          eventType: "reviewer.browser_turn.ready",
          aggregateId: String(input.browserTurnPayload.messageId ?? invocation.id),
          aggregateRevision: Number(input.browserTurnPayload.revision ?? invocation.revision),
          payload: input.browserTurnPayload,
        });
        outboxEnqueued = true;
      } else if (
        (input.transport === "mcp_events" || input.transport === "https_webhook" || input.transport === "email_relay")
        && deps.dispatchOutbox
      ) {
        deps.dispatchOutbox.enqueue({
          eventType: "reviewer.invocation.ready",
          aggregateId: invocation.id,
          aggregateRevision: invocation.revision,
          payload: {
            invocationId: invocation.id,
            transport: invocation.transport,
            protocol: invocation.protocol,
            routeId: invocation.routeId,
            routeEpoch: invocation.routeEpoch,
            workspaceSessionId: invocation.workspaceSessionId,
          },
        });
        outboxEnqueued = true;
      }

      return { invocation, created, outboxEnqueued };
    },

    async dispatch(invocationId, now = new Date()) {
      const invocation = deps.invocations.get(invocationId);
      if (!invocation) {
        return { outcome: { status: "failed", retryable: false, reason: `Unknown invocation ${invocationId}` } };
      }
      if (invocation.state !== "pending") {
        return { invocation, outcome: { status: "no_op_pull" } };
      }
      const adapter = deps.transports?.[invocation.transport];
      if (!adapter) {
        return {
          invocation,
          outcome: { status: "failed", retryable: false, reason: `No transport adapter registered for ${invocation.transport}` },
        };
      }
      const outcome = await adapter.dispatch(invocation);
      let updated: ReviewerInvocation | undefined = invocation;
      if (outcome.status === "dispatched") {
        updated = deps.invocations.markDispatched(invocation.id, outcome.receipt, now) ?? invocation;
      } else if (outcome.status === "accepted") {
        updated = deps.invocations.markAccepted(invocation.id, outcome.receipt, now) ?? invocation;
      } else if (outcome.status === "blocked_quota" || outcome.status === "blocked_auth" || outcome.status === "uncertain") {
        updated = deps.invocations.markBlocked(invocation.id, outcome.status, outcome.code, outcome.reason, outcome.receipt, now) ?? invocation;
      }
      return { invocation: updated, outcome };
    },

    sweepWatchdogs(now = new Date()) {
      return deps.invocations.sweepExpiredWatchdogs(now);
    },
  };
}
