import type { ApprovalRequestManager } from "../approval-requests.js";
import type { DispatchOutbox, OutboxClaim } from "../dispatch-outbox.js";
import type { EventStore } from "../event-log.js";

export const APPROVAL_ATTENTION_EVENT = "reviewer.approval_attention.ready";
const WAITING_FOR_RESOLUTION = "awaiting_approval_resolution";
const LEASE_MS = 30_000;

/**
 * Workspace-scoped, non-authoritative attention for direct-MCP approvals.
 * The durable workspace event is the existing Workspace App delivery route;
 * the outbox only advances after that event is committed. No decision or
 * mutation authority is included in the payload.
 */
export interface ApprovalAttentionDispatcher {
  enqueue(request: ReturnType<ApprovalRequestManager["get"]>): void;
  reconcile(): void;
  setTargetAvailable(workspaceSessionId: string, available: boolean): void;
  settle(approvalId: string): void;
  stop(): void;
}

export function createApprovalAttentionDispatcher(input: {
  outbox: DispatchOutbox;
  approvals: ApprovalRequestManager;
  events: EventStore;
}): ApprovalAttentionDispatcher {
  const workerId = `approval-attention-${process.pid}`;
  let draining = false;
  let rerun = false;
  let stopped = false;
  const availableTargets = new Map<string, number>();

  function claimOf(event: { id: string; claimedBy?: string; claimToken?: string }): OutboxClaim {
    return { eventId: event.id, claimOwner: event.claimedBy ?? "", claimToken: event.claimToken ?? "" };
  }

  function enqueue(request: ReturnType<ApprovalRequestManager["get"]>): void {
    if (!request || request.status !== "pending" || request.origin !== "direct_mcp" || request.workSessionId) return;
    const workspaceSessionId = request.workspaceSessionId?.trim();
    if (!request.approvalId || !workspaceSessionId) return;
    input.outbox.enqueue({
      eventType: APPROVAL_ATTENTION_EVENT,
      aggregateId: request.approvalId,
      aggregateRevision: 1,
      payload: {
        approvalId: request.approvalId,
        workspaceSessionId,
        origin: "direct_mcp",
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
      input.events.appendEvent({
        type: APPROVAL_ATTENTION_EVENT,
        sessionId: workspaceSessionId,
        workspaceSessionId,
        payload: {
          ...event.payload,
          attentionState: "attention_event_committed",
        },
      });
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
        void drain();
      } else {
        const remaining = (availableTargets.get(workspaceSessionId) ?? 0) - 1;
        if (remaining > 0) availableTargets.set(workspaceSessionId, remaining);
        else availableTargets.delete(workspaceSessionId);
      }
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
