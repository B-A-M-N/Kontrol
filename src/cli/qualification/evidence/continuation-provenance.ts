/**
 * Exact causal-chain and continuation-consumption provenance verifier for
 * persistent review loops (K-006, K-007, K-008, Q-006).
 *
 * Q-006: proves exact continuation linkage (`continuations.review_id === fb1.id`),
 * distinct snapshots across rounds, producer provenance on submission #2 when
 * recorded, and exact settlement-commit binding to both turns on the same
 * persistent conversation thread.
 */
import { openDatabase } from "../../../db/client.js";
import { CANONICAL_TERMINAL_EVENT_TYPE_SET } from "../../../work-session-lifecycle.js";

export type PersistentQualificationMode = "persistent_project_thread" | "persistent_session_thread";

export interface PersistentReviewLoopCausalChain {
  conversationMode: PersistentQualificationMode;
  routeId: string;
  routeEpoch: number;
  reviewThreadId: string;
  conversationKey: string;
  conversationFingerprint: string;
  firstSubmissionId: string;
  secondSubmissionId: string;
  firstHandoffId: string;
  secondHandoffId: string;
  firstAttemptId: string;
  secondAttemptId: string;
  firstSettlementCommitId: string;
  secondSettlementCommitId: string;
  firstFeedbackId: string;
  secondFeedbackId: string;
  firstFeedbackVerdict: string;
  secondFeedbackVerdict: string;
  continuationId: string;
  secondDispatchAttemptNumber: number;
  terminalEventType: string;
  completedRounds: number;
  workerExecutionIdentities: Array<{ agentId?: string; agentName?: string }>;
  workspaceProjectId: string;
  webuiProjectBindingId?: string;
  bindingRevision?: number;
  webuiProvider: string;
  browserProfileId?: string;
  settlementMode?: string;
  principalId?: string;
  connectorIdentity?: string;
}

export function verifyPersistentReviewLoopCausalChain(
  stateDir: string,
  workSessionId: string,
  workspaceId: string,
  expectedMode?: PersistentQualificationMode,
): PersistentReviewLoopCausalChain {
  const db = openDatabase(stateDir);
  try {
    const wsFinal = db.sqlite.prepare("select status from work_sessions where id = ?").get(workSessionId) as { status?: string } | undefined;
    if (wsFinal?.status !== "approved") {
      throw new Error(`Expected approved work session ${workSessionId}, found status=${wsFinal?.status ?? "missing"}`);
    }

    const routeRow = db.sqlite.prepare(`
      select id, mode, route_epoch as routeEpoch, completed_review_rounds as completedRounds,
             webui_provider as webuiProvider, browser_profile_id as browserProfileId,
             settlement_mode as settlementMode,
             webui_project_binding_id as bindingId, webui_project_binding_revision as bindingRevision
        from review_routes where work_session_id = ? order by created_at desc limit 1
    `).get(workSessionId) as Record<string, unknown> | undefined;
    const mode = String(routeRow?.mode ?? "");
    if (mode !== "persistent_project_thread" && mode !== "persistent_session_thread") {
      throw new Error(`Expected persistent_project_thread or persistent_session_thread route for ${workSessionId}, got ${JSON.stringify(routeRow)}`);
    }
    if (expectedMode && mode !== expectedMode) {
      throw new Error(`Expected conversationMode=${expectedMode} for ${workSessionId}, got ${mode}`);
    }
    if (mode === "persistent_project_thread" && !routeRow?.bindingId) {
      throw new Error(`persistent_project_thread route ${String(routeRow?.id)} is missing webui_project_binding_id`);
    }

    const threadRow = db.sqlite.prepare(`
      select id, conversation_key as conversationKey, conversation_fingerprint as conversationFingerprint
        from review_threads where route_id = ? and route_epoch = ? limit 1
    `).get(routeRow!.id, routeRow!.routeEpoch) as Record<string, unknown> | undefined;
    if (!threadRow?.id || !threadRow.conversationKey || !threadRow.conversationFingerprint) {
      throw new Error(`Missing durable persistent review_threads row for route ${String(routeRow!.id)}`);
    }

    const submissions = db.sqlite.prepare(`
      select id, submission_number as submissionNumber, review_epoch as reviewEpoch,
             snapshot_ref as snapshotRef,
             producer_run_id as producerRunId,
             producer_attempt_number as producerAttemptNumber
        from work_session_submissions
       where work_session_id = ?
       order by submission_number asc
    `).all(workSessionId) as Array<{
      id: string;
      submissionNumber: number;
      reviewEpoch: number;
      snapshotRef?: string | null;
      producerRunId?: string | null;
      producerAttemptNumber?: number | null;
    }>;
    const sub1 = submissions.find((s) => s.submissionNumber === 1);
    const sub2 = submissions.find((s) => s.submissionNumber === 2);
    if (!sub1 || !sub2 || sub1.id === sub2.id) {
      throw new Error(`Causal chain broken: expected submissions #1 and #2, got ${JSON.stringify(submissions)}`);
    }
    if (sub2.reviewEpoch <= sub1.reviewEpoch) {
      throw new Error(`Causal chain broken: submission #2 reviewEpoch (${sub2.reviewEpoch}) did not advance past submission #1 (${sub1.reviewEpoch})`);
    }
    if (sub1.snapshotRef && sub2.snapshotRef && sub1.snapshotRef === sub2.snapshotRef) {
      throw new Error(`Causal chain broken: submission #2 snapshotRef (${sub2.snapshotRef}) did not advance past submission #1`);
    }

    const handoffs = db.sqlite.prepare(`
      select id, submission_id as submissionId, review_epoch as reviewEpoch
        from review_handoffs
       where work_session_id = ?
       order by created_at asc
    `).all(workSessionId) as Array<{ id: string; submissionId: string; reviewEpoch: number }>;
    const handoff1 = handoffs.find((h) => h.submissionId === sub1.id);
    const handoff2 = handoffs.find((h) => h.submissionId === sub2.id);
    if (!handoff1 || !handoff2 || handoff1.id === handoff2.id) {
      throw new Error(`Causal chain broken: expected distinct review handoffs bound to submissions #1 and #2, got ${JSON.stringify(handoffs)}`);
    }

    const turns = db.sqlite.prepare(`
      select id, state, review_thread_id as reviewThreadId, attempt_conversation_key as attemptConversationKey
        from review_browser_turns
       where review_thread_id = ?
         and state in ('feedback_committed', 'settled')
       order by created_at asc
    `).all(String(threadRow.id)) as Array<{
      id: string;
      state: string;
      reviewThreadId: string;
      attemptConversationKey?: string | null;
    }>;
    if (turns.length < 2 || turns[0]!.id === turns[1]!.id) {
      throw new Error(`Causal chain broken: expected >=2 settled browser turns on review_thread ${String(threadRow.id)}, got ${JSON.stringify(turns)}`);
    }
    const turn1 = turns[0]!;
    const turn2 = turns[1]!;
    if (
      turn1.attemptConversationKey
      && turn2.attemptConversationKey
      && turn1.attemptConversationKey !== turn2.attemptConversationKey
    ) {
      throw new Error(
        `Persistent conversation identity drifted between Round 1 (${turn1.attemptConversationKey}) and Round 2 (${turn2.attemptConversationKey}).`,
      );
    }

    const settlements = db.sqlite.prepare(`
      select delivery_id as deliveryId, outcome_id as outcomeId, principal_id as principalId,
             connector_identity as connectorIdentity, settlement_mode as settlementMode
        from delivery_settlement_commits
       where work_session_id = ?
         and protocol = 'kontrol.review-browser-prompt.v1'
       order by committed_at asc
    `).all(workSessionId) as Array<{
      deliveryId: string;
      outcomeId?: string | null;
      principalId?: string | null;
      connectorIdentity?: string | null;
      settlementMode?: string | null;
    }>;
    const settle1 = settlements.find((s) => s.deliveryId === turn1.id);
    const settle2 = settlements.find((s) => s.deliveryId === turn2.id);
    if (!settle1 || !settle2) {
      throw new Error(`Causal chain broken: expected settlement commits bound to turns ${turn1.id} and ${turn2.id}, got ${JSON.stringify(settlements)}`);
    }

    const feedbackRows = db.sqlite.prepare(`
      select id, submission_id as submissionId, verdict
        from work_session_feedback
       where work_session_id = ?
       order by created_at asc
    `).all(workSessionId) as Array<{ id: string; submissionId: string; verdict: string }>;
    const fb1 = feedbackRows.find((f) => f.submissionId === sub1.id);
    const fb2 = feedbackRows.find((f) => f.submissionId === sub2.id);
    if (!fb1 || fb1.verdict !== "changes_requested" || !fb2 || fb2.verdict !== "approve") {
      throw new Error(`Causal chain broken: expected feedback changes_requested -> approve for submissions #1 -> #2, got ${JSON.stringify(feedbackRows)}`);
    }

    // Q-006: verify exact continuation causality bound to feedback #1 (`review_id === fb1.id`).
    const continuations = db.sqlite.prepare(`
      select id, review_id as reviewId, verdict, status
        from continuations
       where session_id = ?
       order by created_at asc
    `).all(workSessionId) as Array<{ id: string; reviewId: string; verdict: string; status: string }>;
    const matchedContinuation = continuations.find(
      (c) => c.reviewId === fb1.id && c.verdict === "changes_requested",
    );
    if (!matchedContinuation) {
      throw new Error(
        `Causal chain broken (Q-006): expected continuation bound to feedback ${fb1.id} (changes_requested), found ${JSON.stringify(continuations)}`,
      );
    }

    const runs = db.sqlite.prepare(
      "select run_id as runId, agent_id as agentId, agent_name as agentName from acp_runs where work_session_id = ? order by created_at asc",
    ).all(workSessionId) as Array<{ runId: string; agentId?: string; agentName?: string }>;
    if (runs.length < 1) {
      throw new Error(`Causal chain broken: missing acp_runs row for ${workSessionId}`);
    }
    const primaryRun = runs[0]!;
    const attempts = db.sqlite.prepare(
      "select attempt_number as attemptNumber, status from acp_run_dispatch_attempts where run_id = ? order by attempt_number asc",
    ).all(primaryRun.runId) as Array<{ attemptNumber: number; status: string }>;
    const attempt2 = attempts.find((a) => a.attemptNumber >= 2);
    if (!attempt2) {
      throw new Error(`Causal chain broken: expected worker dispatch attempt >=2 after continuation, got ${JSON.stringify(attempts)}`);
    }
    if (sub2.producerRunId && sub2.producerRunId !== primaryRun.runId) {
      throw new Error(
        `Causal chain broken (Q-006): submission #2 producer_run_id (${sub2.producerRunId}) does not match run ${primaryRun.runId}`,
      );
    }
    if (
      typeof sub2.producerAttemptNumber === "number"
      && sub2.producerAttemptNumber !== attempt2.attemptNumber
    ) {
      throw new Error(
        `Causal chain broken (Q-006): submission #2 producer_attempt_number (${sub2.producerAttemptNumber}) does not match continuation dispatch attempt ${attempt2.attemptNumber}`,
      );
    }

    const events = db.sqlite.prepare(
      "select type from event_log where session_id = ? order by seq desc limit 25",
    ).all(workSessionId) as Array<{ type: string }>;
    const terminalEvent = events.find((e) => CANONICAL_TERMINAL_EVENT_TYPE_SET.has(e.type));
    if (!terminalEvent) {
      throw new Error(`Causal chain broken: no canonical terminal event recorded in event_log for ${workSessionId}`);
    }

    const wsProjectRow = db.sqlite.prepare("select project_id as projectId from workspace_sessions where id = ? limit 1")
      .get(workspaceId) as { projectId?: string } | undefined;

    return {
      conversationMode: mode as PersistentQualificationMode,
      routeId: String(routeRow!.id),
      routeEpoch: Number(routeRow!.routeEpoch ?? 1),
      reviewThreadId: String(threadRow.id),
      conversationKey: String(threadRow.conversationKey),
      conversationFingerprint: String(threadRow.conversationFingerprint),
      firstSubmissionId: sub1.id,
      secondSubmissionId: sub2.id,
      firstHandoffId: handoff1.id,
      secondHandoffId: handoff2.id,
      firstAttemptId: turn1.id,
      secondAttemptId: turn2.id,
      firstSettlementCommitId: settle1.outcomeId ?? settle1.deliveryId,
      secondSettlementCommitId: settle2.outcomeId ?? settle2.deliveryId,
      firstFeedbackId: fb1.id,
      secondFeedbackId: fb2.id,
      firstFeedbackVerdict: fb1.verdict,
      secondFeedbackVerdict: fb2.verdict,
      continuationId: matchedContinuation.id,
      secondDispatchAttemptNumber: attempt2.attemptNumber,
      terminalEventType: terminalEvent.type,
      completedRounds: Number(routeRow!.completedRounds ?? 2),
      workerExecutionIdentities: runs.map((r) => ({ agentId: r.agentId, agentName: r.agentName })),
      workspaceProjectId: String(wsProjectRow?.projectId ?? ""),
      ...(routeRow!.bindingId ? { webuiProjectBindingId: String(routeRow!.bindingId) } : {}),
      ...(routeRow!.bindingRevision !== null && routeRow!.bindingRevision !== undefined
        ? { bindingRevision: Number(routeRow!.bindingRevision) }
        : {}),
      webuiProvider: String(routeRow!.webuiProvider ?? "chatgpt"),
      ...(typeof routeRow!.browserProfileId === "string" ? { browserProfileId: routeRow!.browserProfileId } : {}),
      ...(typeof routeRow!.settlementMode === "string" ? { settlementMode: routeRow!.settlementMode } : {}),
      ...(typeof settle2.principalId === "string" ? { principalId: settle2.principalId } : {}),
      ...(typeof settle2.connectorIdentity === "string" ? { connectorIdentity: settle2.connectorIdentity } : {}),
    };
  } finally {
    db.close();
  }
}
