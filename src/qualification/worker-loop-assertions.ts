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
  firstSubmissionAttemptNumber: number;
  firstSubmissionDispatchAttemptId: string;
  firstReviewId: string;
  continuationId: string;
  continuationMode: "same_attempt_live" | "next_attempt_resumed";
  secondSubmissionId: string;
  secondSubmissionAttemptNumber: number;
  secondSubmissionDispatchAttemptId: string;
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

export interface VerifyControlledWorkerCausalOptions {
  /**
   * "strict" (default): requires exact durable continuation consumption binding
   * (`consumed_by_run_id`, `consumed_by_attempt_number`,
   * `consumed_by_dispatch_idempotency_key`, `resulting_submission_id`) and
   * non-empty matching `execution_identity_sha256` on producing attempts and
   * submissions.
   * "historical_fixture": explicit compatibility mode for legacy or synthetic
   * fixtures without durable consumption binding or execution identity hashes.
   */
  compatibilityMode?: "strict" | "historical_fixture";
  requireExecutionIdentityHash?: boolean;
  requireExactContinuationBinding?: boolean;
}

export function verifyControlledWorkerCausalChain(
  sqlite: SqliteQueryLike,
  workSessionId: string,
  options?: VerifyControlledWorkerCausalOptions,
): ControlledWorkerCausalResult | ControlledWorkerCausalFailure {
  const isHistoricalFixture = options?.compatibilityMode === "historical_fixture";
  const requireExactContinuationBinding = options?.requireExactContinuationBinding ?? !isHistoricalFixture;
  const requireExecutionIdentityHash = options?.requireExecutionIdentityHash ?? !isHistoricalFixture;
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

  // R23-007 / O23-D3: Require actual accepted dispatch-attempt rows belonging
  // to the reported worker run. NEVER substitute workerRunId when missing.
  const attemptRows = (sqlite.prepare(`
    select dispatch_idempotency_key as id,
           run_id as runId,
           attempt_number as attemptNumber,
           status,
           agent_id as agentId,
           execution_identity_sha256 as executionIdentitySha256
      from acp_run_dispatch_attempts
     where run_id = ?
     order by attempt_number asc, created_at asc
  `).all?.(run.id) ?? []) as Array<{
    id: string;
    runId: string;
    attemptNumber: number;
    status: string;
    agentId?: string | null;
    executionIdentitySha256?: string | null;
  }>;

  if (attemptRows.length < 1) {
    return {
      ok: false,
      code: "worker_dispatch_attempt_missing",
      reason: `No acp_run_dispatch_attempts row found for worker run "${run.id}".`,
    };
  }
  const attemptByKey = new Map(attemptRows.map((a) => [a.id, a]));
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
           producer_execution_identity_sha256 as producerExecutionIdentitySha256,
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
    producerExecutionIdentitySha256?: string | null;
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

  // R23-007 / O23-D3: Resolve each submission against its own exact producing
  // accepted dispatch attempt within the logical run. Supports both
  // same-attempt in-process continuation and later-attempt resumed continuation.
  const resolvedAttempts: Array<(typeof attemptRows)[number]> = [];
  for (const sub of [sub1, sub2]) {
    if (!sub.producerRunId || sub.producerRunId !== run.id) {
      return {
        ok: false,
        code: "submission_producer_run_mismatch",
        reason: `Submission "${sub.id}" (#${sub.submissionNumber}) has producer_run_id="${sub.producerRunId ?? "(none)"}", expected "${run.id}".`,
      };
    }
    if (!sub.producerDispatchIdempotencyKey) {
      return {
        ok: false,
        code: "submission_producer_dispatch_key_missing",
        reason: `Submission "${sub.id}" (#${sub.submissionNumber}) is missing producer_dispatch_idempotency_key.`,
      };
    }
    const producingAttempt = attemptByKey.get(sub.producerDispatchIdempotencyKey);
    if (!producingAttempt || producingAttempt.runId !== run.id) {
      return {
        ok: false,
        code: "submission_producer_attempt_mismatch",
        reason: `Submission "${sub.id}" (#${sub.submissionNumber}) references unknown dispatch attempt "${sub.producerDispatchIdempotencyKey}" for run "${run.id}".`,
      };
    }
    if (!ACCEPTED_DISPATCH_ATTEMPT_STATUSES.has(producingAttempt.status)) {
      return {
        ok: false,
        code: "submission_producer_attempt_not_accepted",
        reason: `Submission "${sub.id}" (#${sub.submissionNumber}) references non-accepted dispatch attempt "${producingAttempt.id}" (status="${producingAttempt.status}").`,
      };
    }
    if (sub.producerAttemptNumber !== producingAttempt.attemptNumber) {
      return {
        ok: false,
        code: "submission_producer_attempt_number_mismatch",
        reason: `Submission "${sub.id}" (#${sub.submissionNumber}) has producer_attempt_number=${sub.producerAttemptNumber ?? "(none)"}, expected ${producingAttempt.attemptNumber}.`,
      };
    }
    const expectedAgentId = producingAttempt.agentId ?? run.agentId;
    if (expectedAgentId && sub.producerAgentId !== expectedAgentId) {
      return {
        ok: false,
        code: "submission_producer_agent_mismatch",
        reason: `Submission "${sub.id}" (#${sub.submissionNumber}) references producer_agent_id="${sub.producerAgentId ?? "(none)"}", expected "${expectedAgentId}".`,
      };
    }
    if (requireExecutionIdentityHash && !producingAttempt.executionIdentitySha256) {
      return {
        ok: false,
        code: "producing_attempt_execution_identity_missing",
        reason: `Producing dispatch attempt "${producingAttempt.id}" (#${producingAttempt.attemptNumber}) for submission "${sub.id}" is missing required execution_identity_sha256.`,
      };
    }
    if (
      producingAttempt.executionIdentitySha256
      && sub.producerExecutionIdentitySha256 !== producingAttempt.executionIdentitySha256
    ) {
      return {
        ok: false,
        code: "submission_producer_execution_identity_mismatch",
        reason: `Submission "${sub.id}" (#${sub.submissionNumber}) has producer_execution_identity_sha256="${sub.producerExecutionIdentitySha256 ?? "(none)"}", expected "${producingAttempt.executionIdentitySha256}".`,
      };
    }
    resolvedAttempts.push(producingAttempt);
  }
  const [sub1Attempt, sub2Attempt] = [resolvedAttempts[0]!, resolvedAttempts[1]!];
  if (sub2Attempt.attemptNumber < sub1Attempt.attemptNumber) {
    return {
      ok: false,
      code: "submission_attempt_order_invalid",
      reason: `Second submission attempt #${sub2Attempt.attemptNumber} precedes first submission attempt #${sub1Attempt.attemptNumber}.`,
    };
  }
  const continuationMode: "same_attempt_live" | "next_attempt_resumed" =
    sub2Attempt.attemptNumber > sub1Attempt.attemptNumber
      ? "next_attempt_resumed"
      : "same_attempt_live";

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
           consumed_at as consumedAt,
           consumed_by_run_id as consumedByRunId,
           consumed_by_attempt_number as consumedByAttemptNumber,
           consumed_by_dispatch_idempotency_key as consumedByDispatchIdempotencyKey,
           resulting_submission_id as resultingSubmissionId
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
    consumedByRunId?: string | null;
    consumedByAttemptNumber?: number | null;
    consumedByDispatchIdempotencyKey?: string | null;
    resultingSubmissionId?: string | null;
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

  // O24 Section 4: Strict qualification requires exact durable continuation
  // consumption binding (consuming run, attempt number, dispatch key, and
  // resulting submission) rather than a generic `live-worker:` prefix.
  const contTarget = cont.target?.trim() || "";
  const contClaimOwner = cont.claimOwner?.trim() || "";
  if (requireExactContinuationBinding) {
    if (
      cont.consumedByRunId !== run.id
      || cont.consumedByAttemptNumber !== sub2Attempt.attemptNumber
      || cont.consumedByDispatchIdempotencyKey !== sub2Attempt.id
      || cont.resultingSubmissionId !== sub2.id
    ) {
      return {
        ok: false,
        code: "continuation_consumption_binding_invalid",
        reason: `Continuation "${cont.id}" consumption binding (run=${cont.consumedByRunId ?? "(none)"}, att=${cont.consumedByAttemptNumber ?? "(none)"}, dispatch=${cont.consumedByDispatchIdempotencyKey ?? "(none)"}, sub=${cont.resultingSubmissionId ?? "(none)"}) does not match producing attempt "${sub2Attempt.id}" (#${sub2Attempt.attemptNumber}) and submission "${sub2.id}".`,
      };
    }
    if (continuationMode === "next_attempt_resumed" && contTarget !== run.id) {
      return {
        ok: false,
        code: "continuation_worker_mismatch",
        reason: `Resumed continuation "${cont.id}" target="${contTarget || "(none)"}" does not reference original worker run "${run.id}".`,
      };
    }
  } else {
    const referencesOriginalWorker = continuationMode === "next_attempt_resumed"
      ? contTarget === run.id
      : (
          contTarget === run.id
          || (!contTarget && contClaimOwner.startsWith(`live-worker:${workSessionId}:`) && sub2Attempt.id === sub1Attempt.id)
        );
    if (!referencesOriginalWorker) {
      return {
        ok: false,
        code: "continuation_worker_mismatch",
        reason: `Continuation "${cont.id}" target="${contTarget || "(none)"}", claimOwner="${contClaimOwner || "(none)"}" does not reference original worker run "${run.id}".`,
      };
    }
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
    workerDispatchAttemptId: sub1Attempt.id,
    workerDispatchAttemptStatus: sub1Attempt.status,
    firstSubmissionId: sub1.id,
    firstSubmissionAttemptNumber: sub1Attempt.attemptNumber,
    firstSubmissionDispatchAttemptId: sub1Attempt.id,
    firstReviewId: fb1.id,
    continuationId: cont.id,
    continuationMode,
    secondSubmissionId: sub2.id,
    secondSubmissionAttemptNumber: sub2Attempt.attemptNumber,
    secondSubmissionDispatchAttemptId: sub2Attempt.id,
    secondReviewId: fb2.id,
    terminalWorkSessionState: wsRow.status,
  };
}
