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
import { closeReviewAuthorityForTerminalSession } from "../review-routing/terminal-cleanup.js";
import { TERMINAL_STATUSES } from "../review-workflow.js";
import { createReviewerInvocationBroker } from "../reviewer-invocation/broker.js";
import { ReviewerInvocationStore } from "../reviewer-invocation/invocation-store.js";
import { deriveInvocationMode, deriveContextPolicyFromRouteMode } from "../reviewer-invocation/types.js";
import { createParticipantStore } from "../participants/store.js";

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
  reconciledExpiredParticipantClaims?: number;
  reconciledCancellationIntents?: number;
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
 * K17-017: replacement-invocation rematerialization. After an authorized
 * route replacement supersedes the old route epoch, the same pending
 * submission must become actionable through the NEW route — there must be
 * no state where the old invocation is superseded, the replacement route
 * exists, and NO reviewer can claim the pending submission.
 *
 * Bounded, restart-safe, idempotent (createOrGet dedupes on
 * handoff+routeEpoch). For each superseded review-loop invocation whose
 * handoff is still open and whose route is now active at a NEWER epoch with
 * an external transport, materialize the replacement invocation under the
 * new epoch with the SAME canonical packet and submission identity.
 */
export function reconcileReplacementInvocationsPage(db: DatabaseHandle, afterId?: string, limit = 100): { examined: number; rematerialized: number; nextAfterId?: string } {
  const rows = db.sqlite.prepare(`
    select old.id as oldInvocationId, old.handoff_id as handoffId, old.work_session_id as workSessionId,
           old.workspace_session_id as workspaceSessionId, old.submission_id as submissionId,
           old.review_epoch as reviewEpoch, old.packet_sha256 as packetSha256,
           old.protocol as protocol, old.enrollment_id as oldEnrollmentId
      from reviewer_invocations old
     where old.state = 'superseded'
       and old.protocol = 'kontrol.review-browser-prompt.v1'
       and old.handoff_id is not null
       and (? is null or old.id > ?)
     order by old.id limit ?
  `).all(afterId ?? null, afterId ?? null, limit) as Array<{
    oldInvocationId: string;
    handoffId: string;
    workSessionId: string;
    workspaceSessionId: string;
    submissionId: string | null;
    reviewEpoch: number | null;
    packetSha256: string | null;
    protocol: string;
    oldEnrollmentId: string | null;
  }>;
  let rematerialized = 0;
  for (const row of rows) {
    // The handoff must still be actionable (not closed/feedback_committed).
    const handoff = db.sqlite.prepare(`
      select id, status from review_handoffs where id = ?
    `).get(row.handoffId) as { id: string; status: string } | undefined;
    if (!handoff || handoff.status === "closed" || handoff.status === "feedback_committed") continue;
    // The route must be active at a NEWER epoch with an external transport.
    const route = db.sqlite.prepare(`
      select r.id, r.route_epoch as routeEpoch, r.reviewer_transport as reviewerTransport,
             r.delivery_transport as deliveryTransport, r.invocation_mode as invocationMode,
             r.context_policy as contextPolicy, r.enrollment_id as enrollmentId, r.mode
        from review_routes r
       where r.id = (select route_id from reviewer_invocations where id = ?)
         and r.status = 'active'
         and r.route_epoch > (select route_epoch from reviewer_invocations where id = ?)
    `).get(row.oldInvocationId, row.oldInvocationId) as {
      id: string;
      routeEpoch: number;
      reviewerTransport?: string;
      deliveryTransport?: string;
      invocationMode?: string;
      contextPolicy?: string;
      enrollmentId?: string | null;
      mode?: string;
    } | undefined;
    if (!route) continue;
    const transport = (route.reviewerTransport ?? route.deliveryTransport) as import("../reviewer-invocation/types.js").ReviewerTransport | undefined;
    if (!transport || transport === "manual") continue;
    // The submission must still be pending review (no committed feedback).
    if (row.submissionId) {
      const feedback = db.sqlite.prepare(`
        select id from work_session_feedback where submission_id = ? limit 1
      `).get(row.submissionId);
      if (feedback) continue;
    }
    const broker = createReviewerInvocationBroker({
      db,
      invocations: new ReviewerInvocationStore(db),
    });
    const { created } = broker.enqueue({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      handoffId: row.handoffId,
      workSessionId: row.workSessionId,
      workspaceSessionId: row.workspaceSessionId,
      ...(row.submissionId ? { submissionId: row.submissionId } : {}),
      ...(row.reviewEpoch !== null ? { reviewEpoch: row.reviewEpoch } : {}),
      ...(row.packetSha256 ? { packetSha256: row.packetSha256 } : {}),
      protocol: "kontrol.review-browser-prompt.v1",
      purpose: "review_loop",
      ...(route.enrollmentId ? { enrollmentId: route.enrollmentId } : {}),
      invocationMode: (route.invocationMode as import("../reviewer-invocation/types.js").ReviewerInvocationMode | null)
        ?? deriveInvocationMode(transport),
      transport,
      contextPolicy: (route.contextPolicy as import("../reviewer-invocation/types.js").ReviewerContextPolicy | null)
        ?? deriveContextPolicyFromRouteMode((route.mode ?? "workspace") as never),
    });
    if (created) rematerialized++;
  }
  const last = rows.at(-1);
  return {
    examined: rows.length,
    rematerialized,
    ...(rows.length === limit && last ? { nextAfterId: last.oldInvocationId } : {}),
  };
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
      const summary = closeReviewAuthorityForTerminalSession(db, row.work_session_id, now);
      return summary.closedRoutes > 0;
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

export interface UnroutedSessionClassification {
  workSessionId: string;
  workspaceSessionId: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  latestRunStatus?: string;
  latestSubmissionStatus?: string;
  openContinuations: number;
  holdsWorkspaceLease: boolean;
  recoverability: "awaiting_human_review" | "active_leased_worker" | "recoverable_attach_route" | "stale_unowned";
  recommendedAction: "review_in_workspace_app_or_cancel" | "inspect_active_worker" | "attach_review_route_or_cancel" | "cancel_stale_session";
}

export interface WorkflowLifecycleRecoveryReport {
  activeRoutesOnTerminalSessions: number;
  pausedRoutesNeedingRecovery: number;
  interruptedPinnedActivations: number;
  operatorPausedRoutes: number;
  activeRoutesMissingThread: number;
  nonTerminalWithActiveRoute: number;
  nonTerminalUnrouted: {
    total: number;
    awaitingReview: number;
    inProgress: number;
    oldestCreatedAt?: string;
    sample: UnroutedSessionClassification[];
  };
}

/**
 * Read-only diagnostic projection of workflow lifecycle consistency.
 * Classifies unrouted non-terminal historical sessions by execution ownership,
 * submission state, continuation, workspace lease, and recoverability without
 * blindly mutating or cancelling them.
 */
export function inspectWorkflowLifecycleRecovery(db: DatabaseHandle, sampleLimit = 50): WorkflowLifecycleRecoveryReport {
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

  const interruptedPinnedActivations = (db.sqlite.prepare(`
    select count(*) as c
      from review_routes rr
      join review_threads rt
        on rt.route_id = rr.id
       and rt.route_epoch = rr.route_epoch
     where rr.status = 'paused'
       and rr.delivery_transport = 'native_cdp'
       and rr.mode = 'pinned_conversation'
       and rt.status = 'paused'
       and rt.conversation_binding_status in ('binding_pending', 'binding_verified')
  `).get() as { c: number }).c;

  const operatorPausedRoutes = Math.max(0, pausedRoutesNeedingRecovery - interruptedPinnedActivations);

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

  const sampleRows = db.sqlite.prepare(`
    select ws.id, ws.workspace_session_id as workspaceSessionId, ws.status,
           ws.created_at as createdAt, ws.updated_at as updatedAt,
           (select ar.status from acp_runs ar where ar.work_session_id = ws.id order by ar.created_at desc limit 1) as latestRunStatus,
           (select rs.status from work_session_submissions rs where rs.work_session_id = ws.id order by rs.submission_number desc limit 1) as latestSubmissionStatus,
           (select count(*) from continuations c where c.session_id = ws.id and c.status in ('pending', 'claimed')) as openContinuations,
           (select count(*) from workspace_leases wl where wl.work_session_id = ws.id) as activeLeases
      from work_sessions ws
      left join review_routes rr on rr.work_session_id = ws.id
     where ws.status not in (${placeholders})
       and rr.id is null
     order by ws.updated_at desc
     limit ?
  `).all(...terminalList, sampleLimit) as Array<{
    id: string;
    workspaceSessionId: string;
    status: string;
    createdAt: string;
    updatedAt: string;
    latestRunStatus: string | null;
    latestSubmissionStatus: string | null;
    openContinuations: number;
    activeLeases: number;
  }>;

  const sample: UnroutedSessionClassification[] = sampleRows.map((row) => {
    const holdsWorkspaceLease = row.activeLeases > 0;
    const recoverability: UnroutedSessionClassification["recoverability"] =
      row.status === "awaiting_review" && row.latestSubmissionStatus === "pending"
        ? "awaiting_human_review"
        : holdsWorkspaceLease && (row.latestRunStatus === "running" || row.latestRunStatus === "dispatched")
          ? "active_leased_worker"
          : row.openContinuations > 0 || row.latestSubmissionStatus === "pending"
            ? "recoverable_attach_route"
            : "stale_unowned";
    const recommendedAction: UnroutedSessionClassification["recommendedAction"] =
      recoverability === "awaiting_human_review"
        ? "review_in_workspace_app_or_cancel"
        : recoverability === "active_leased_worker"
          ? "inspect_active_worker"
          : recoverability === "recoverable_attach_route"
            ? "attach_review_route_or_cancel"
            : "cancel_stale_session";
    return {
      workSessionId: row.id,
      workspaceSessionId: row.workspaceSessionId,
      status: row.status,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ...(row.latestRunStatus ? { latestRunStatus: row.latestRunStatus } : {}),
      ...(row.latestSubmissionStatus ? { latestSubmissionStatus: row.latestSubmissionStatus } : {}),
      openContinuations: row.openContinuations,
      holdsWorkspaceLease,
      recoverability,
      recommendedAction,
    };
  });

  return {
    activeRoutesOnTerminalSessions,
    pausedRoutesNeedingRecovery,
    interruptedPinnedActivations,
    operatorPausedRoutes,
    activeRoutesMissingThread,
    nonTerminalWithActiveRoute,
    nonTerminalUnrouted: {
      total: unrouted.total ?? 0,
      awaitingReview: unrouted.awaitingReview ?? 0,
      inProgress: unrouted.inProgress ?? 0,
      ...(unrouted.oldestCreatedAt ? { oldestCreatedAt: unrouted.oldestCreatedAt } : {}),
      sample,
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

  // K17-017: rematerialize replacement invocations after route replacement so
  // a superseded epoch never leaves a pending submission unclaimable.
  const reconcileRematerializationPage = (afterId?: string): void => {
    if (startupRecoveryStopped) return;
    const pageStartedAt = performance.now();
    const page = reconcileReplacementInvocationsPage(db, afterId);
    recordRecoverySlice(startupRecovery, pageStartedAt, page.examined, page.rematerialized);
    if (page.nextAfterId) setImmediate(() => reconcileRematerializationPage(page.nextAfterId));
  };
  reconcileRematerializationPage();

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

  // F-024: Reconcile expired participant execution leases into `uncertain` on
  // startup so stale executions cannot silently overlap after a crash/restart.
  try {
    const startedAt = performance.now();
    const expiredClaims = createParticipantStore(db).reconcileExpiredClaims();
    startupRecovery.reconciledExpiredParticipantClaims = expiredClaims;
    recordRecoverySlice(startupRecovery, startedAt, expiredClaims, expiredClaims);
  } catch {
    // Safe on pre-v145 isolated test databases.
  }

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
