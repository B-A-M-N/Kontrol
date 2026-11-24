/**
 * Startup reconciliation: paged expiry of pending approvals, orphaned
 * work-session approvals, terminal continuations, runtime states, and
 * terminal work-session grants. Extracted verbatim from src/server.ts
 * (P1.2); the createServer closures become an explicit dependency object.
 */
import type { DatabaseHandle } from "../db/client.js";
import type { ServerConfig } from "../config.js";
import { createDatabaseIntegrityMonitor } from "../runtime/database-integrity.js";
import { createApprovalRequestManager } from "../approval-requests.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createEventStore } from "../event-log.js";
import { createContinuationManager } from "../continuation.js";
import { createMaintenanceCoordinator } from "../runtime/maintenance.js";
import { createSupervisorRuns } from "../supervisor-runs.js";

import { createPolicyEngine } from "../policy.js";
import { isActionableReviewerContext } from "../review-routing/defaults.js";
import { TERMINAL_STATUSES } from "../review-workflow.js";

type ApprovalRequestManager = ReturnType<typeof createApprovalRequestManager>;
type WorkSessionManager = ReturnType<typeof createWorkSessionManager>;
type EventStore = ReturnType<typeof createEventStore>;
type ContinuationManager = ReturnType<typeof createContinuationManager>;
type MaintenanceCoordinator = ReturnType<typeof createMaintenanceCoordinator>;
type SupervisorRuns = ReturnType<typeof createSupervisorRuns>;
type PolicyEngine = ReturnType<typeof createPolicyEngine>;

export interface StartupRecoveryCounters {
  at: string;
  expiredApprovals: number;
  cancelledApprovals: number;
  supersededContinuations: number;
  releasedSupervisorLeases: number;
  reconciledWorkSessions: number;
  markedStaleWorkSessions: number;
  recoveryWork: {
    examinedRows: number;
    modifiedRows: number;
    totalDurationMs: number;
    longestSynchronousSliceMs: number;
  };
}

function recordRecoverySlice(counters: StartupRecoveryCounters, startedAt: number, examined: number, modified: number): void {
  const durationMs = Math.max(0, performance.now() - startedAt);
  counters.recoveryWork.examinedRows += examined;
  counters.recoveryWork.modifiedRows += modified;
  counters.recoveryWork.totalDurationMs += durationMs;
  counters.recoveryWork.longestSynchronousSliceMs = Math.max(counters.recoveryWork.longestSynchronousSliceMs, durationMs);
}

export interface StartupRecoveryDeps {
  readonly config: ServerConfig;
  readonly db: DatabaseHandle;
  readonly startupRecovery: StartupRecoveryCounters;
  readonly approvalRequests: ApprovalRequestManager;
  readonly onApprovalExpired?: (approvalId: string) => void;
  readonly workSessions: WorkSessionManager;
  readonly eventStore: EventStore;
  readonly continuationManager: ContinuationManager;
  readonly maintenance: MaintenanceCoordinator;
  readonly supervisorRuns: SupervisorRuns;
}

export interface StartupRecoveryHandles {
  readonly integrity: ReturnType<typeof createDatabaseIntegrityMonitor>;
  readonly databaseIntegrity: unknown;
  readonly terminalWorkSessionStatuses: Set<string>;
  reconcileTerminalGrants(policyEngine: PolicyEngine): void;
  stop(): void;
}

export function reconcileReplyDeliveryPage(db: DatabaseHandle, after?: { createdAt: string; id: string }, limit = 100): { examined: number; reconciled: number; next?: { createdAt: string; id: string } } {
  const page = db.sqlite.prepare(`select id, created_at from agent_message_replies
    where status = 'delivering'
      and (? is null or created_at > ? or (created_at = ? and id > ?))
    order by created_at, id limit ?`).all(after?.createdAt ?? null, after?.createdAt ?? null,
      after?.createdAt ?? null, after?.id ?? null, limit) as Array<{ id: string; created_at: string }>;
  for (const reply of page) db.sqlite.prepare("update agent_message_replies set status = 'awaiting_acknowledgement' where id = ? and status = 'delivering'").run(reply.id);
  const last = page.at(-1);
  return {
    reconciled: page.length,
    examined: page.length,
    ...(page.length === limit && last ? { next: { createdAt: last.created_at, id: last.id } } : {}),
  };
}

export function reconcileReviewHandoffPage(db: DatabaseHandle, afterId?: string, limit = 100): { examined: number; reconciled: number; nextAfterId?: string } {
  const rows = db.sqlite.prepare(`select h.id, ws.status as work_session_status
      from review_handoffs h left join work_sessions ws on ws.id = h.work_session_id
      where h.status not in ('closed', 'feedback_committed')
        and (ws.id is null or ws.status in ('approved', 'rejected', 'cancelled', 'failed', 'failed_protocol'))
        and (? is null or h.id > ?)
      order by h.id limit ?`)
    .all(afterId ?? null, afterId ?? null, limit) as Array<{ id: string; work_session_status: string | null }>;
  let reconciled = 0;
  for (const row of rows) {
    const terminalSession = ["approved", "rejected", "cancelled", "failed", "failed_protocol"].includes(row.work_session_status ?? "");
    if (!terminalSession && row.work_session_status !== null) continue;
    reconciled += db.sqlite.prepare("update review_handoffs set status = 'closed', completed_at = coalesce(completed_at, ?) where id = ? and status not in ('closed', 'feedback_committed')")
      .run(new Date().toISOString(), row.id).changes;
  }
  const last = rows.at(-1);
  return { examined: rows.length, reconciled, ...(rows.length === limit && last ? { nextAfterId: last.id } : {}) };
}

/**
 * Startup reconciliation for terminal work sessions that still retain active or
 * paused review routes, active/pending reviewer threads, unused activation
 * grants, unsettled handoffs, active browser turns, or work-session grants.
 *
 * Uses the canonical `TERMINAL_STATUSES` authority from `src/review-workflow.ts`.
 * Bounded, atomic per session, idempotent, and restart-safe.
 */
export function reconcileTerminalWorkSessionRoutesPage(
  db: DatabaseHandle,
  eventStore?: Pick<EventStore, "appendEvent">,
  afterId?: string,
  limit = 100,
): { examined: number; reconciled: number; nextAfterId?: string } {
  const terminalList = [...TERMINAL_STATUSES];
  const placeholders = terminalList.map(() => "?").join(", ");
  const rows = db.sqlite.prepare(`
    select rr.id, rr.work_session_id, rr.route_epoch, rr.revision, rr.status,
           ws.id as existing_ws_id, ws.status as work_session_status
      from review_routes rr
      left join work_sessions ws on ws.id = rr.work_session_id
     where rr.status in ('active', 'paused')
       and (ws.id is null or ws.status in (${placeholders}))
       and (? is null or rr.id > ?)
     order by rr.id
     limit ?
  `).all(...terminalList, afterId ?? null, afterId ?? null, limit) as Array<{
    id: string;
    work_session_id: string;
    route_epoch: number;
    revision: number;
    status: string;
    existing_ws_id: string | null;
    work_session_status: string | null;
  }>;

  let reconciled = 0;
  const now = new Date().toISOString();
  for (const row of rows) {
    const changed = db.sqlite.transaction(() => {
      const routeRes = db.sqlite.prepare(`
        update review_routes
           set status = 'closed',
               route_epoch = route_epoch + 1,
               revision = revision + 1,
               updated_at = ?
         where id = ? and status in ('active', 'paused') and revision = ?
      `).run(now, row.id, row.revision);
      if (routeRes.changes !== 1) return false;

      db.sqlite.prepare(`
        update review_threads
           set status = 'closed',
               revision = revision + 1
         where route_id = ? and status != 'closed'
      `).run(row.id);

      db.sqlite.prepare(`
        update review_thread_activations
           set revoked_at = coalesce(revoked_at, ?)
         where route_id = ? and revoked_at is null
      `).run(now, row.id);

      db.sqlite.prepare(`
        update review_handoffs
           set status = 'closed',
               claimed_by_principal_id = null,
               claimed_by_owner_context_id = null,
               claim_expires_at = null,
               completed_at = coalesce(completed_at, ?),
               revision = revision + 1
         where route_id = ? and status not in ('closed', 'feedback_committed')
      `).run(now, row.id);

      db.sqlite.prepare(`
        update review_thread_messages
           set status = 'superseded',
               revision = revision + 1,
               updated_at = ?
         where work_session_id = ? and status in ('queued', 'presenting', 'presented')
      `).run(now, row.work_session_id);

      db.sqlite.prepare(`
        update review_browser_turns
           set state = 'superseded',
               lease_token_sha256 = null,
               lease_expires_at = null
         where review_thread_id in (select id from review_threads where route_id = ?)
           and state in ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain')
      `).run(row.id);

      db.sqlite.prepare(`
        update policy_approval_grants
           set revoked_at = coalesce(revoked_at, ?)
         where scope = 'work_session' and scope_id = ? and revoked_at is null
      `).run(now, row.work_session_id);

      return true;
    })();

    if (changed) {
      reconciled += 1;
      if (row.existing_ws_id) {
        eventStore?.appendEvent({
          type: "review.route.reconciled_terminal_session",
          sessionId: row.work_session_id,
          payload: {
            routeId: row.id,
            previousRouteStatus: row.status,
            workSessionStatus: row.work_session_status,
            reason: "startup_reconciliation: terminal work session cannot retain active/paused review route or thread",
          },
        }, { publish: false });
      }
    }
  }
  const last = rows.at(-1);
  return { examined: rows.length, reconciled, ...(rows.length === limit && last ? { nextAfterId: last.id } : {}) };
}

export interface WorkflowLifecycleRecoveryReport {
  activeRoutesOnTerminalSessions: number;
  pausedRoutesNeedingRecovery: number;
  activeRoutesMissingThread: number;
  nonTerminalWithActiveRoute: number;
  nonTerminalUnrouted: {
    total: number;
    awaitingReview: number;
    inProgress: number;
    oldestCreatedAt?: string;
  };
}

/**
 * Read-only diagnostic projection of workflow lifecycle consistency.
 * Never mutates or cancels non-terminal historical sessions.
 */
export function inspectWorkflowLifecycleRecovery(db: DatabaseHandle): WorkflowLifecycleRecoveryReport {
  const terminalList = [...TERMINAL_STATUSES];
  const placeholders = terminalList.map(() => "?").join(", ");
  const activeRoutesOnTerminalSessions = (db.sqlite.prepare(`
    select count(*) as c
      from review_routes rr
      left join work_sessions ws on ws.id = rr.work_session_id
     where rr.status in ('active', 'paused')
       and (ws.id is null or ws.status in (${placeholders}))
  `).get(...terminalList) as { c: number }).c;

  const pausedRoutesNeedingRecovery = (db.sqlite.prepare(`
    select count(*) as c from review_routes where status = 'paused'
  `).get() as { c: number }).c;

  const activeRoutesMissingThread = (db.sqlite.prepare(`
    select count(*) as c
      from review_routes rr
      left join review_threads rt
        on rt.route_id = rr.id
       and rt.route_epoch = rr.route_epoch
       and rt.work_session_id = rr.work_session_id
       and rt.status = 'active'
     where rr.status = 'active'
       and rr.delivery_transport in ('mcp_app', 'native_cdp')
       and rt.id is null
  `).get() as { c: number }).c;

  const nonTerminalWithActiveRoute = (db.sqlite.prepare(`
    select count(*) as c
      from work_sessions ws
      join review_routes rr on rr.work_session_id = ws.id and rr.status = 'active'
     where ws.status not in (${placeholders})
  `).get(...terminalList) as { c: number }).c;

  const unrouted = db.sqlite.prepare(`
    select count(*) as total,
           sum(case when ws.status = 'awaiting_review' then 1 else 0 end) as awaitingReview,
           sum(case when ws.status = 'in_progress' then 1 else 0 end) as inProgress,
           min(ws.created_at) as oldestCreatedAt
      from work_sessions ws
      left join review_routes rr on rr.work_session_id = ws.id
     where ws.status not in (${placeholders})
       and rr.id is null
  `).get(...terminalList) as {
    total: number;
    awaitingReview: number | null;
    inProgress: number | null;
    oldestCreatedAt: string | null;
  };

  return {
    activeRoutesOnTerminalSessions,
    pausedRoutesNeedingRecovery,
    activeRoutesMissingThread,
    nonTerminalWithActiveRoute,
    nonTerminalUnrouted: {
      total: unrouted.total ?? 0,
      awaitingReview: unrouted.awaitingReview ?? 0,
      inProgress: unrouted.inProgress ?? 0,
      ...(unrouted.oldestCreatedAt ? { oldestCreatedAt: unrouted.oldestCreatedAt } : {}),
    },
  };
}

/**
 * Startup reconciliation for legacy active `mcp_app` / `native_cdp` routes
 * that lack a deliverable current-epoch active reviewer thread: pause them
 * with an explicit `review.route.needs_recovery` event rather than silently
 * manufacturing destination authority at submission time.
 */
export function reconcileLegacyRoutesWithoutThreadPage(
  db: DatabaseHandle,
  eventStore?: Pick<EventStore, "appendEvent">,
  afterId?: string,
  limit = 100,
): { examined: number; reconciled: number; nextAfterId?: string } {
  const rows = db.sqlite.prepare(`
    select rr.id, rr.work_session_id, rr.route_epoch, rr.revision, rr.delivery_transport, rr.browser_profile_id,
           rt.id as thread_id, rt.status as thread_status, rt.reviewer_principal_id, rt.reviewer_context_id,
           rt.browser_profile_id as thread_profile_id
      from review_routes rr
      left join review_threads rt
        on rt.route_id = rr.id
       and rt.route_epoch = rr.route_epoch
       and rt.work_session_id = rr.work_session_id
     where rr.status = 'active'
       and rr.delivery_transport in ('mcp_app', 'native_cdp')
       and (? is null or rr.id > ?)
     order by rr.id
     limit ?
  `).all(afterId ?? null, afterId ?? null, limit) as Array<{
    id: string;
    work_session_id: string;
    route_epoch: number;
    revision: number;
    delivery_transport: string;
    browser_profile_id: string | null;
    thread_id: string | null;
    thread_status: string | null;
    reviewer_principal_id: string | null;
    reviewer_context_id: string | null;
    thread_profile_id: string | null;
  }>;
  let reconciled = 0;
  const now = new Date().toISOString();
  for (const row of rows) {
    let validThread = Boolean(row.thread_id && row.thread_status === "active");
    if (validThread && row.delivery_transport === "native_cdp") {
      validThread = row.reviewer_principal_id === "webui-reviewer"
        && Boolean(row.browser_profile_id)
        && row.thread_profile_id === row.browser_profile_id;
    } else if (validThread && row.delivery_transport === "mcp_app") {
      validThread = Boolean(row.reviewer_principal_id?.trim())
        && row.reviewer_principal_id !== "webui-reviewer"
        && isActionableReviewerContext(row.reviewer_context_id);
    }
    if (validThread) continue;
    const updated = db.sqlite.prepare(
      "update review_routes set status = 'paused', revision = revision + 1, updated_at = ? where id = ? and status = 'active' and revision = ?",
    ).run(now, row.id, row.revision);
    if (updated.changes === 1) {
      reconciled += 1;
      eventStore?.appendEvent({
        type: "review.route.needs_recovery",
        sessionId: row.work_session_id,
        payload: {
          routeId: row.id,
          routeEpoch: row.route_epoch,
          deliveryTransport: row.delivery_transport,
          reason: "startup_reconciliation: active route missing compatible current-epoch reviewer thread; paused as needs_recovery",
        },
      }, { publish: false });
    }
  }
  const last = rows.at(-1);
  return { examined: rows.length, reconciled, ...(rows.length === limit && last ? { nextAfterId: last.id } : {}) };
}

export function reconcileTerminalGrantPage(
  db: DatabaseHandle,
  policyEngine: Pick<PolicyEngine, "revokeScope">,
  afterId?: string,
  limit = 100,
): { examined: number; reconciled: number; nextAfterId?: string } {
  const grantScopes = db.sqlite.prepare(`
    select distinct g.scope_id as id
    from policy_approval_grants g
    left join work_sessions ws on ws.id = g.scope_id
    where g.scope = 'work_session'
      and g.revoked_at is null
      and (g.expires_at is null or g.expires_at > ?)
      and (ws.id is null or ws.status in ('approved', 'rejected', 'cancelled', 'failed', 'failed_protocol'))
      and (? is null or g.scope_id > ?)
    order by g.scope_id
    limit ?
  `).all(new Date().toISOString(), afterId ?? null, afterId ?? null, limit) as Array<{ id: string }>;
  for (const row of grantScopes) policyEngine.revokeScope("work_session", row.id);
  const last = grantScopes.at(-1);
  return {
    examined: grantScopes.length,
    reconciled: grantScopes.length,
    ...(grantScopes.length === limit && last ? { nextAfterId: last.id } : {}),
  };
}

export function createStartupReconciliation(deps: StartupRecoveryDeps): StartupRecoveryHandles {
  const { config, db, approvalRequests, workSessions, eventStore, continuationManager, maintenance } = deps;
  const startupRecovery = deps.startupRecovery;
  const integrity = createDatabaseIntegrityMonitor(config);
  const databaseIntegrity = integrity.state;
  const terminalWorkSessionStatuses = new Set(["approved", "rejected", "cancelled", "failed", "failed_protocol"]);
  let startupRecoveryStopped = false;
  // P1: a direct MCP approval is a PENDING HUMAN DECISION, not an orphan. It
  // parks no live waiter, so it consumes no execution resources and stays
  // decidable until its normal approval TTL — expirePending (startup and
  // maintenance) is the only automatic cancellation path. The reattach
  // deadline remains a diagnostic classification (abandoned_operation), never
  // a cancellation trigger.
  // Expire pending approvals once during startup as well as during the normal
  // maintenance loop. This keeps expiry correct across long idle periods and
  // makes the recovery count reflect actual rows changed at startup.
  const expireStartupApprovalPage = (): void => {
    if (startupRecoveryStopped) return;
    const pageStartedAt = performance.now();
    const expired = approvalRequests.expirePending(undefined, 100);
    for (const approval of expired) {
      deps.onApprovalExpired?.(approval.approvalId);
      const session = approval.workSessionId ? workSessions.get(approval.workSessionId) : undefined;
      startupRecovery.expiredApprovals++;
      if (session) {
        eventStore.appendEvent({
          type: "recovery.approval.expired",
          sessionId: session.id,
          payload: { approvalId: approval.approvalId, reason: "approval expired during startup reconciliation" },
        }, { publish: false });
      }
    }
    recordRecoverySlice(startupRecovery, pageStartedAt, expired.length, expired.length);
    if (expired.length === 100) setImmediate(expireStartupApprovalPage);
  };
  expireStartupApprovalPage();
  // Durable rows survive a process restart; live transports and in-memory
  // worker maps do not. Reconcile only objects whose durable references make
  // their liveness unambiguous, and record each repair in the session event
  // log so recovery is inspectable rather than silently mutating state.
  const reconcileWorkSessionApprovalPage = (before?: { createdAt: string; id: string }): void => {
    if (startupRecoveryStopped) return;
    const pageStartedAt = performance.now();
    const page = approvalRequests.listPendingPage(undefined, 100, before, "work_session");
    let modified = 0;
    for (const approval of page.requests) {
      const session = approval.workSessionId ? workSessions.get(approval.workSessionId) : undefined;
      const orphaned = Boolean(approval.workSessionId && (!session || terminalWorkSessionStatuses.has(session.status)));
      if (!orphaned) continue;
      const status = "cancelled" as const;
      approvalRequests.resolve(approval.approvalId, { status, reason: "startup_reconciliation: referenced work session is terminal or missing", reviewerId: "kontrol-startup" });
      modified += 1;
      startupRecovery.cancelledApprovals++;
      if (session) {
        eventStore.appendEvent({
          type: "recovery.approval.reconciled",
          sessionId: session.id,
          payload: { approvalId: approval.approvalId, status, reason: "startup_reconciliation" },
        }, { publish: false });
      }
    }
    recordRecoverySlice(startupRecovery, pageStartedAt, page.requests.length, modified);
    if (page.hasMore) setImmediate(() => reconcileWorkSessionApprovalPage(page.nextBefore));
  };
  reconcileWorkSessionApprovalPage();
  // Recovery is deliberately paged. The old unrestricted join could block
  // startup on a pathological continuation history, while only repairing the
  // first page would leave terminal references behind forever. Reconcile one
  // bounded page synchronously, then yield the remainder after the server can
  // serve requests.
  const reconcileContinuationPage = (afterId?: string): void => {
    if (startupRecoveryStopped) return;
    const pageStartedAt = performance.now();
    const continuationRows = db.sqlite.prepare(`
      select c.id, c.session_id as sessionId, c.status, ws.status as workSessionStatus
      from continuations c
      left join work_sessions ws on ws.id = c.session_id
      where c.status in ('pending', 'claimed')
        and (? is null or c.id > ?)
      order by c.id
      limit ?
    `).all(afterId ?? null, afterId ?? null, 100) as Array<{ id: string; sessionId: string; status: string; workSessionStatus?: string | null }>;
    let modified = 0;
    for (const continuation of continuationRows) {
      if (continuation.workSessionStatus && !terminalWorkSessionStatuses.has(continuation.workSessionStatus)) continue;
      if (!continuationManager.supersede(continuation.id, "startup_reconciliation: referenced work session is terminal or missing")) continue;
      startupRecovery.supersededContinuations++;
      modified += 1;
      if (continuation.workSessionStatus) {
        eventStore.appendEvent({
          type: "recovery.continuation.superseded",
          sessionId: continuation.sessionId,
          payload: { continuationId: continuation.id, reason: "startup_reconciliation" },
        }, { publish: false });
      }
    }
    recordRecoverySlice(startupRecovery, pageStartedAt, continuationRows.length, modified);
    if (continuationRows.length === 100) {
      const nextAfterId = continuationRows[continuationRows.length - 1]?.id;
      if (nextAfterId) setImmediate(() => reconcileContinuationPage(nextAfterId));
    }
  };
  reconcileContinuationPage();
  // Runtime reconciliation is also paged during startup. Keep the first page
  // bounded, then yield between every subsequent page instead of deferring an
  // arbitrarily large remainder to the next five-minute maintenance tick.
  const reconcileRuntimeStatePage = (afterId?: string): void => {
    if (startupRecoveryStopped) return;
    const pageStartedAt = performance.now();
    const page = workSessions.reconcileRuntimeStates(afterId, 100);
    maintenance.resumeRuntimeReconciliationFrom(page.hasMore ? page.nextAfterId : undefined);
    startupRecovery.reconciledWorkSessions += page.reconciled;
    startupRecovery.markedStaleWorkSessions += page.markedStale;
    recordRecoverySlice(startupRecovery, pageStartedAt, page.examined ?? page.reconciled + page.markedStale, page.reconciled);
    if (page.hasMore && page.nextAfterId) {
      setImmediate(() => reconcileRuntimeStatePage(page.nextAfterId));
    }
  };
  reconcileRuntimeStatePage();
  // Reconcile grants created by an older process that terminated before its
  // lifecycle callback ran. Workspace grants intentionally survive restart;
  // work-session grants never survive the terminal boundary. Select only IDs
  // and page the history so startup does not hydrate a bounded projection and
  // silently miss older terminal sessions.
  // Replies survive restart. `delivering` was recorded only after an adapter
  // acceptance receipt, so preserve that fact and await the worker's exact ack
  // instead of making an already dispatched reply eligible for another send.
  const reconcileReplyPage = (after?: { createdAt: string; id: string }): void => {
    if (startupRecoveryStopped) return;
    const pageStartedAt = performance.now();
    const page = reconcileReplyDeliveryPage(db, after);
    recordRecoverySlice(startupRecovery, pageStartedAt, page.examined, page.reconciled);
    if (page.next) setImmediate(() => reconcileReplyPage(page.next));
  };
  reconcileReplyPage();

  // Stale review handoffs: mark claimed handoffs of terminal sessions closed,
  // and queued isolated handoffs remain awaiting attachment.
  const reconcileHandoffPage = (afterId?: string): void => {
    if (startupRecoveryStopped) return;
    const pageStartedAt = performance.now();
    const page = reconcileReviewHandoffPage(db, afterId);
    recordRecoverySlice(startupRecovery, pageStartedAt, page.examined, page.reconciled);
    if (page.nextAfterId) setImmediate(() => reconcileHandoffPage(page.nextAfterId));
  };
  reconcileHandoffPage();

  const reconcileTerminalRoutesPage = (afterId?: string): void => {
    if (startupRecoveryStopped) return;
    const pageStartedAt = performance.now();
    const page = reconcileTerminalWorkSessionRoutesPage(db, eventStore, afterId);
    recordRecoverySlice(startupRecovery, pageStartedAt, page.examined, page.reconciled);
    if (page.nextAfterId) setImmediate(() => reconcileTerminalRoutesPage(page.nextAfterId));
  };
  reconcileTerminalRoutesPage();

  const reconcileLegacyRoutesPage = (afterId?: string): void => {
    if (startupRecoveryStopped) return;
    const pageStartedAt = performance.now();
    const page = reconcileLegacyRoutesWithoutThreadPage(db, eventStore, afterId);
    recordRecoverySlice(startupRecovery, pageStartedAt, page.examined, page.reconciled);
    if (page.nextAfterId) setImmediate(() => reconcileLegacyRoutesPage(page.nextAfterId));
  };
  reconcileLegacyRoutesPage();

  const reconcileTerminalGrantBatch = (policyEngine: PolicyEngine, afterId?: string): void => {
    if (startupRecoveryStopped) return;
    const pageStartedAt = performance.now();
    const page = reconcileTerminalGrantPage(db, policyEngine, afterId, 100);
    recordRecoverySlice(startupRecovery, pageStartedAt, page.examined, page.reconciled);
    if (page.nextAfterId) {
      setImmediate(() => reconcileTerminalGrantBatch(policyEngine, page.nextAfterId));
    }
  };
  return {
    integrity,
    databaseIntegrity,
    terminalWorkSessionStatuses,
    reconcileTerminalGrants(policyEngine) {
      reconcileTerminalGrantBatch(policyEngine);
    },
    stop(): void {
      startupRecoveryStopped = true;
    },
  };
}
