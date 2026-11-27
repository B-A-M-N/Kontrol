/**
 * Authoritative External Reviewer Execution Observation & Causal Two-Round
 * Qualification Evidence Verifier (K-WAKE-R8-001..003, K-WAKE-R9-001..006).
 *
 * Extracted from `runtime-receipts.ts` so evidence shape validation, durable
 * receipt persistence, and external reviewer execution provenance each have
 * a clear single ownership boundary.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import { externalExecutionObservations } from "../db/schema.js";

export class QualificationEvidenceError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "QualificationEvidenceError";
    this.code = code;
  }
}

export type ExternalExecutionEvidenceStage =
  | "dispatch_accepted"
  | "external_execution_identified"
  | "external_execution_observed"
  | "external_execution_verified"
  | "canonical_settlement_observed";

export type ExternalExecutionObservationKind =
  | "provider_attested"
  | "operator_controlled";

export interface ExternalExecutionObservation {
  id: string;
  qualificationWindowId: string;
  buildId: string;
  enrollmentId: string;
  enrollmentGeneration: number;
  invocationId: string;
  authenticatedObserverId: string;
  observedExecutionStartedAt: string;
  observedInvocationClaimedAt: string;
  observationKind: ExternalExecutionObservationKind;
  evidenceStage: ExternalExecutionEvidenceStage;
  externalExecutionId?: string;
  notes?: string;
  createdAt: string;
}

export interface QualifiedWorkerExecutionIdentity {
  submissionId: string;
  runId: string;
  attemptNumber: number;
  agentId: string;
  executionIdentitySha256: string;
  identitySource: string;
}

export type ExternalReviewerRoundTripVerificationResult =
  | {
      ok: true;
      workSessionId: string;
      routeId: string;
      enrollmentId: string;
      enrollmentGeneration: number;
      transport: string;
      executionOriginStatus: "provider_attested" | "operator_controlled" | "unverified";
      evidenceStage: ExternalExecutionEvidenceStage;
      observationReceiptIds: [string, string] | [];
      qualificationWindowId?: string;
      verifiedBuildId?: string;
    }
  | { ok: false; code: string; reason: string };

export interface SqliteQueryLike {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all?(...params: unknown[]): unknown[];
  };
  transaction?<T>(fn: () => T): () => T;
}

/**
 * K-WAKE-R9-001 & R9-002: Server-owned authoritative store for authenticated
 * external execution observations bound to a qualification window, buildId,
 * enrollment generation, and exact invocation.
 */
export class ExternalExecutionObservationStore {
  constructor(private readonly db: DatabaseHandle) {}

  record(input: {
    qualificationWindowId: string;
    buildId: string;
    enrollmentId: string;
    enrollmentGeneration: number;
    invocationId: string;
    authenticatedObserverId: string;
    observedExecutionStartedAt: string;
    observedInvocationClaimedAt: string;
    observationKind: ExternalExecutionObservationKind;
    externalExecutionId?: string;
    notes?: string;
    createdAt?: string;
  }): ExternalExecutionObservation {
    const windowId = input.qualificationWindowId.trim();
    const buildId = input.buildId.trim();
    const enrollmentId = input.enrollmentId.trim();
    const invocationId = input.invocationId.trim();
    const observerId = input.authenticatedObserverId.trim();
    if (!windowId || !buildId || !enrollmentId || !invocationId || !observerId) {
      throw new QualificationEvidenceError(
        "observation_fields_missing",
        "External execution observation requires qualificationWindowId, buildId, enrollmentId, invocationId, and authenticatedObserverId.",
      );
    }
    const startedMs = Date.parse(input.observedExecutionStartedAt);
    const claimedMs = Date.parse(input.observedInvocationClaimedAt);
    if (!Number.isFinite(startedMs) || !Number.isFinite(claimedMs) || startedMs > claimedMs) {
      throw new QualificationEvidenceError(
        "observation_timestamps_invalid",
        "External execution observation requires valid ISO timestamps with observedExecutionStartedAt <= observedInvocationClaimedAt.",
      );
    }
    // Verify invocation and enrollment exist in authoritative DB before admitting observation!
    const enr = this.db.sqlite.prepare(
      "select id, generation, status from external_reviewer_enrollments where id = ? limit 1",
    ).get(enrollmentId) as { id?: string; generation?: number; status?: string } | undefined;
    if (!enr?.id || enr.status !== "active" || enr.generation !== input.enrollmentGeneration) {
      throw new QualificationEvidenceError(
        "observation_enrollment_mismatch",
        `Enrollment "${enrollmentId}" (gen=${input.enrollmentGeneration}) is not active.`,
      );
    }
    const inv = this.db.sqlite.prepare(
      "select id, claimed_by_enrollment_id as claimedByEnrollmentId, claimed_enrollment_generation as claimedEnrollmentGeneration from reviewer_invocations where id = ? limit 1",
    ).get(invocationId) as {
      id?: string;
      claimedByEnrollmentId?: string | null;
      claimedEnrollmentGeneration?: number | null;
    } | undefined;
    if (
      !inv?.id
      || inv.claimedByEnrollmentId !== enrollmentId
      || inv.claimedEnrollmentGeneration !== input.enrollmentGeneration
    ) {
      throw new QualificationEvidenceError(
        "observation_invocation_mismatch",
        `Invocation "${invocationId}" is not claimed by enrollment "${enrollmentId}" (gen=${input.enrollmentGeneration}).`,
      );
    }

    const id = `obs_${randomUUID()}`;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const evidenceStage: ExternalExecutionEvidenceStage =
      input.observationKind === "provider_attested"
        ? "external_execution_verified"
        : "external_execution_observed";

    this.db.db.insert(externalExecutionObservations).values({
      id,
      qualificationWindowId: windowId,
      buildId,
      enrollmentId,
      enrollmentGeneration: input.enrollmentGeneration,
      invocationId,
      authenticatedObserverId: observerId,
      observedExecutionStartedAt: input.observedExecutionStartedAt,
      observedInvocationClaimedAt: input.observedInvocationClaimedAt,
      observationKind: input.observationKind,
      evidenceStage,
      externalExecutionId: input.externalExecutionId?.trim() || null,
      notes: input.notes?.trim() || null,
      createdAt,
    }).run();

    return {
      id,
      qualificationWindowId: windowId,
      buildId,
      enrollmentId,
      enrollmentGeneration: input.enrollmentGeneration,
      invocationId,
      authenticatedObserverId: observerId,
      observedExecutionStartedAt: input.observedExecutionStartedAt,
      observedInvocationClaimedAt: input.observedInvocationClaimedAt,
      observationKind: input.observationKind,
      evidenceStage,
      ...(input.externalExecutionId?.trim() ? { externalExecutionId: input.externalExecutionId.trim() } : {}),
      ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
      createdAt,
    };
  }

  get(id: string): ExternalExecutionObservation | undefined {
    const row = this.db.sqlite.prepare(`
      select id,
             qualification_window_id as qualificationWindowId,
             build_id as buildId,
             enrollment_id as enrollmentId,
             enrollment_generation as enrollmentGeneration,
             invocation_id as invocationId,
             authenticated_observer_id as authenticatedObserverId,
             observed_execution_started_at as observedExecutionStartedAt,
             observed_invocation_claimed_at as observedInvocationClaimedAt,
             observation_kind as observationKind,
             evidence_stage as evidenceStage,
             external_execution_id as externalExecutionId,
             notes,
             created_at as createdAt
        from external_execution_observations
       where id = ?
       limit 1
    `).get(id) as Record<string, unknown> | undefined;
    if (!row?.id) return undefined;
    return {
      id: String(row.id),
      qualificationWindowId: String(row.qualificationWindowId),
      buildId: String(row.buildId),
      enrollmentId: String(row.enrollmentId),
      enrollmentGeneration: Number(row.enrollmentGeneration),
      invocationId: String(row.invocationId),
      authenticatedObserverId: String(row.authenticatedObserverId),
      observedExecutionStartedAt: String(row.observedExecutionStartedAt),
      observedInvocationClaimedAt: String(row.observedInvocationClaimedAt),
      observationKind: String(row.observationKind) as ExternalExecutionObservationKind,
      evidenceStage: String(row.evidenceStage) as ExternalExecutionEvidenceStage,
      ...(typeof row.externalExecutionId === "string" ? { externalExecutionId: row.externalExecutionId } : {}),
      ...(typeof row.notes === "string" ? { notes: row.notes } : {}),
      createdAt: String(row.createdAt),
    };
  }
}

/**
 * K-WAKE-R8-001..003 & K-WAKE-R9-001..006: Authoritative SQLite verifier for
 * `external_reviewer_round_trip` qualification receipts.
 */
export function verifyExternalReviewerRoundTripEvidenceInDb(
  sqlite: SqliteQueryLike,
  evidence: Record<string, unknown>,
  options?: { expectedBuildId?: string },
): ExternalReviewerRoundTripVerificationResult {
  const enrollmentId = String(evidence.enrollmentId ?? "").trim();
  const enrollmentGeneration = Number(evidence.enrollmentGeneration ?? 0);
  const transport = String(evidence.transport ?? "").trim();
  const enr = sqlite.prepare(
    "select id, generation, transport, status from external_reviewer_enrollments where id = ? limit 1",
  ).get(enrollmentId) as { id?: string; generation?: number; transport?: string; status?: string } | undefined;
  if (!enr?.id || enr.status !== "active" || enr.generation !== enrollmentGeneration) {
    return {
      ok: false,
      code: "enrollment_not_active_or_generation_mismatch",
      reason: `Authoritative enrollment "${enrollmentId}" (gen=${enrollmentGeneration}) not found or not active.`,
    };
  }
  if (enr.transport !== transport) {
    return {
      ok: false,
      code: "enrollment_transport_mismatch",
      reason: `Enrollment transport "${enr.transport}" does not match evidence transport "${transport}".`,
    };
  }

  const firstInvId = String(evidence.firstInvocationId ?? "").trim();
  const secondInvId = String(evidence.secondInvocationId ?? "").trim();
  const firstSubId = String(evidence.firstSubmissionId ?? "").trim();
  const secondSubId = String(evidence.secondSubmissionId ?? "").trim();
  const firstRecId = String(evidence.firstSettlementReceiptId ?? "").trim();
  const secondRecId = String(evidence.secondSettlementReceiptId ?? "").trim();

  if (!firstInvId || !secondInvId || firstInvId === secondInvId) {
    return { ok: false, code: "distinct_invocations_required", reason: "Two distinct invocation IDs are required." };
  }
  if (!firstSubId || !secondSubId || firstSubId === secondSubId) {
    return { ok: false, code: "distinct_submissions_required", reason: "Two distinct submission IDs are required." };
  }
  if (!firstRecId || !secondRecId || firstRecId === secondRecId) {
    return { ok: false, code: "distinct_settlements_required", reason: "Two distinct settlement receipt IDs are required." };
  }
  if (firstRecId !== firstInvId) {
    return {
      ok: false,
      code: "settlement_receipt_invocation_mismatch",
      reason: `First settlement receipt "${firstRecId}" does not match first invocation "${firstInvId}".`,
    };
  }
  if (secondRecId !== secondInvId) {
    return {
      ok: false,
      code: "settlement_receipt_invocation_mismatch",
      reason: `Second settlement receipt "${secondRecId}" does not match second invocation "${secondInvId}".`,
    };
  }

  type InvRow = {
    id?: string;
    workSessionId?: string;
    routeId?: string;
    routeEpoch?: number;
    submissionId?: string;
    state?: string;
    claimGeneration?: number;
    claimedByEnrollmentId?: string;
    claimedEnrollmentGeneration?: number;
    externalExecutionId?: string | null;
  };
  type SettlementRow = {
    invocationId?: string;
    enrollmentId?: string;
    enrollmentGeneration?: number;
    submissionId?: string | null;
    feedbackId?: string | null;
    verdict?: string;
    committedAt?: string;
  };
  type SubmissionRow = {
    id?: string;
    workSessionId?: string;
    submissionNumber?: number;
    reviewEpoch?: number;
    snapshotRef?: string | null;
    snapshotCommit?: string | null;
    diffSha256?: string | null;
    producerRunId?: string | null;
    producerAttemptNumber?: number | null;
    producerAgentId?: string | null;
    producerExecutionIdentitySha256?: string | null;
    createdAt?: string;
  };

  const loadRound = (invId: string, subId: string, expectedVerdict: "changes_requested" | "approve") => {
    const inv = sqlite.prepare(`
      select id,
             work_session_id as workSessionId,
             route_id as routeId,
             route_epoch as routeEpoch,
             submission_id as submissionId,
             state,
             claim_generation as claimGeneration,
             claimed_by_enrollment_id as claimedByEnrollmentId,
             claimed_enrollment_generation as claimedEnrollmentGeneration,
             external_execution_id as externalExecutionId
        from reviewer_invocations
       where id = ?
       limit 1
    `).get(invId) as InvRow | undefined;
    if (
      !inv?.id
      || inv.state !== "settled"
      || inv.submissionId !== subId
      || inv.claimedByEnrollmentId !== enrollmentId
      || inv.claimedEnrollmentGeneration !== enrollmentGeneration
      || !inv.claimGeneration
      || inv.claimGeneration < 1
    ) {
      return {
        ok: false as const,
        code: "invocation_mismatch",
        reason: `Persisted settled invocation "${invId}" does not match submission "${subId}" and enrollment "${enrollmentId}" (gen=${enrollmentGeneration}).`,
      };
    }

    const rec = sqlite.prepare(`
      select invocation_id as invocationId,
             enrollment_id as enrollmentId,
             enrollment_generation as enrollmentGeneration,
             submission_id as submissionId,
             feedback_id as feedbackId,
             verdict,
             committed_at as committedAt
        from reviewer_invocation_settlements
       where invocation_id = ?
       limit 1
    `).get(invId) as SettlementRow | undefined;
    if (!rec?.invocationId) {
      return {
        ok: false as const,
        code: "canonical_settlement_missing",
        reason: `Persisted canonical settlement record for invocation "${invId}" not found.`,
      };
    }
    if (
      rec.enrollmentId !== enrollmentId
      || rec.enrollmentGeneration !== enrollmentGeneration
      || rec.submissionId !== subId
    ) {
      return {
        ok: false as const,
        code: "canonical_settlement_mismatch",
        reason: `Persisted settlement for "${invId}" does not match enrollment "${enrollmentId}" (gen=${enrollmentGeneration}) and submission "${subId}".`,
      };
    }
    if (rec.verdict !== expectedVerdict) {
      return {
        ok: false as const,
        code: "unexpected_settlement_verdict",
        reason: `Persisted settlement for "${invId}" has verdict "${String(rec.verdict)}", expected "${expectedVerdict}".`,
      };
    }
    if (!rec.feedbackId) {
      return {
        ok: false as const,
        code: "settlement_feedback_missing",
        reason: `Persisted settlement for "${invId}" has no canonical feedback_id.`,
      };
    }

    const fb = sqlite.prepare(`
      select id, work_session_id as workSessionId, submission_id as submissionId, verdict
        from work_session_feedback
       where id = ?
       limit 1
    `).get(rec.feedbackId) as { id?: string; workSessionId?: string; submissionId?: string; verdict?: string } | undefined;
    if (!fb?.id || fb.workSessionId !== inv.workSessionId || fb.submissionId !== subId || fb.verdict !== expectedVerdict) {
      return {
        ok: false as const,
        code: "canonical_feedback_mismatch",
        reason: `Persisted feedback "${rec.feedbackId}" does not match session "${inv.workSessionId}", submission "${subId}", and verdict "${expectedVerdict}".`,
      };
    }

    const sub = sqlite.prepare(`
      select id,
             work_session_id as workSessionId,
             submission_number as submissionNumber,
             review_epoch as reviewEpoch,
             snapshot_ref as snapshotRef,
             snapshot_commit as snapshotCommit,
             diff_sha256 as diffSha256,
             producer_run_id as producerRunId,
             producer_attempt_number as producerAttemptNumber,
             producer_agent_id as producerAgentId,
             producer_execution_identity_sha256 as producerExecutionIdentitySha256,
             created_at as createdAt
        from work_session_submissions
       where id = ?
       limit 1
    `).get(subId) as SubmissionRow | undefined;
    if (!sub?.id || sub.workSessionId !== inv.workSessionId) {
      return {
        ok: false as const,
        code: "canonical_submission_missing",
        reason: `Persisted submission "${subId}" not found for work session "${inv.workSessionId}".`,
      };
    }

    const insp = sqlite.prepare(`
      select id
        from reviewer_invocation_inspections
       where invocation_id = ?
         and claim_generation = ?
         and enrollment_id = ?
         and enrollment_generation = ?
         and inspection_kind = 'packet'
         and omitted = 0
         and incomplete = 0
       limit 1
    `).get(inv.id, inv.claimGeneration, enrollmentId, enrollmentGeneration) as { id?: string } | undefined;
    if (!insp?.id) {
      return {
        ok: false as const,
        code: "inspection_receipt_missing",
        reason: `No valid server-observed packet inspection receipt found for invocation "${inv.id}" (claimGen=${inv.claimGeneration}).`,
      };
    }

    return { ok: true as const, inv, rec, sub };
  };

  const round1 = loadRound(firstInvId, firstSubId, "changes_requested");
  if (!round1.ok) return round1;
  const round2 = loadRound(secondInvId, secondSubId, "approve");
  if (!round2.ok) return round2;

  const workSessionId = round1.inv.workSessionId!;
  if (round2.inv.workSessionId !== workSessionId) {
    return {
      ok: false,
      code: "work_session_continuity_broken",
      reason: `Invocations belong to different work sessions ("${workSessionId}" vs "${round2.inv.workSessionId}").`,
    };
  }
  const routeId = round1.inv.routeId!;
  if (round2.inv.routeId !== routeId) {
    return {
      ok: false,
      code: "route_continuity_broken",
      reason: `Invocations belong to different review routes ("${routeId}" vs "${round2.inv.routeId}").`,
    };
  }
  if ((round1.inv.routeEpoch ?? 0) > (round2.inv.routeEpoch ?? 0)) {
    return {
      ok: false,
      code: "route_epoch_order_invalid",
      reason: `Second invocation routeEpoch (${round2.inv.routeEpoch}) precedes first (${round1.inv.routeEpoch}).`,
    };
  }
  if ((round1.sub.submissionNumber ?? 0) >= (round2.sub.submissionNumber ?? 0)) {
    return {
      ok: false,
      code: "submission_order_invalid",
      reason: `Submissions are not strictly ordered (${round1.sub.submissionNumber} -> ${round2.sub.submissionNumber}).`,
    };
  }
  if ((round1.sub.reviewEpoch ?? 0) >= (round2.sub.reviewEpoch ?? 0)) {
    return {
      ok: false,
      code: "review_epoch_order_invalid",
      reason: `Submission review epochs are not strictly ordered (${round1.sub.reviewEpoch} -> ${round2.sub.reviewEpoch}).`,
    };
  }
  const snap2 = round2.sub.snapshotRef ?? round2.sub.snapshotCommit;
  if (!snap2 && !round2.sub.diffSha256) {
    return {
      ok: false,
      code: "second_submission_evidence_missing",
      reason: `Second submission "${secondSubId}" lacks immutable snapshot/diff evidence.`,
    };
  }

  // K-WAKE-R9-005: Strict causal continuation verification bound to EXACT
  // first-round feedback identity (`review_id = feedback.id`), confirmed
  // delivery + consumption, and monotonic causal ordering through submission 2!
  const cont = sqlite.prepare(`
    select id, status, delivered_at as deliveredAt, consumed_at as consumedAt, created_at as createdAt
      from continuations
     where session_id = ?
       and verdict = 'changes_requested'
       and review_id = ?
     order by created_at asc
     limit 1
  `).get(workSessionId, round1.rec.feedbackId) as
    | { id?: string; status?: string; deliveredAt?: string | null; consumedAt?: string | null; createdAt?: string }
    | undefined;
  const contDeliveredMs = cont?.deliveredAt ? Date.parse(cont.deliveredAt) : NaN;
  const contConsumedMs = cont?.consumedAt ? Date.parse(cont.consumedAt) : NaN;
  const sub2CreatedMs = round2.sub.createdAt ? Date.parse(round2.sub.createdAt) : NaN;
  const continuationConsumed = Boolean(
    cont?.id
    && (cont.status === "completed" || cont.status === "consumed")
    && Number.isFinite(contDeliveredMs)
    && Number.isFinite(contConsumedMs)
    && contDeliveredMs <= contConsumedMs
    && (!Number.isFinite(sub2CreatedMs) || contConsumedMs <= sub2CreatedMs),
  );
  if (!continuationConsumed) {
    return {
      ok: false,
      code: "worker_continuation_not_causally_consumed",
      reason: `No confirmed delivered-and-consumed continuation bound to feedback "${round1.rec.feedbackId}" preceding submission "${secondSubId}" was found for work session "${workSessionId}".`,
    };
  }

  // Terminal canonical work-session state
  const wsRow = sqlite.prepare(
    "select id, status from work_sessions where id = ? limit 1",
  ).get(workSessionId) as { id?: string; status?: string } | undefined;
  if (!wsRow?.id || (wsRow.status !== "approved" && wsRow.status !== "completed")) {
    return {
      ok: false,
      code: "work_session_not_terminal_approved",
      reason: `Work session "${workSessionId}" is in status "${wsRow?.status ?? "missing"}", expected terminal approved/completed.`,
    };
  }

  // K-WAKE-R9-004: Exact worker execution identity tuple verification for BOTH
  // submissions against canonical dispatch attempts and submission provenance!
  const rawWorkerIds = Array.isArray(evidence.workerExecutionIdentities)
    ? (evidence.workerExecutionIdentities as Array<Record<string, unknown>>)
    : [];
  if (rawWorkerIds.length === 0) {
    return {
      ok: false,
      code: "worker_execution_identities_missing",
      reason: "workerExecutionIdentities must contain complete execution identity tuples for both submissions.",
    };
  }

  type DispatchAttemptRow = {
    runId?: string;
    attemptNumber?: number;
    agentId?: string | null;
    executionIdentitySha256?: string | null;
    executionIdentitySource?: string | null;
    status?: string;
  };
  let dispatchAttempts: DispatchAttemptRow[] = [];
  try {
    dispatchAttempts = (sqlite.prepare(`
      select a.run_id as runId,
             a.attempt_number as attemptNumber,
             coalesce(a.agent_id, r.agent_id) as agentId,
             a.execution_identity_sha256 as executionIdentitySha256,
             a.execution_identity_source as executionIdentitySource,
             a.status as status
        from acp_run_dispatch_attempts a
        inner join acp_runs r on r.run_id = a.run_id
       where r.work_session_id = ?
    `).all?.(workSessionId) ?? []) as DispatchAttemptRow[];
  } catch {
    dispatchAttempts = [];
  }

  const verifyTupleForSubmission = (
    sub: SubmissionRow,
    tuple: Record<string, unknown> | undefined,
  ): { ok: true } | { ok: false; reason: string } => {
    if (!tuple || typeof tuple !== "object") {
      return { ok: false, reason: `Missing worker execution identity tuple for submission "${sub.id}".` };
    }
    const submissionId = typeof tuple.submissionId === "string" ? tuple.submissionId.trim() : "";
    const runId = typeof tuple.runId === "string" ? tuple.runId.trim() : "";
    const attemptNumber = typeof tuple.attemptNumber === "number" ? tuple.attemptNumber : NaN;
    const agentId = typeof tuple.agentId === "string" ? tuple.agentId.trim() : "";
    const sha = typeof tuple.executionIdentitySha256 === "string" ? tuple.executionIdentitySha256.trim() : "";
    const identitySource = typeof tuple.identitySource === "string" ? tuple.identitySource.trim() : "";
    if (
      submissionId !== sub.id
      || !runId
      || !Number.isInteger(attemptNumber)
      || attemptNumber < 1
      || !agentId
      || !sha
      || !identitySource
    ) {
      return {
        ok: false,
        reason: `Incomplete worker execution identity tuple for submission "${sub.id}" (requires submissionId, runId, attemptNumber, agentId, executionIdentitySha256, identitySource).`,
      };
    }
    if (
      sub.producerRunId !== runId
      || sub.producerAttemptNumber !== attemptNumber
      || sub.producerAgentId !== agentId
      || sub.producerExecutionIdentitySha256 !== sha
    ) {
      return {
        ok: false,
        reason: `Worker execution identity tuple does not match canonical submission "${sub.id}" producer provenance.`,
      };
    }
    const matchingAttempt = dispatchAttempts.find((a) =>
      a.runId === runId
      && a.attemptNumber === attemptNumber
      && a.agentId === agentId
      && a.executionIdentitySha256 === sha
      && a.executionIdentitySource === identitySource
      && (a.status === "accepted" || a.status === "completed" || a.status === "running"),
    );
    if (!matchingAttempt) {
      return {
        ok: false,
        reason: `Worker execution identity tuple for submission "${sub.id}" has no matching authoritative dispatch attempt in acp_run_dispatch_attempts.`,
      };
    }
    return { ok: true };
  };

  for (const sub of [round1.sub, round2.sub]) {
    const tuple = rawWorkerIds.find((w) => typeof w?.submissionId === "string" && w.submissionId.trim() === sub.id);
    const check = verifyTupleForSubmission(sub, tuple);
    if (!check.ok) {
      return { ok: false, code: "worker_execution_identity_unverified", reason: check.reason };
    }
  }
  // Ensure every supplied tuple belongs to one of the two verified submissions (no extra bogus tuples).
  for (const w of rawWorkerIds) {
    const sid = typeof w?.submissionId === "string" ? w.submissionId.trim() : "";
    if (sid !== firstSubId && sid !== secondSubId) {
      return {
        ok: false,
        code: "worker_execution_identity_unverified",
        reason: `Unexpected worker execution identity tuple for unrelated submission "${sid}".`,
      };
    }
  }

  // K-WAKE-R9-001 & R9-002: Resolve authoritative server-owned observation
  // receipts from `external_execution_observations` for BOTH rounds!
  // A raw caller-supplied observer name/timestamp or a generic webhook
  // executionId NEVER suffices for operational qualification.
  const originEv = evidence.executionOriginEvidence as Record<string, unknown> | undefined;
  const obsIds = Array.isArray(originEv?.observationReceiptIds)
    ? (originEv.observationReceiptIds as unknown[]).map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean)
    : [];

  if (obsIds.length < 2 || obsIds[0] === obsIds[1]) {
    const hasProviderId = transport !== "scheduled_pull"
      && Boolean(round1.inv.externalExecutionId && round2.inv.externalExecutionId);
    return {
      ok: true,
      workSessionId,
      routeId,
      enrollmentId,
      enrollmentGeneration,
      transport,
      executionOriginStatus: "unverified",
      evidenceStage: hasProviderId ? "external_execution_identified" : "canonical_settlement_observed",
      observationReceiptIds: [],
    };
  }

  type ObsRow = {
    id?: string;
    qualificationWindowId?: string;
    buildId?: string;
    enrollmentId?: string;
    enrollmentGeneration?: number;
    invocationId?: string;
    authenticatedObserverId?: string;
    observedExecutionStartedAt?: string;
    observedInvocationClaimedAt?: string;
    observationKind?: string;
    evidenceStage?: string;
    externalExecutionId?: string | null;
  };
  const loadObs = (obsId: string, expectedInvId: string): ObsRow | undefined => {
    try {
      const row = sqlite.prepare(`
        select id,
               qualification_window_id as qualificationWindowId,
               build_id as buildId,
               enrollment_id as enrollmentId,
               enrollment_generation as enrollmentGeneration,
               invocation_id as invocationId,
               authenticated_observer_id as authenticatedObserverId,
               observed_execution_started_at as observedExecutionStartedAt,
               observed_invocation_claimed_at as observedInvocationClaimedAt,
               observation_kind as observationKind,
               evidence_stage as evidenceStage,
               external_execution_id as externalExecutionId
          from external_execution_observations
         where id = ?
         limit 1
      `).get(obsId) as ObsRow | undefined;
      if (
        !row?.id
        || row.invocationId !== expectedInvId
        || row.enrollmentId !== enrollmentId
        || row.enrollmentGeneration !== enrollmentGeneration
        || !row.authenticatedObserverId
        || !row.qualificationWindowId
        || !row.buildId
      ) {
        return undefined;
      }
      if (options?.expectedBuildId && row.buildId !== options.expectedBuildId) {
        return undefined;
      }
      if (row.observationKind !== "provider_attested" && row.observationKind !== "operator_controlled") {
        return undefined;
      }
      const sMs = Date.parse(row.observedExecutionStartedAt ?? "");
      const cMs = Date.parse(row.observedInvocationClaimedAt ?? "");
      if (!Number.isFinite(sMs) || !Number.isFinite(cMs) || sMs > cMs) {
        return undefined;
      }
      return row;
    } catch {
      return undefined;
    }
  };

  const obs1 = loadObs(obsIds[0]!, firstInvId);
  const obs2 = loadObs(obsIds[1]!, secondInvId);
  if (!obs1 || !obs2 || obs1.qualificationWindowId !== obs2.qualificationWindowId || obs1.buildId !== obs2.buildId) {
    return {
      ok: false,
      code: "external_execution_observation_invalid",
      reason: "Authoritative external_execution_observations records for both rounds must exist, match exact invocations/enrollment/buildId, and share one qualification window.",
    };
  }

  // If a qualification_runs window row exists, verify it matches buildId and is not cancelled!
  try {
    const win = sqlite.prepare(
      "select qualification_id as id, admission_build_id as buildId, execution_status as status from qualification_runs where qualification_id = ? limit 1",
    ).get(obs1.qualificationWindowId) as { id?: string; buildId?: string; status?: string } | undefined;
    if (win?.id && (win.buildId !== obs1.buildId || win.status === "cancelled")) {
      return {
        ok: false,
        code: "qualification_window_invalid",
        reason: `Qualification window "${obs1.qualificationWindowId}" does not match build "${obs1.buildId}" or was cancelled.`,
      };
    }
  } catch {
    // minimal fixture without qualification_runs
  }

  const bothProviderAttested =
    obs1.observationKind === "provider_attested" && obs2.observationKind === "provider_attested";
  return {
    ok: true,
    workSessionId,
    routeId,
    enrollmentId,
    enrollmentGeneration,
    transport,
    executionOriginStatus: bothProviderAttested ? "provider_attested" : "operator_controlled",
    evidenceStage: bothProviderAttested ? "external_execution_verified" : "external_execution_observed",
    observationReceiptIds: [obs1.id!, obs2.id!],
    qualificationWindowId: obs1.qualificationWindowId,
    verifiedBuildId: obs1.buildId,
  };
}
