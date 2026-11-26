/**
 * QualificationProgress & Durable Attempt Projection — lightweight, read-only
 * observability helpers for `kontrol webui qualify` and `kontrol qualify ...`.
 *
 * Projects durable Kontrol SQLite/MCP state into structured progress phases
 * without introducing a second workflow engine or leaking secrets.
 */
import { openDatabase } from "../db/client.js";
import { classifyBrowserTurnBlocker } from "./qualification/lifecycle.js";

export type QualificationPhase =
  | "core_readiness"
  | "return_path_identity"
  | "catalog_compatibility"
  | "browser_process"
  | "browser_auth"
  | "workspace"
  | "work_session"
  | "route"
  | "worker_execution"
  | "submission"
  | "browser_delivery"
  | "settlement"
  | "worker_continuation"
  | "terminal_verification"
  | "blocked"
  | "completed"
  | "failed";

export interface QualificationCorrelationIds {
  workspaceId?: string;
  workSessionId?: string;
  routeId?: string;
  deliveryId?: string;
  submissionId?: string;
  settlementCommitId?: string;
  approvalId?: string;
  agentName?: string;
  provider?: string;
  settlementMode?: string;
  principalId?: string;
  connectorIdentity?: string;
}

export interface QualificationProgressEvent {
  ts: string;
  phase: QualificationPhase;
  status: "started" | "waiting" | "ok" | "blocked" | "failed";
  message: string;
  ids?: QualificationCorrelationIds;
}

function formatIds(ids?: QualificationCorrelationIds): string {
  if (!ids) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(ids)) {
    if (typeof v === "string" && v.trim()) {
      parts.push(`${k}=${v.trim()}`);
    }
  }
  return parts.length > 0 ? ` [${parts.join(" ")}]` : "";
}

export class QualificationProgressReporter {
  private lastKey = "";
  private lastEmitAt = 0;

  constructor(private readonly options: { json?: boolean; silent?: boolean; heartbeatMs?: number } = {}) {}

  emit(
    phase: QualificationPhase,
    status: QualificationProgressEvent["status"],
    message: string,
    ids?: QualificationCorrelationIds,
  ): void {
    if (this.options.silent) return;
    const now = Date.now();
    const key = `${phase}|${status}|${message}|${formatIds(ids)}`;
    const heartbeatMs = this.options.heartbeatMs ?? 15_000;
    if (status === "waiting" && key === this.lastKey && now - this.lastEmitAt < heartbeatMs) {
      return;
    }
    this.lastKey = key;
    this.lastEmitAt = now;
    const event: QualificationProgressEvent = {
      ts: new Date(now).toISOString(),
      phase,
      status,
      message,
      ...(ids && Object.keys(ids).length > 0 ? { ids } : {}),
    };
    if (this.options.json) {
      process.stderr.write(`${JSON.stringify(event)}\n`);
    } else {
      const tag = status.toUpperCase().padEnd(7);
      process.stderr.write(`[qualify] ${event.ts} ${tag} ${phase}: ${message}${formatIds(ids)}\n`);
    }
  }
}

export interface QualificationAttemptInspection {
  found: boolean;
  queryId: string;
  derivedPhase: QualificationPhase;
  workSession?: {
    id: string;
    workspaceSessionId: string;
    status: string;
    agentName?: string;
    completionPolicy?: string;
    createdAt: string;
    updatedAt?: string;
  };
  route?: {
    id: string;
    status: string;
    mode: string;
    deliveryTransport: string;
    settlementMode: string;
    webuiProvider?: string;
    browserProfileId?: string;
    expectedReturnPathPrincipalId?: string;
    expectedConnectorIdentity?: string;
    routeEpoch: number;
    completedReviewRounds: number;
    maxReviewRounds: number;
  };
  submissions: Array<{
    id: string;
    submissionNumber: number;
    reviewEpoch: number;
    status: string;
    submittedAt?: string;
  }>;
  browserTurns: Array<{
    id: string;
    reviewThreadId?: string;
    state: string;
    errorCode?: string;
    deliveryPhase?: string;
    draftPresent?: boolean;
    observedDraftKind?: string;
    observedDraftSha256?: string;
    observedDraftAttemptId?: string;
    observedDraftOwnerState?: string;
    targetDisposition?: string;
    routeEpoch: number;
    createdAt: string;
    lastProgressAt?: string;
  }>;
  settlementCommits: Array<{
    deliveryId: string;
    protocol: string;
    authorityKind: string;
    principalId: string;
    connectorIdentity?: string;
    settlementMode: string;
    outcomeId?: string;
    committedAt: string;
  }>;
  pendingApprovals: Array<{
    id: string;
    kind: string;
    title?: string;
    status: string;
    createdAt: string;
  }>;
  hasUncertainBrowserTurn: boolean;
  recommendedAction: string;
}

/**
 * Inspect durable Kontrol SQLite state for a qualification work session ID or
 * review route ID. Strictly read-only and redacted (never returns capability
 * values, prompts, or secrets).
 */
export function inspectQualificationAttempt(stateDir: string, queryId: string): QualificationAttemptInspection {
  const db = openDatabase(stateDir);
  try {
    let workSessionId = queryId.trim();
    const directRoute = db.sqlite.prepare(`
      select id, work_session_id as workSessionId, status, mode, delivery_transport as deliveryTransport,
             settlement_mode as settlementMode, webui_provider as webuiProvider,
             browser_profile_id as browserProfileId,
             expected_return_path_principal_id as expectedReturnPathPrincipalId,
             expected_connector_identity as expectedConnectorIdentity,
             route_epoch as routeEpoch, completed_review_rounds as completedReviewRounds,
             max_review_rounds as maxReviewRounds
        from review_routes
       where id = ?
       limit 1
    `).get(workSessionId) as Record<string, unknown> | undefined;
    if (directRoute?.workSessionId && typeof directRoute.workSessionId === "string") {
      workSessionId = directRoute.workSessionId;
    }

    const wsRow = db.sqlite.prepare(`
      select id, workspace_session_id as workspaceSessionId, status,
             completion_policy as completionPolicy, created_at as createdAt, updated_at as updatedAt
        from work_sessions
       where id = ?
       limit 1
    `).get(workSessionId) as Record<string, unknown> | undefined;

    if (!wsRow) {
      return {
        found: false,
        queryId,
        derivedPhase: "failed",
        submissions: [],
        browserTurns: [],
        settlementCommits: [],
        pendingApprovals: [],
        hasUncertainBrowserTurn: false,
        recommendedAction: `No work session or review route found for "${queryId}".`,
      };
    }

    const runRow = db.sqlite.prepare(
      "select agent_name as agentName from acp_runs where work_session_id = ? order by created_at desc limit 1",
    ).get(workSessionId) as { agentName?: string } | undefined;

    const routeRow = directRoute ?? (db.sqlite.prepare(`
      select id, work_session_id as workSessionId, status, mode, delivery_transport as deliveryTransport,
             settlement_mode as settlementMode, webui_provider as webuiProvider,
             browser_profile_id as browserProfileId,
             expected_return_path_principal_id as expectedReturnPathPrincipalId,
             expected_connector_identity as expectedConnectorIdentity,
             route_epoch as routeEpoch, completed_review_rounds as completedReviewRounds,
             max_review_rounds as maxReviewRounds
        from review_routes
       where work_session_id = ?
       order by created_at desc
       limit 1
    `).get(workSessionId) as Record<string, unknown> | undefined);

    const submissions = (db.sqlite.prepare(`
      select id, submission_number as submissionNumber, review_epoch as reviewEpoch,
             status, created_at as submittedAt
        from work_session_submissions
       where work_session_id = ?
       order by submission_number asc
    `).all(workSessionId) as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      submissionNumber: Number(row.submissionNumber ?? 0),
      reviewEpoch: Number(row.reviewEpoch ?? 0),
      status: String(row.status ?? ""),
      ...(typeof row.submittedAt === "string" ? { submittedAt: row.submittedAt } : {}),
    }));

    const browserTurns = routeRow?.id
      ? (db.sqlite.prepare(`
          select t.id, t.review_thread_id as reviewThreadId, t.state, t.error_code as errorCode,
                 t.delivery_phase as deliveryPhase, t.draft_present as draftPresent,
                 t.observed_draft_kind as observedDraftKind, t.observed_draft_sha256 as observedDraftSha256,
                 t.observed_draft_attempt_id as observedDraftAttemptId,
                 t.observed_draft_owner_state as observedDraftOwnerState,
                 t.target_disposition as targetDisposition,
                 t.route_epoch as routeEpoch,
                 t.created_at as createdAt, t.last_progress_at as lastProgressAt
            from review_browser_turns t
            join review_threads rt on rt.id = t.review_thread_id
           where rt.route_id = ?
           order by t.created_at asc
        `).all(String(routeRow.id)) as Array<Record<string, unknown>>).map((row) => ({
          id: String(row.id),
          ...(typeof row.reviewThreadId === "string" && row.reviewThreadId ? { reviewThreadId: row.reviewThreadId } : {}),
          state: String(row.state ?? ""),
          ...(typeof row.errorCode === "string" && row.errorCode ? { errorCode: row.errorCode } : {}),
          ...(typeof row.deliveryPhase === "string" && row.deliveryPhase ? { deliveryPhase: row.deliveryPhase } : {}),
          ...(row.draftPresent !== undefined && row.draftPresent !== null ? { draftPresent: Boolean(row.draftPresent) } : {}),
          ...(typeof row.observedDraftKind === "string" && row.observedDraftKind ? { observedDraftKind: row.observedDraftKind } : {}),
          ...(typeof row.observedDraftSha256 === "string" && row.observedDraftSha256 ? { observedDraftSha256: row.observedDraftSha256 } : {}),
          ...(typeof row.observedDraftAttemptId === "string" && row.observedDraftAttemptId ? { observedDraftAttemptId: row.observedDraftAttemptId } : {}),
          ...(typeof row.observedDraftOwnerState === "string" && row.observedDraftOwnerState ? { observedDraftOwnerState: row.observedDraftOwnerState } : {}),
          ...(typeof row.targetDisposition === "string" && row.targetDisposition ? { targetDisposition: row.targetDisposition } : {}),
          routeEpoch: Number(row.routeEpoch ?? 1),
          createdAt: String(row.createdAt ?? ""),
          ...(typeof row.lastProgressAt === "string" && row.lastProgressAt ? { lastProgressAt: row.lastProgressAt } : {}),
        }))
      : [];

    const settlementCommits = (db.sqlite.prepare(`
      select delivery_id as deliveryId, protocol, authority_kind as authorityKind,
             principal_id as principalId, connector_identity as connectorIdentity,
             settlement_mode as settlementMode, outcome_id as outcomeId,
             committed_at as committedAt
        from delivery_settlement_commits
       where work_session_id = ?
       order by committed_at asc
    `).all(workSessionId) as Array<Record<string, unknown>>).map((row) => ({
      deliveryId: String(row.deliveryId),
      protocol: String(row.protocol),
      authorityKind: String(row.authorityKind),
      principalId: String(row.principalId),
      ...(typeof row.connectorIdentity === "string" && row.connectorIdentity ? { connectorIdentity: row.connectorIdentity } : {}),
      settlementMode: String(row.settlementMode),
      ...(typeof row.outcomeId === "string" && row.outcomeId ? { outcomeId: row.outcomeId } : {}),
      committedAt: String(row.committedAt),
    }));

    let pendingApprovals: QualificationAttemptInspection["pendingApprovals"] = [];
    try {
      pendingApprovals = (db.sqlite.prepare(`
        select id, kind, title, status, created_at as createdAt
          from policy_approvals
         where work_session_id = ? and status = 'pending'
         order by created_at asc
      `).all(workSessionId) as Array<Record<string, unknown>>).map((row) => ({
        id: String(row.id),
        kind: String(row.kind ?? ""),
        ...(typeof row.title === "string" ? { title: row.title } : {}),
        status: String(row.status ?? "pending"),
        createdAt: String(row.createdAt ?? ""),
      }));
    } catch {
      // policy_approvals may not exist in minimal test fixtures
    }

    const wsStatus = String(wsRow.status ?? "");
    const latestTurn = browserTurns[browserTurns.length - 1];
    const hasUncertainBrowserTurn = browserTurns.some((t) => t.state === "uncertain");

    let derivedPhase: QualificationPhase = "work_session";
    let recommendedAction = "Continue observing with `kontrol qualify resume <workSessionId>` or cancel with `kontrol qualify cancel <workSessionId>`.";

    if (wsStatus === "approved" || wsStatus === "completed") {
      derivedPhase = "completed";
      recommendedAction = "Work session reached a completed/approved state.";
    } else if (["failed", "failed_protocol", "cancelled", "rejected"].includes(wsStatus)) {
      derivedPhase = "failed";
      recommendedAction = `Work session terminated (${wsStatus}); start a fresh qualification after fixing the root cause.`;
    } else if (hasUncertainBrowserTurn) {
      derivedPhase = "blocked";
      recommendedAction = "Uncertain browser delivery exists. Inspect the bound WebUI conversation before retrying; never auto-duplicate an uncertain turn.";
    } else if (latestTurn && (latestTurn.state === "blocked_auth" || latestTurn.state === "blocked_browser" || latestTurn.state === "failed")) {
      const blocker = classifyBrowserTurnBlocker(latestTurn);
      derivedPhase = latestTurn.state === "failed" ? "failed" : "blocked";
      recommendedAction = blocker?.recoveryAction
        ?? `Browser turn ${latestTurn.id} is blocked (${latestTurn.errorCode ?? latestTurn.state}).`;
    } else if (pendingApprovals.length > 0) {
      derivedPhase = "blocked";
      recommendedAction = `${pendingApprovals.length} pending policy approval(s) require resolution in the Approval Center before the worker can proceed.`;
    } else if (wsStatus === "awaiting_review") {
      derivedPhase = latestTurn && ["prompt_accepted", "model_generating", "generation_finished", "awaiting_feedback"].includes(latestTurn.state)
        ? "settlement"
        : "browser_delivery";
      recommendedAction = derivedPhase === "settlement"
        ? `Browser prompt was delivered (${latestTurn?.id}); awaiting authenticated MCP settlement commit.`
        : "Submission captured; awaiting browser delivery dispatch.";
    } else if (wsStatus === "changes_requested") {
      derivedPhase = "worker_continuation";
      recommendedAction = "Review feedback committed; awaiting worker continuation and resubmission.";
    } else {
      derivedPhase = "worker_execution";
    }

    return {
      found: true,
      queryId,
      derivedPhase,
      workSession: {
        id: String(wsRow.id),
        workspaceSessionId: String(wsRow.workspaceSessionId),
        status: wsStatus,
        ...(runRow?.agentName ? { agentName: runRow.agentName } : {}),
        ...(typeof wsRow.completionPolicy === "string" ? { completionPolicy: wsRow.completionPolicy } : {}),
        createdAt: String(wsRow.createdAt),
        ...(typeof wsRow.updatedAt === "string" ? { updatedAt: wsRow.updatedAt } : {}),
      },
      ...(routeRow ? {
        route: {
          id: String(routeRow.id),
          status: String(routeRow.status),
          mode: String(routeRow.mode),
          deliveryTransport: String(routeRow.deliveryTransport),
          settlementMode: String(routeRow.settlementMode),
          ...(typeof routeRow.webuiProvider === "string" ? { webuiProvider: routeRow.webuiProvider } : {}),
          ...(typeof routeRow.browserProfileId === "string" ? { browserProfileId: routeRow.browserProfileId } : {}),
          ...(typeof routeRow.expectedReturnPathPrincipalId === "string" ? { expectedReturnPathPrincipalId: routeRow.expectedReturnPathPrincipalId } : {}),
          ...(typeof routeRow.expectedConnectorIdentity === "string" ? { expectedConnectorIdentity: routeRow.expectedConnectorIdentity } : {}),
          routeEpoch: Number(routeRow.routeEpoch ?? 1),
          completedReviewRounds: Number(routeRow.completedReviewRounds ?? 0),
          maxReviewRounds: Number(routeRow.maxReviewRounds ?? 2),
        },
      } : {}),
      submissions,
      browserTurns,
      settlementCommits,
      pendingApprovals,
      hasUncertainBrowserTurn,
      recommendedAction,
    };
  } finally {
    db.close();
  }
}
