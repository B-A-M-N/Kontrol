/**
 * R23-007: Strict causal-chain verification for controlled-worker acceptance
 * receipts (`scripts/qualify-controlled-worker-loop.mjs`).
 *
 * Verifies exact causal linkage across `acp_runs`, `acp_run_dispatch_attempts`,
 * `work_session_submissions`, `work_session_feedback`, `continuations`, and
 * `work_sessions` without fallback substitution of a worker run ID for a
 * missing dispatch-attempt ID.
 */
import type { SqliteQueryLike } from "./external-execution-observations.js";

export interface ControlledWorkerCausalResult {
  ok: true;
  workerRunId: string;
  workerDispatchAttemptId: string;
  workerDispatchAttemptStatus: string;
  firstSubmissionId: string;
  firstReviewId: string;
  continuationId: string;
  secondSubmissionId: string;
  secondReviewId: string;
  terminalWorkSessionState: string;
}

export interface ControlledWorkerCausalFailure {
  ok: false;
  code: string;
  reason: string;
}

const ACCEPTED_DISPATCH_ATTEMPT_STATUSES = new Set([
  "accepted",
  "running",
  "completed",
  "succeeded",
]);

export function verifyControlledWorkerCausalChain(
  sqlite: SqliteQueryLike,
  workSessionId: string,
): ControlledWorkerCausalResult | ControlledWorkerCausalFailure {
  const runRows = (sqlite.prepare(`
    select run_id as id,
           agent_id as agentId,
           agent_name as agentName,
           status
      from acp_runs
     where work_session_id = ?
     order by created_at asc
  `).all?.(workSessionId) ?? []) as Array<{
    id: string;
    agentId?: string | null;
    agentName?: string | null;
    status: string;
  }>;

  if (runRows.length < 1) {
    return {
      ok: false,
      code: "worker_run_missing",
      reason: `No acp_runs row found for work session "${workSessionId}".`,
    };
  }
  const run = runRows[0]!;

  // R23-007: Require an actual accepted dispatch-attempt row belonging to the
  // reported worker run. NEVER substitute workerRunId when the attempt is missing.
  const attemptRows = (sqlite.prepare(`
    select dispatch_idempotency_key as id,
           run_id as runId,
           attempt_number as attemptNumber,
           status,
           agent_id as agentId
      from acp_run_dispatch_attempts
     where run_id = ?
     order by attempt_number asc, created_at asc
  `).all?.(run.id) ?? []) as Array<{
    id: string;
    runId: string;
    attemptNumber: number;
    status: string;
    agentId?: string | null;
  }>;

  if (attemptRows.length < 1) {
    return {
      ok: false,
      code: "worker_dispatch_attempt_missing",
      reason: `No acp_run_dispatch_attempts row found for worker run "${run.id}".`,
    };
  }
  const acceptedAttempt = attemptRows.find(
    (a) => a.runId === run.id && ACCEPTED_DISPATCH_ATTEMPT_STATUSES.has(a.status),
  );
  if (!acceptedAttempt) {
    return {
      ok: false,
      code: "worker_dispatch_attempt_not_accepted",
      reason: `Worker run "${run.id}" has no accepted dispatch attempt (found statuses: ${attemptRows.map((a) => a.status).join(", ")}).`,
    };
  }

  const subRows = (sqlite.prepare(`
    select id,
           submission_number as submissionNumber,
           producer_run_id as producerRunId,
           producer_attempt_number as producerAttemptNumber,
           producer_dispatch_idempotency_key as producerDispatchIdempotencyKey,
           producer_agent_id as producerAgentId,
           created_at as createdAt
      from work_session_submissions
     where work_session_id = ?
     order by submission_number asc
  `).all?.(workSessionId) ?? []) as Array<{
    id: string;
    submissionNumber: number;
    producerRunId?: string | null;
    producerAttemptNumber?: number | null;
    producerDispatchIdempotencyKey?: string | null;
    producerAgentId?: string | null;
    createdAt: string;
  }>;

  if (subRows.length !== 2 || subRows[0]!.submissionNumber !== 1 || subRows[1]!.submissionNumber !== 2) {
    return {
      ok: false,
      code: "submissions_count_invalid",
      reason: `Expected exactly 2 ordered submissions (1, 2) for work session "${workSessionId}", found ${subRows.length}.`,
    };
  }
  const [sub1, sub2] = [subRows[0]!, subRows[1]!];

  // R23-007: Both submissions must carry valid producer identity bound to the reported run.
  for (const sub of [sub1, sub2]) {
    if (!sub.producerRunId || sub.producerRunId !== run.id) {
      return {
        ok: false,
        code: "submission_producer_run_mismatch",
        reason: `Submission "${sub.id}" (#${sub.submissionNumber}) has producer_run_id="${sub.producerRunId ?? "(none)"}", expected "${run.id}".`,
      };
    }
    if (
      sub.producerDispatchIdempotencyKey
      && sub.producerDispatchIdempotencyKey !== acceptedAttempt.id
    ) {
      return {
        ok: false,
        code: "submission_producer_attempt_mismatch",
        reason: `Submission "${sub.id}" (#${sub.submissionNumber}) references dispatch attempt "${sub.producerDispatchIdempotencyKey}", expected "${acceptedAttempt.id}".`,
      };
    }
    if (
      run.agentId
      && sub.producerAgentId
      && sub.producerAgentId !== run.agentId
    ) {
      return {
        ok: false,
        code: "submission_producer_agent_mismatch",
        reason: `Submission "${sub.id}" (#${sub.submissionNumber}) references producer_agent_id="${sub.producerAgentId}", expected "${run.agentId}".`,
      };
    }
  }

  const fbRows = (sqlite.prepare(`
    select id,
           submission_id as submissionId,
           verdict,
           created_at as createdAt
      from work_session_feedback
     where work_session_id = ?
     order by created_at asc
  `).all?.(workSessionId) ?? []) as Array<{
    id: string;
    submissionId: string;
    verdict: string;
    createdAt: string;
  }>;

  if (fbRows.length !== 2) {
    return {
      ok: false,
      code: "feedback_count_invalid",
      reason: `Expected exactly 2 review feedback rows for work session "${workSessionId}", found ${fbRows.length}.`,
    };
  }
  const [fb1, fb2] = [fbRows[0]!, fbRows[1]!];
  if (fb1.submissionId !== sub1.id || fb1.verdict !== "changes_requested") {
    return {
      ok: false,
      code: "first_review_linkage_invalid",
      reason: `First review "${fb1.id}" must reference first submission "${sub1.id}" with verdict "changes_requested" (got submissionId="${fb1.submissionId}", verdict="${fb1.verdict}").`,
    };
  }
  if (fb2.submissionId !== sub2.id || fb2.verdict !== "approve") {
    return {
      ok: false,
      code: "final_approval_linkage_invalid",
      reason: `Final approval "${fb2.id}" must reference second submission "${sub2.id}" with verdict "approve" (got submissionId="${fb2.submissionId}", verdict="${fb2.verdict}").`,
    };
  }

  const contRows = (sqlite.prepare(`
    select id,
           review_id as reviewId,
           status,
           target,
           claim_owner as claimOwner,
           claimed_at as claimedAt,
           delivered_at as deliveredAt,
           consumed_at as consumedAt
      from continuations
     where session_id = ?
     order by created_at asc
  `).all?.(workSessionId) ?? []) as Array<{
    id: string;
    reviewId: string;
    status: string;
    target?: string | null;
    claimOwner?: string | null;
    claimedAt?: string | null;
    deliveredAt?: string | null;
    consumedAt?: string | null;
  }>;

  if (contRows.length !== 1) {
    return {
      ok: false,
      code: "continuation_count_invalid",
      reason: `Expected exactly 1 continuation for work session "${workSessionId}", found ${contRows.length}.`,
    };
  }
  const cont = contRows[0]!;
  if (cont.reviewId !== fb1.id) {
    return {
      ok: false,
      code: "continuation_review_mismatch",
      reason: `Continuation "${cont.id}" references review "${cont.reviewId}", expected first review "${fb1.id}".`,
    };
  }
  if (cont.status !== "completed" && cont.status !== "consumed") {
    return {
      ok: false,
      code: "continuation_not_consumed",
      reason: `Continuation "${cont.id}" is in status "${cont.status}", expected "completed" or "consumed".`,
    };
  }

  // Continuation delivery/claim must reference the original worker (either target=runId
  // for ACP continuation delivery or claimOwner=live-worker:<workSessionId>:... for
  // live-worker await_review_feedback delivery).
  const contTarget = cont.target?.trim() || "";
  const contClaimOwner = cont.claimOwner?.trim() || "";
  const referencesOriginalWorker =
    contTarget === run.id
    || (!contTarget && contClaimOwner.startsWith(`live-worker:${workSessionId}:`));
  if (!referencesOriginalWorker) {
    return {
      ok: false,
      code: "continuation_worker_mismatch",
      reason: `Continuation "${cont.id}" target="${contTarget || "(none)"}", claimOwner="${contClaimOwner || "(none)"}" does not reference original worker run "${run.id}".`,
    };
  }

  const deliveryOrClaimIso = cont.deliveredAt ?? cont.claimedAt ?? cont.consumedAt ?? "";
  const deliveryOrClaimMs = Date.parse(deliveryOrClaimIso);
  const consumedMs = Date.parse(cont.consumedAt ?? "");
  const sub2CreatedMs = Date.parse(sub2.createdAt);
  const fb1CreatedMs = Date.parse(fb1.createdAt);
  if (
    !Number.isFinite(deliveryOrClaimMs)
    || !Number.isFinite(consumedMs)
    || !Number.isFinite(sub2CreatedMs)
    || !Number.isFinite(fb1CreatedMs)
  ) {
    return {
      ok: false,
      code: "continuation_timestamps_missing",
      reason: `Continuation "${cont.id}" or submission "${sub2.id}" is missing required causal timestamps.`,
    };
  }
  // Delivery/claim must follow first review, and second submission must follow
  // continuation delivery/claim (for live-worker submit_for_review, consumed_at
  // is stamped during the same submission call, so allow sub2CreatedMs >= deliveryOrClaimMs
  // and require consumedMs >= deliveryOrClaimMs).
  if (deliveryOrClaimMs < fb1CreatedMs || sub2CreatedMs < deliveryOrClaimMs || consumedMs < deliveryOrClaimMs) {
    return {
      ok: false,
      code: "second_submission_precedes_continuation",
      reason: `Causal timestamp ordering violated (fb1=${fb1.createdAt}, contDeliveredOrClaimed=${deliveryOrClaimIso}, contConsumed=${cont.consumedAt}, sub2=${sub2.createdAt}).`,
    };
  }

  const wsRow = sqlite.prepare(
    "select status from work_sessions where id = ? limit 1",
  ).get(workSessionId) as { status?: string } | undefined;
  if (wsRow?.status !== "approved") {
    return {
      ok: false,
      code: "work_session_not_approved",
      reason: `Work session "${workSessionId}" terminal status is "${wsRow?.status ?? "missing"}", expected "approved".`,
    };
  }

  return {
    ok: true,
    workerRunId: run.id,
    workerDispatchAttemptId: acceptedAttempt.id,
    workerDispatchAttemptStatus: acceptedAttempt.status,
    firstSubmissionId: sub1.id,
    firstReviewId: fb1.id,
    continuationId: cont.id,
    secondSubmissionId: sub2.id,
    secondReviewId: fb2.id,
    terminalWorkSessionState: wsRow.status,
  };
}
