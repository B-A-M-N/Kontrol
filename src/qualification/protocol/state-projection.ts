/**
 * Durable state projection for registered WebUI protocol qualification fixtures
 * (Q-002, Q-003, Q-004, Q-007, Q-009, Q-011, R-002).
 */
import type { DatabaseHandle } from "../../db/client.js";
import { findLatestDeliverySettlementCommitForSession } from "../../review-browser/settlement-provenance.js";
import type { WorkSessionManager } from "../../work-sessions.js";
import type { WebUiConversationMode } from "../../webui-projects/types.js";
import { createQualificationRunStore } from "./run-store.js";
import {
  verifyCallerExpectationsMatchAdmission,
  verifyProtocolSettlementEvidence,
  type CallerQualificationExpectations,
} from "./settlement-evidence.js";
import {
  inferProtocolFromMessageKind,
  type QualificationExecutionStatus,
  type WebUiQualificationRun,
  type WebUiQualificationState,
} from "./types.js";

export function projectQualificationRun(deps: {
  db: DatabaseHandle;
  workSessions: WorkSessionManager;
  liveBuildId: string;
  liveToolSurfaceVersion: string;
}, qualificationId: string, expected?: CallerQualificationExpectations): WebUiQualificationRun | undefined {
  const runStore = createQualificationRunStore(deps.db);
  // Q-002: Reject any work session that is NOT an explicitly registered qualification fixture!
  const record = runStore.get(qualificationId);
  if (!record) return undefined;

  // Q-007: Caller-supplied expectations MUST match the immutable admission record!
  const callerCheck = verifyCallerExpectationsMatchAdmission(record, expected);

  // Q-004 & Q-009: Once finalized as `passed`, preserve immutable passed outcome
  // while still projecting live `fixtureLifecycle` + `cleanupErrors` (and still
  // enforcing Q-007 expectation mismatch if a caller tries to re-scope it!).
  if (record.executionStatus === "passed" && record.finalResult) {
    if (!callerCheck.ok) {
      return {
        ...record.finalResult,
        admissionPhase: record.admissionPhase,
        state: "failed",
        executionStatus: "failed",
        fixtureLifecycle: record.fixtureLifecycle,
        ...(record.cleanupErrors.length > 0 ? { cleanupErrors: record.cleanupErrors } : {}),
        blockedReason: callerCheck.code,
        detail: callerCheck.detail,
      };
    }
    return {
      ...record.finalResult,
      admissionPhase: record.admissionPhase,
      executionStatus: "passed",
      fixtureLifecycle: record.fixtureLifecycle,
      ...(record.cleanupErrors.length > 0 ? { cleanupErrors: record.cleanupErrors } : {}),
      state: "passed",
    };
  }

  const ws = deps.workSessions.get(record.workSessionId);
  if (!ws) return undefined;

  const route = deps.db.sqlite.prepare(`
    select id, status, mode, route_epoch as routeEpoch, settlement_mode as settlementMode,
           webui_provider as webuiProvider, webui_project_binding_id as bindingId,
           webui_project_binding_revision as bindingRevision
      from review_routes
     where work_session_id = ?
     order by created_at desc
     limit 1
  `).get(record.workSessionId) as {
    id: string;
    status: string;
    mode: string;
    routeEpoch: number;
    settlementMode: string | null;
    webuiProvider: string | null;
    bindingId: string | null;
    bindingRevision: number | null;
  } | undefined;

  const thread = route
    ? (deps.db.sqlite.prepare("select id from review_threads where route_id = ? order by created_at desc limit 1").get(route.id) as { id: string } | undefined)
    : undefined;
  const msg = thread
    ? (deps.db.sqlite.prepare("select id, kind, status from review_thread_messages where thread_id = ? order by created_at desc limit 1").get(thread.id) as { id: string; kind: string; status: string } | undefined)
    : undefined;
  const turn = msg
    ? (deps.db.sqlite.prepare(`
        select id, state, error_code as errorCode, delivery_phase as deliveryPhase, draft_present as draftPresent
          from review_browser_turns
         where review_message_id = ?
         order by attempt_number desc
         limit 1
      `).get(msg.id) as {
        id: string;
        state: string;
        errorCode: string | null;
        deliveryPhase: string | null;
        draftPresent: number | null;
      } | undefined)
    : undefined;

  // Q-007: Persisted admission record is authoritative — never prefer caller input over record!
  const protocol = record.protocol ?? expected?.protocol ?? inferProtocolFromMessageKind(msg?.kind);
  const provider = (record.provider ?? route?.webuiProvider ?? "chatgpt").trim().toLowerCase();
  const settlementMode = record.settlementMode === "reviewer_only" || route?.settlementMode === "reviewer_only"
    ? "reviewer_only" as const
    : "delivery_scoped_client" as const;
  const conversationMode = record.conversationMode ?? (route?.mode as WebUiConversationMode | undefined) ?? "isolated_review";
  const commit = findLatestDeliverySettlementCommitForSession(deps.db, record.workSessionId, protocol);
  const msgSettled = msg?.status === "settled"
    || (protocol === "kontrol.review-browser-prompt.v1" && msg?.status === "feedback_committed");

  let state: WebUiQualificationState = "queued";
  let executionStatus: QualificationExecutionStatus = record.executionStatus;
  let blockedReason: string | undefined;
  let detail = `Qualification ${qualificationId} is queued (phase=${record.admissionPhase}).`;

  if (!callerCheck.ok) {
    state = "failed";
    executionStatus = "failed";
    blockedReason = callerCheck.code;
    detail = callerCheck.detail;
  } else if (record.executionStatus === "cancelled" || (ws.status === "cancelled" && !commit && !msgSettled)) {
    state = "cancelled";
    executionStatus = "cancelled";
    detail = `Qualification ${qualificationId} was cancelled.`;
  } else if (msgSettled || commit) {
    const check = verifyProtocolSettlementEvidence({
      record,
      protocol,
      commit,
      liveBuildId: deps.liveBuildId,
      liveToolSurfaceVersion: deps.liveToolSurfaceVersion,
      callerExpectations: expected,
    });
    if (!check.ok) {
      state = "failed";
      executionStatus = "failed";
      blockedReason = check.code;
      detail = check.detail;
    } else {
      state = "passed";
      executionStatus = "passed";
      detail = `Protocol ${protocol} durably settled on thread ${thread?.id ?? "unknown"} by principal=${commit!.principalId} delivery=${commit!.deliveryId}.`;
    }
  } else if (turn?.state === "uncertain") {
    state = "uncertain";
    blockedReason = turn.errorCode ?? "dispatch_uncertain";
    detail = `Browser delivery ${turn.id} is uncertain (${blockedReason}); inspect conversation before retrying.`;
  } else if (turn?.state === "blocked_auth") {
    state = "blocked";
    blockedReason = `blocked_auth:${turn.errorCode ?? "auth"}`;
    detail = `Browser delivery ${turn.id} is blocked on provider authentication (${turn.errorCode ?? "auth"}).`;
  } else if (turn?.state === "blocked_browser") {
    state = "blocked";
    blockedReason = `blocked_browser:${turn.errorCode ?? "browser"}`;
    detail = turn.draftPresent
      ? `Browser delivery ${turn.id} prepared a draft and is blocked (${turn.errorCode ?? "browser"}); recover or inspect before retrying.`
      : `Browser delivery ${turn.id} is blocked (${turn.errorCode ?? "browser"}).`;
  } else if (turn?.state === "failed" || msg?.status === "failed" || ws.status === "failed" || ws.status === "failed_protocol") {
    state = "failed";
    executionStatus = "failed";
    blockedReason = turn?.errorCode ?? "qualification_failed";
    detail = `Protocol ${protocol} failed (${blockedReason}).`;
  } else if (turn && ["prompt_accepted", "model_generating", "generation_finished", "awaiting_feedback"].includes(turn.state)) {
    state = "awaiting_settlement";
    detail = `Browser prompt accepted (${turn.id}, state=${turn.state}); awaiting authenticated MCP settlement.`;
  } else if (turn && ["leased", "browser_ready", "dispatching"].includes(turn.state)) {
    state = "delivery_pending";
    detail = `Browser delivery ${turn.id} in progress (state=${turn.state}, phase=${turn.deliveryPhase ?? "none"}).`;
  }

  return {
    qualificationId: record.qualificationId,
    buildId: record.admissionBuildId,
    admissionBuildId: record.admissionBuildId,
    admissionToolSurfaceVersion: record.admissionToolSurfaceVersion,
    admissionSubjectFingerprint: record.admissionSubjectFingerprint,
    admissionPhase: record.admissionPhase,
    protocol,
    provider,
    workSessionId: record.workSessionId,
    routeId: route?.id ?? "",
    routeEpoch: route?.routeEpoch ?? 1,
    reviewThreadId: thread?.id ?? "",
    messageId: msg?.id ?? "",
    ...(commit?.deliveryId || turn?.id ? { deliveryId: commit?.deliveryId ?? turn?.id } : {}),
    state,
    executionStatus,
    fixtureLifecycle: record.fixtureLifecycle,
    ...(record.cleanupErrors.length > 0 ? { cleanupErrors: record.cleanupErrors } : {}),
    ...(blockedReason ? { blockedReason } : {}),
    ...(commit?.outcomeId ? { settlementCommitId: commit.outcomeId } : {}),
    settlementMode,
    conversationMode,
    ...(commit?.principalId ? { authenticatedSettlementPrincipalId: commit.principalId } : {}),
    ...(commit?.connectorIdentity ? { authenticatedConnectorIdentity: commit.connectorIdentity } : {}),
    ...(route?.bindingId ? { webuiProjectBindingId: route.bindingId } : {}),
    ...(route?.bindingRevision !== null && route?.bindingRevision !== undefined
      ? { webuiProjectBindingRevision: route.bindingRevision }
      : {}),
    detail,
  };
}
