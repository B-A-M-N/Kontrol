import type { ApprovalRequestManager } from "../approval-requests.js";
import type { DispatchOutbox, OutboxClaim } from "../dispatch-outbox.js";
import type { EventStore } from "../event-log.js";
import type { ApprovalPresentation } from "../approval-presentation.js";
import type { ApprovalSurfaceEventStore } from "../approval-surface.js";

export const APPROVAL_ATTENTION_EVENT = "reviewer.approval_attention.ready";
const WAITING_FOR_RESOLUTION = "awaiting_approval_resolution";
const LEASE_MS = 30_000;

/**
 * A-004: authenticated attention-target identity. A live long-poll is
 * delivery-target evidence only — never authorization. The identity scopes
 * the observation so reconciliation can tell WHICH surface instance is
 * reachable, and so stale connection generations never count.
 */
export interface ApprovalAttentionTarget {
  workspaceId: string;
  reviewerContextId: string;
  surfaceInstanceId: string;
  connectionGeneration: string;
  lastSeenAt: string;
}

/**
 * Workspace-scoped, non-authoritative attention for direct-MCP approvals.
 * The durable workspace event is the existing Workspace App delivery route;
 * the outbox only advances after that event is committed. No decision or
 * mutation authority is included in the payload.
 *
 * K-002: committing the attention event is delivery ATTEMPT evidence, not
 * presentation proof. The handler consults the live-target map, records the
 * delivery attempt in the durable presentation store, and arms the bounded
 * presentation-recovery deadline. Whether a human actually saw the card is
 * established only by a report_approval_presentation receipt.
 */
export interface ApprovalAttentionDispatcher {
  enqueue(request: ReturnType<ApprovalRequestManager["get"]>, options?: { presentationAttempt?: number }): void;
  reconcile(): void;
  setTargetAvailable(workspaceSessionId: string, available: boolean): void;
  /** A-004: register an authenticated target identity for this workspace. */
  setTargetIdentity(workspaceSessionId: string, target: Omit<ApprovalAttentionTarget, "workspaceId" | "lastSeenAt">, available: boolean): void;
  /** True when an authenticated UI target is long-polling this workspace. */
  hasLiveTarget(workspaceSessionId: string): boolean;
  /** A-004: bounded live-target identities for diagnostics/reconciliation. */
  liveTargets(workspaceSessionId: string): ApprovalAttentionTarget[];
  settle(approvalId: string): void;
  stop(): void;
}

export function createApprovalAttentionDispatcher(input: {
  outbox: DispatchOutbox;
  approvals: ApprovalRequestManager;
  events: EventStore;
  /** Narrow structural type: only what the dispatcher consumes. */
  presentations?: {
    markDeliveryPending(approvalId: string, workspaceSessionId?: string): ApprovalPresentation | undefined;
    requestAlternativeSurface(approvalId: string, reason: string, recoveryDeadline: string): ApprovalPresentation | undefined;
  };
  /** Optional durable surface-activity evidence store (K-001). */
  surfaceEvents?: ApprovalSurfaceEventStore;
}): ApprovalAttentionDispatcher {
  const workerId = `approval-attention-${process.pid}`;
  let draining = false;
  let rerun = false;
  let stopped = false;
  const availableTargets = new Map<string, number>();
  /** A-004: authenticated target identities keyed by surface instance. */
  const targetIdentities = new Map<string, ApprovalAttentionTarget>();
  const TARGET_IDENTITY_CAP = 64;

  function claimOf(event: { id: string; claimedBy?: string; claimToken?: string }): OutboxClaim {
    return { eventId: event.id, claimOwner: event.claimedBy ?? "", claimToken: event.claimToken ?? "" };
  }

  function enqueue(request: ReturnType<ApprovalRequestManager["get"]>, options?: { presentationAttempt?: number }): void {
    if (!request || request.status !== "pending" || request.origin !== "direct_mcp" || request.workSessionId) return;
    const workspaceSessionId = request.workspaceSessionId?.trim();
    if (!request.approvalId || !workspaceSessionId) return;
    // K17-004: the dedup identity is the approval ID plus the presentation
    // attempt revision. A recovery redrive mints a fresh delivery
    // correlation, so the replacement attempt gets its OWN outbox event —
    // the original attempt's row stays suspended until resolution and is
    // never silently reused for the redelivery.
    const presentationAttempt = options?.presentationAttempt;
    input.outbox.enqueue({
      eventType: APPROVAL_ATTENTION_EVENT,
      aggregateId: request.approvalId,
      aggregateRevision: presentationAttempt ?? 1,
      payload: {
        approvalId: request.approvalId,
        workspaceSessionId,
        origin: "direct_mcp",
        ...(presentationAttempt !== undefined ? { presentationAttempt } : {}),
        title: request.title.slice(0, 200),
        ...(request.tool ? { tool: request.tool.slice(0, 120) } : {}),
        createdAt: request.createdAt,
        ...(request.expiresAt ? { expiresAt: request.expiresAt } : {}),
      },
    });
  }

  async function handle(event: NonNullable<ReturnType<DispatchOutbox["claimNext"]>>): Promise<boolean> {
    const claim = claimOf(event);
    const request = input.approvals.get(event.aggregateId);
    if (!request || request.status !== "pending" || request.origin !== "direct_mcp") {
      input.outbox.markCompleted(claim);
      return true;
    }
    const workspaceSessionId = typeof event.payload.workspaceSessionId === "string"
      ? event.payload.workspaceSessionId
      : undefined;
    if (!workspaceSessionId || request.workspaceSessionId !== workspaceSessionId || request.workSessionId) {
      input.outbox.markCompleted(claim);
      return true;
    }
    try {
      // K17-005: a committed event plus a live waiter is delivery-ATTEMPT
      // evidence, not delivery or presentation proof. The label says exactly
      // that until a presentation receipt exists.
      const liveTarget = availableTargets.has(workspaceSessionId);
      input.events.appendEvent({
        type: APPROVAL_ATTENTION_EVENT,
        sessionId: workspaceSessionId,
        workspaceSessionId,
        payload: {
          ...event.payload,
          attentionState: liveTarget ? "attention_committed_with_live_target" : "attention_event_committed",
        },
      });
      if (liveTarget) input.surfaceEvents?.record(workspaceSessionId, "attention_target_active");
      else input.surfaceEvents?.record(workspaceSessionId, "attention_event_committed");
      // Record the delivery attempt in the durable presentation lifecycle and
      // arm the bounded recovery deadline. markDeliveryPending no-ops unless
      // the row is still `pending`; the deadline arms from the original
      // approval expiry so presentation failure never extends authorization.
      if (input.presentations) {
        const presentation = input.presentations.markDeliveryPending(request.approvalId, workspaceSessionId);
        if (presentation && presentation.state === "delivery_pending" && !presentation.recoveryDeadlineAt) {
          // A-003: the presentation deadline is INDEPENDENT of the approval
          // expiry — it bounds when failed delivery gets re-driven, not when
          // authorization lapses. Short initial deadline, capped by the
          // approval's own expiry so recovery never outlives authorization.
          const initialDeadlineMs = Date.now() + 60_000;
          const capped = request.expiresAt
            ? Math.min(initialDeadlineMs, Date.parse(request.expiresAt))
            : initialDeadlineMs;
          input.presentations.requestAlternativeSurface(
            request.approvalId,
            liveTarget
              ? "attention event committed to a live UI target; presentation receipt still outstanding"
              : "attention event committed with no live UI target; awaiting presentation receipt",
            new Date(capped).toISOString(),
          );
        }
      }
      // Keep a durable record of outstanding attention without redelivering it
      // on every wake. Resolution/expiry resumes this row for terminal cleanup.
      input.outbox.markSuspended(claim, WAITING_FOR_RESOLUTION);
      return true;
    } catch {
      input.outbox.release(claim, 1_000, "workspace approval-attention event could not be committed");
      return false;
    }
  }

  async function drain(): Promise<void> {
    if (stopped) return;
    if (draining) { rerun = true; return; }
    draining = true;
    try {
      do {
        rerun = false;
        input.outbox.reapExpiredClaims(LEASE_MS);
        for (;;) {
          const event = input.outbox.claimNext(workerId, LEASE_MS, [APPROVAL_ATTENTION_EVENT]);
          if (!event) break;
          if (!await handle(event)) break;
        }
      } while (!stopped && rerun);
    } finally {
      draining = false;
    }
  }

  const unsubscribe = input.outbox.subscribe(() => { void drain(); }, [APPROVAL_ATTENTION_EVENT]);

  return {
    enqueue,
    reconcile() {
      let before: { createdAt: string; id: string } | undefined;
      for (;;) {
        const page = input.approvals.listPendingPage(undefined, 100, before, "direct_mcp");
        for (const request of page.requests) enqueue(request);
        if (!page.hasMore || !page.nextBefore) break;
        before = page.nextBefore;
      }
      let suspendedAfter: { createdAt: string; id: string } | undefined;
      for (;;) {
        const page = input.outbox.listByStatusPage({
          status: "suspended",
          eventTypes: [APPROVAL_ATTENTION_EVENT],
          limit: 100,
          after: suspendedAfter,
        });
        for (const event of page.events) {
          const request = input.approvals.get(event.aggregateId);
          if (!request || request.status !== "pending" || request.origin !== "direct_mcp") {
            input.outbox.resumeSuspended(APPROVAL_ATTENTION_EVENT, "approvalId", event.aggregateId, WAITING_FOR_RESOLUTION);
          }
        }
        if (!page.hasMore || !page.nextAfter) break;
        suspendedAfter = page.nextAfter;
      }
      void drain();
    },
    setTargetAvailable(workspaceSessionId, available) {
      if (available) {
        availableTargets.set(workspaceSessionId, (availableTargets.get(workspaceSessionId) ?? 0) + 1);
        // K-001/K-002: a live attention target is positive surface evidence.
        input.surfaceEvents?.record(workspaceSessionId, "attention_target_active");
        void drain();
      } else {
        const remaining = (availableTargets.get(workspaceSessionId) ?? 0) - 1;
        if (remaining > 0) availableTargets.set(workspaceSessionId, remaining);
        else availableTargets.delete(workspaceSessionId);
      }
    },
    setTargetIdentity(workspaceSessionId, target, available) {
      if (available) {
        this.setTargetAvailable(workspaceSessionId, true);
        targetIdentities.set(target.surfaceInstanceId, {
          ...target,
          workspaceId: workspaceSessionId,
          lastSeenAt: new Date().toISOString(),
        });
        if (targetIdentities.size > TARGET_IDENTITY_CAP) {
          // Bounded: drop the least-recently-seen identity.
          let oldestKey: string | undefined;
          let oldestSeen = Number.POSITIVE_INFINITY;
          for (const [key, value] of targetIdentities) {
            const seen = Date.parse(value.lastSeenAt);
            if (seen < oldestSeen) { oldestSeen = seen; oldestKey = key; }
          }
          if (oldestKey) targetIdentities.delete(oldestKey);
        }
      } else {
        this.setTargetAvailable(workspaceSessionId, false);
        targetIdentities.delete(target.surfaceInstanceId);
      }
    },
    hasLiveTarget(workspaceSessionId) {
      return availableTargets.has(workspaceSessionId);
    },
    liveTargets(workspaceSessionId) {
      return [...targetIdentities.values()].filter((target) => target.workspaceId === workspaceSessionId);
    },
    settle(approvalId) {
      input.outbox.resumeSuspended(APPROVAL_ATTENTION_EVENT, "approvalId", approvalId, WAITING_FOR_RESOLUTION);
      void drain();
    },
    stop() {
      stopped = true;
      unsubscribe();
    },
  };
}
