/**
 * Authoritative External Reviewer Causal Two-Round Qualification Evidence
 * Verifier (K-WAKE-R8-001..003, K-WAKE-R9-001..006, K-WAKE-R10-002..006).
 *
 * Observation admission & qualification-window validation live in
 * `external-execution-observations.ts`; this module owns the causal two-round
 * execution-chain verifier.
 */
import { createHash } from "node:crypto";
import {
  ExternalExecutionObservationStore,
  QualificationEvidenceError,
  resolveActiveExternalQualificationWindow,
  type ExternalExecutionEvidenceStage,
  type ExternalExecutionObservation,
  type ExternalExecutionObservationKind,
  type QualificationExecutionMode,
  type RecordOperatorObservationInput,
  type ResolvedExternalQualificationWindow,
  type SqliteQueryLike,
} from "./external-execution-observations.js";

export {
  ExternalExecutionObservationStore,
  QualificationEvidenceError,
  resolveActiveExternalQualificationWindow,
  type ExternalExecutionEvidenceStage,
  type ExternalExecutionObservation,
  type ExternalExecutionObservationKind,
  type QualificationExecutionMode,
  type RecordOperatorObservationInput,
  type ResolvedExternalQualificationWindow,
  type SqliteQueryLike,
};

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
      protocol: string;
      subscriptionId?: string;
      executionOriginStatus: "provider_attested" | "operator_controlled" | "unverified";
      evidenceStage: ExternalExecutionEvidenceStage;
      observationReceiptIds: [string, string] | [];
      qualificationWindowId?: string;
      deploymentId?: string;
      verifiedBuildId?: string;
      verifiedCandidateContentSha256?: string;
      verifiedTransportConfigId?: string;
      verifiedTransportConfigRevision?: string;
      verifiedCredentialRefId?: string;
      verifiedCredentialGeneration?: number;
    }
  | { ok: false; code: string; reason: string };

/**
 * K-WAKE-R8-001..003, R9-001..006, R10-002..006 & R11-003..008: Authoritative
 * SQLite verifier for `external_reviewer_round_trip` qualification receipts.
 */
export function verifyExternalReviewerRoundTripEvidenceInDb(
  sqlite: SqliteQueryLike,
  evidence: Record<string, unknown>,
  options?: {
    expectedBuildId?: string;
    expectedCandidateContentSha256?: string;
    stateDir?: string;
    executionMode?: QualificationExecutionMode;
    now?: Date;
  },
): ExternalReviewerRoundTripVerificationResult {
  const enrollmentId = String(evidence.enrollmentId ?? "").trim();
  const enrollmentGeneration = Number(evidence.enrollmentGeneration ?? 0);
  const transport = String(evidence.transport ?? "").trim();

  // K20-001: cross-provider qualification resolves EACH round against its OWN
  // authenticated enrollment + generation. `secondEnrollmentId` is only
  // honored for the cross-provider scenario (a `crossProviderReplacement`
  // block must be present) and must be distinct from the primary enrollment;
  // single-provider qualification keeps the strict same-enrollment binding.
  const crossProviderPrecheck = evidence.crossProviderReplacement as Record<string, unknown> | undefined;
  const hasCrossProviderBlock = Boolean(
    crossProviderPrecheck
    && typeof crossProviderPrecheck === "object"
    && typeof crossProviderPrecheck.replacementTransactionId === "string"
    && crossProviderPrecheck.replacementTransactionId.trim().length > 0,
  );
  const rawSecondEnrollmentId = String(evidence.secondEnrollmentId ?? "").trim();
  const rawSecondEnrollmentGeneration = Number(evidence.secondEnrollmentGeneration ?? 0);
  if (rawSecondEnrollmentId && !hasCrossProviderBlock) {
    return {
      ok: false,
      code: "second_enrollment_requires_cross_provider",
      reason: "secondEnrollmentId/secondEnrollmentGeneration are only valid for crossProviderReplacement evidence; single-provider qualification binds both rounds to the primary enrollment.",
    };
  }
  const secondEnrollmentId = hasCrossProviderBlock && rawSecondEnrollmentId ? rawSecondEnrollmentId : enrollmentId;
  const secondEnrollmentGeneration = hasCrossProviderBlock && rawSecondEnrollmentId
    ? rawSecondEnrollmentGeneration
    : enrollmentGeneration;
  if (hasCrossProviderBlock && rawSecondEnrollmentId && secondEnrollmentId === enrollmentId) {
    return {
      ok: false,
      code: "cross_provider_enrollments_identical",
      reason: "crossProviderReplacement requires two DISTINCT authenticated reviewer enrollments; secondEnrollmentId equals the primary enrollmentId.",
    };
  }

  type EnrRow = {
    id?: string;
    generation?: number;
    transport?: string;
    status?: string;
    reviewerPrincipalId?: string | null;
    connectorIdentity?: string | null;
  };
  const loadEnrollment = (id: string, generation: number): EnrRow | undefined => {
    return sqlite.prepare(
      "select id, generation, transport, status, reviewer_principal_id as reviewerPrincipalId, connector_identity as connectorIdentity from external_reviewer_enrollments where id = ? limit 1",
    ).get(id) as EnrRow | undefined;
  };
  const enr = loadEnrollment(enrollmentId, enrollmentGeneration);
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
  const enr2 = secondEnrollmentId === enrollmentId
    ? enr
    : loadEnrollment(secondEnrollmentId, secondEnrollmentGeneration);
  if (secondEnrollmentId !== enrollmentId && (!enr2?.id || enr2.status !== "active" || enr2.generation !== secondEnrollmentGeneration)) {
    return {
      ok: false,
      code: "second_enrollment_not_active_or_generation_mismatch",
      reason: `Authoritative second enrollment "${secondEnrollmentId}" (gen=${secondEnrollmentGeneration}) not found or not active.`,
    };
  }
  // K20-R1: ordinary (same-installation) qualification binds both rounds to
  // the SAME transport. Cross-provider qualification may resolve to a
  // different transport ONLY when the evidence explicitly declares the two
  // trigger mechanisms interchangeable (`crossProviderReplacement.
  // round2Transport`), and each round's dispatch authority is then verified
  // against its OWN round transport.
  const rawRound2Transport = hasCrossProviderBlock
    ? String(crossProviderPrecheck?.round2Transport ?? "").trim()
    : "";
  const round2Transport = rawRound2Transport || transport;
  if (round2Transport !== transport && !["scheduled_pull", "mcp_events", "https_webhook", "email_relay"].includes(round2Transport)) {
    return {
      ok: false,
      code: "second_enrollment_transport_invalid",
      reason: `crossProviderReplacement.round2Transport "${round2Transport}" is not a valid external transport.`,
    };
  }
  if (enr2!.transport !== round2Transport) {
    return {
      ok: false,
      code: "second_enrollment_transport_mismatch",
      reason: `Second enrollment transport "${enr2!.transport}" does not match the expected round-2 transport "${round2Transport}".`,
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
    protocol?: string;
    transport?: string;
    state?: string;
    claimGeneration?: number;
    claimedByPrincipalId?: string | null;
    claimedByEnrollmentId?: string;
    claimedEnrollmentGeneration?: number;
    pickedUpAt?: string | null;
    settledAt?: string | null;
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

  // K20-001: each round is resolved and verified against its OWN enrollment
  // and generation — claim identity, inspection receipt, canonical settlement,
  // and observation principal binding are all per-round. Round 1 uses the
  // primary enrollment; round 2 uses `secondEnrollment*` (equal to the
  // primary for ordinary same-provider qualification).
  const loadRound = (invId: string, subId: string, roundEnrollmentId: string, roundEnrollmentGeneration: number, roundEnr: EnrRow, expectedVerdict: "changes_requested" | "approve") => {
    const inv = sqlite.prepare(`
      select id,
             work_session_id as workSessionId,
             route_id as routeId,
             route_epoch as routeEpoch,
             submission_id as submissionId,
             protocol,
             transport,
             state,
             claim_generation as claimGeneration,
             claimed_by_principal_id as claimedByPrincipalId,
             claimed_by_enrollment_id as claimedByEnrollmentId,
             claimed_enrollment_generation as claimedEnrollmentGeneration,
             picked_up_at as pickedUpAt,
             settled_at as settledAt,
             external_execution_id as externalExecutionId
        from reviewer_invocations
       where id = ?
       limit 1
    `).get(invId) as InvRow | undefined;
    if (
      !inv?.id
      || inv.state !== "settled"
      || inv.submissionId !== subId
      || inv.claimedByEnrollmentId !== roundEnrollmentId
      || inv.claimedEnrollmentGeneration !== roundEnrollmentGeneration
      || !inv.claimGeneration
      || inv.claimGeneration < 1
    ) {
      return {
        ok: false as const,
        code: "invocation_mismatch",
        reason: `Persisted settled invocation "${invId}" does not match submission "${subId}" and enrollment "${roundEnrollmentId}" (gen=${roundEnrollmentGeneration}).`,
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
      rec.enrollmentId !== roundEnrollmentId
      || rec.enrollmentGeneration !== roundEnrollmentGeneration
      || rec.submissionId !== subId
    ) {
      return {
        ok: false as const,
        code: "canonical_settlement_mismatch",
        reason: `Persisted settlement for "${invId}" does not match enrollment "${roundEnrollmentId}" (gen=${roundEnrollmentGeneration}) and submission "${subId}".`,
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
    `).get(inv.id, inv.claimGeneration, roundEnrollmentId, roundEnrollmentGeneration) as { id?: string } | undefined;
    if (!insp?.id) {
      return {
        ok: false as const,
        code: "inspection_receipt_missing",
        reason: `No valid server-observed packet inspection receipt found for invocation "${inv.id}" (claimGen=${inv.claimGeneration}, enrollment="${roundEnrollmentId}").`,
      };
    }

    return { ok: true as const, inv, rec, sub };
  };

  const round1 = loadRound(firstInvId, firstSubId, enrollmentId, enrollmentGeneration, enr, "changes_requested");
  if (!round1.ok) return round1;
  const round2 = loadRound(secondInvId, secondSubId, secondEnrollmentId, secondEnrollmentGeneration, enr2!, "approve");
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

  // K-WAKE-R9-005 & K-WAKE-R10-006: Strict causal continuation verification bound
  // to EXACT first-round feedback (`review_id`), confirmed delivery + consumption,
  // strict finite timestamp ordering, AND exact recipient worker binding!
  const cont = sqlite.prepare(`
    select id, status, target, delivered_at as deliveredAt, consumed_at as consumedAt, created_at as createdAt
      from continuations
     where session_id = ?
       and verdict = 'changes_requested'
       and review_id = ?
     order by created_at asc
     limit 1
  `).get(workSessionId, round1.rec.feedbackId) as
    | { id?: string; status?: string; target?: string | null; deliveredAt?: string | null; consumedAt?: string | null; createdAt?: string }
    | undefined;

  const contDeliveredMs = cont?.deliveredAt ? Date.parse(cont.deliveredAt) : NaN;
  const contConsumedMs = cont?.consumedAt ? Date.parse(cont.consumedAt) : NaN;
  const sub2CreatedMs = round2.sub.createdAt ? Date.parse(round2.sub.createdAt) : NaN;
  const settle1Ms = round1.rec.committedAt ? Date.parse(round1.rec.committedAt) : NaN;
  const settle2Ms = round2.rec.committedAt ? Date.parse(round2.rec.committedAt) : NaN;
  if (
    !cont?.id
    || (cont.status !== "completed" && cont.status !== "consumed")
    || !Number.isFinite(contDeliveredMs)
    || !Number.isFinite(contConsumedMs)
    || !Number.isFinite(sub2CreatedMs)
    || !Number.isFinite(settle1Ms)
    || !Number.isFinite(settle2Ms)
    || settle1Ms > contDeliveredMs
    || contDeliveredMs > contConsumedMs
    || contConsumedMs > sub2CreatedMs
    || sub2CreatedMs > settle2Ms
  ) {
    return {
      ok: false,
      code: "worker_continuation_not_causally_consumed",
      reason: `No confirmed delivered-and-consumed continuation with valid causal timestamps (settlement1 <= delivered <= consumed <= submission2 <= settlement2) bound to feedback "${round1.rec.feedbackId}" preceding submission "${secondSubId}" was found for work session "${workSessionId}".`,
    };
  }

  // K-WAKE-R10-006: Bind continuation recipient (`continuations.target`) to the
  // worker run that produced the second submission!
  const contTargetRunId = typeof cont.target === "string" ? cont.target.trim() : "";
  if (!contTargetRunId || !round2.sub.producerRunId || contTargetRunId !== round2.sub.producerRunId) {
    return {
      ok: false,
      code: "worker_continuation_recipient_mismatch",
      reason: `Continuation "${cont.id}" was delivered to "${contTargetRunId || "(none)"}", which does not match second submission producer run "${round2.sub.producerRunId ?? "(none)"}".`,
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
  const dispatchAttempts = (sqlite.prepare(`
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
        reason: `Incomplete worker execution identity tuple for submission "${sub.id}".`,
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
        reason: `Worker execution identity tuple for submission "${sub.id}" has no matching authoritative dispatch attempt.`,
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

  // K-WAKE-R11-006: Derive exact protocol and (for mcp_events) exact accepted
  // subscriptionId directly from the verified invocations & delivery receipts!
  const protocol1 = round1.inv.protocol?.trim() || "kontrol.review-browser-prompt.v1";
  const protocol2 = round2.inv.protocol?.trim() || "kontrol.review-browser-prompt.v1";
  if (protocol1 !== protocol2) {
    return {
      ok: false,
      code: "invocation_protocol_mismatch",
      reason: `Round 1 protocol "${protocol1}" does not match Round 2 protocol "${protocol2}".`,
    };
  }
  const executionMode: QualificationExecutionMode = options?.executionMode ?? "deployment_qualification";
  const verifiedProtocol = protocol1;
  let verifiedSubscriptionId: string | undefined;
  // K20-R1: the cross-provider round-2 subscription (when distinct).
  let verifiedSecondSubscriptionId: string | undefined;
  // K20-R3 & K20 Phase E & R21-015: per-round verified subscriptions with explicit
  // delivery lifecycle timing (sendBoundaryAt, acceptedAt, receiverObservedAt)
  // rather than relying solely on recipient-row createdAt.
  type RoundSubTiming = {
    sid: string;
    deliveryId?: string;
    eventId?: string;
    callbackGeneration?: number;
    dlvAt: string;
    sendBoundaryAt?: string;
    acceptedAt?: string;
    receiverObservedAt?: string;
    deliveryEvidenceClass?: string;
    hasExplicitDeliveryTiming?: boolean;
  };
  let roundSubscriptions: { sub1: RoundSubTiming; sub2: RoundSubTiming } | undefined;
  // K20-004: causal event-triggered pickup projection (mcp_events only).
  let eventTriggeredPickup = false;
  if (transport === "mcp_events") {
    type DlvTimingRow = {
      deliveryId?: string;
      subscriptionId?: string;
      eventId?: string | null;
      callbackGeneration?: number | null;
      sendBoundaryAt?: string | null;
      acceptedAt?: string | null;
      receiverObservedAt?: string | null;
      deliveryEvidenceClass?: string | null;
      createdAt?: string;
    };
    const isStrictQualifyingDelivery = (r: DlvTimingRow): boolean => {
      const cls = r.deliveryEvidenceClass?.trim();
      if (cls === "transport_accepted") {
        // R22-012: transport_accepted requires BOTH send_boundary_at and accepted_at.
        return Boolean(r.sendBoundaryAt?.trim() && r.acceptedAt?.trim());
      }
      if (cls === "receiver_acknowledged") {
        // R22-012: receiver_acknowledged requires an existing send attempt and authenticated receiver observation.
        return Boolean(r.sendBoundaryAt?.trim() && r.receiverObservedAt?.trim());
      }
      // operator_reconciled, missing/unknown class, and send-boundary-only rows NEVER qualify in strict mode.
      return false;
    };
    const toRoundSubTiming = (sid: string, r: DlvTimingRow): RoundSubTiming => {
      // Explicit delivery lifecycle timestamps take precedence over createdAt.
      // For causal trigger ordering against asynchronous execution start, prefer
      // receiverObservedAt -> sendBoundaryAt -> acceptedAt -> legacy createdAt.
      const hasExplicitDeliveryTiming = Boolean(
        r.receiverObservedAt?.trim()
        || r.sendBoundaryAt?.trim()
        || r.acceptedAt?.trim(),
      );
      const effectiveDlvAt =
        r.receiverObservedAt?.trim()
        || r.sendBoundaryAt?.trim()
        || r.acceptedAt?.trim()
        || (executionMode === "deployment_qualification" ? "" : (r.createdAt || ""));
      return {
        sid,
        ...(r.deliveryId?.trim() ? { deliveryId: r.deliveryId.trim() } : {}),
        ...(r.eventId?.trim() ? { eventId: r.eventId.trim() } : {}),
        ...(typeof r.callbackGeneration === "number" ? { callbackGeneration: r.callbackGeneration } : {}),
        dlvAt: effectiveDlvAt,
        ...(r.sendBoundaryAt?.trim() ? { sendBoundaryAt: r.sendBoundaryAt.trim() } : {}),
        ...(r.acceptedAt?.trim() ? { acceptedAt: r.acceptedAt.trim() } : {}),
        ...(r.receiverObservedAt?.trim() ? { receiverObservedAt: r.receiverObservedAt.trim() } : {}),
        ...(r.deliveryEvidenceClass?.trim() ? { deliveryEvidenceClass: r.deliveryEvidenceClass.trim() } : {}),
        hasExplicitDeliveryTiming,
      };
    };
    const queryAcceptedDeliveries = (invId: string): DlvTimingRow[] => {
      const rows = (sqlite.prepare(`
        select id as deliveryId,
               subscription_id as subscriptionId,
               event_id as eventId,
               callback_generation as callbackGeneration,
               send_boundary_at as sendBoundaryAt,
               accepted_at as acceptedAt,
               receiver_observed_at as receiverObservedAt,
               delivery_evidence_class as deliveryEvidenceClass,
               created_at as createdAt
          from reviewer_event_deliveries
         where invocation_id = ? and state = 'accepted'
      `).all?.(invId) ?? []) as DlvTimingRow[];
      if (executionMode === "deployment_qualification") {
        return rows.filter(isStrictQualifyingDelivery);
      }
      return rows;
    };

    // R22-011 & R23-005: When independent execution observations are present, use
    // their recorded (subscriptionId, eventId, callbackGeneration, deliveryId)
    // to select the exact causal delivery even when multiple healthy sibling
    // subscribers also accepted the event.
    const earlyOriginEv = evidence.executionOriginEvidence as Record<string, unknown> | undefined;
    const earlyObsIds = Array.isArray(earlyOriginEv?.observationReceiptIds)
      ? (earlyOriginEv.observationReceiptIds as unknown[]).map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean)
      : [];
    const lookupObservedSelector = (
      obsId: string | undefined,
      invId: string,
    ): { sid?: string; eventId?: string; callbackGeneration?: number; deliveryId?: string; deliveryAttemptId?: string } => {
      if (!obsId) return {};
      const row = sqlite.prepare(`
        select subscription_id as sid,
               event_id as eventId,
               callback_generation as callbackGeneration,
               delivery_id as deliveryId,
               delivery_attempt_id as deliveryAttemptId
          from external_execution_observations
         where id = ? and invocation_id = ?
         limit 1
      `).get(obsId, invId) as {
        sid?: string | null;
        eventId?: string | null;
        callbackGeneration?: number | null;
        deliveryId?: string | null;
        deliveryAttemptId?: string | null;
      } | undefined;
      return {
        ...(row?.sid?.trim() ? { sid: row.sid.trim() } : {}),
        ...(row?.eventId?.trim() ? { eventId: row.eventId.trim() } : {}),
        ...(typeof row?.callbackGeneration === "number" ? { callbackGeneration: row.callbackGeneration } : {}),
        ...(row?.deliveryId?.trim() ? { deliveryId: row.deliveryId.trim() } : {}),
        ...(row?.deliveryAttemptId?.trim() ? { deliveryAttemptId: row.deliveryAttemptId.trim() } : {}),
      };
    };
    const obsSel1 = lookupObservedSelector(earlyObsIds[0], firstInvId);
    const obsSel2 = lookupObservedSelector(earlyObsIds[1], secondInvId);

    const loadRoundSubscription = (
      invId: string,
      roundEnrollmentId: string,
      selector?: { sid?: string; eventId?: string; callbackGeneration?: number; deliveryId?: string },
    ): RoundSubTiming => {
      const dlvRows = queryAcceptedDeliveries(invId);
      const subs = new Map<string, DlvTimingRow>();
      for (const r of dlvRows) {
        const sid = r.subscriptionId?.trim();
        if (!sid) continue;
        if (selector?.eventId && r.eventId?.trim() && r.eventId.trim() !== selector.eventId) continue;
        if (selector?.deliveryId && r.deliveryId?.trim() && r.deliveryId.trim() !== selector.deliveryId) continue;
        if (selector?.callbackGeneration !== undefined && typeof r.callbackGeneration === "number" && r.callbackGeneration !== selector.callbackGeneration) continue;
        if (!subs.has(sid)) subs.set(sid, r);
      }
      let chosenSid = "";
      let chosenRow: DlvTimingRow | undefined;
      if (selector?.sid) {
        chosenRow = subs.get(selector.sid);
        chosenSid = chosenRow ? selector.sid : "";
      } else if (subs.size === 1) {
        const [sid, row] = [...subs.entries()][0]!;
        chosenSid = sid;
        chosenRow = row;
      }
      if (!chosenSid || !chosenRow) {
        return { sid: "", dlvAt: "" };
      }
      // The subscription must belong to THIS round's enrollment.
      const subRow = sqlite.prepare(
        "select id from reviewer_event_subscriptions where id = ? and enrollment_id = ? limit 1",
      ).get(chosenSid, roundEnrollmentId) as { id?: string } | undefined;
      if (!subRow?.id) return { sid: "", dlvAt: "" };
      return toRoundSubTiming(chosenSid, chosenRow);
    };
    const verifySubscriptionRevision = (sid: string, dlvAt: string, roundEnrollmentId: string): boolean => {
      // K-WAKE-R12-006: active, verified prior to the accepted delivery, and
      // unmodified since verification (updated_at === verified_at).
      const subRow = sqlite.prepare(`
        select id, status, verified_at as verifiedAt, updated_at as updatedAt
          from reviewer_event_subscriptions
         where id = ? and enrollment_id = ?
         limit 1
      `).get(sid, roundEnrollmentId) as {
        id?: string;
        status?: string;
        verifiedAt?: string | null;
        updatedAt?: string | null;
      } | undefined;
      const subVerMs = Date.parse(subRow?.verifiedAt ?? "");
      const dlvMs = Date.parse(dlvAt);
      return Boolean(
        subRow?.id
        && subRow.status === "active"
        && subRow.verifiedAt
        && Number.isFinite(subVerMs)
        && subRow.updatedAt === subRow.verifiedAt
        && (!Number.isFinite(dlvMs) || subVerMs <= dlvMs),
      );
    };
    let sub1: RoundSubTiming;
    let sub2: RoundSubTiming;
    if (hasCrossProviderBlock && secondEnrollmentId !== enrollmentId) {
      sub1 = loadRoundSubscription(firstInvId, enrollmentId, obsSel1);
      sub2 = loadRoundSubscription(secondInvId, secondEnrollmentId, obsSel2);
      if (!sub1.sid || !sub2.sid) {
        return {
          ok: false,
          code: "mcp_events_subscription_unverified",
          reason: "Cross-provider MCP Events qualification requires an accepted delivery subscription per round bound to that round's enrollment (selected by execution observation when multiple healthy subscribers exist).",
        };
      }
      if (!verifySubscriptionRevision(sub1.sid, sub1.dlvAt, enrollmentId)
        || !verifySubscriptionRevision(sub2.sid, sub2.dlvAt, secondEnrollmentId)) {
        return {
          ok: false,
          code: "mcp_events_subscription_revision_mismatch",
          reason: `Cross-provider MCP Events subscriptions ("${sub1.sid}", "${sub2.sid}") must be active, verified before their deliveries, and unmodified since verification.`,
        };
      }
      verifiedSubscriptionId = sub1.sid;
      verifiedSecondSubscriptionId = sub2.sid;
    } else {
      const dlvRows1 = queryAcceptedDeliveries(firstInvId);
      const dlvRows2 = queryAcceptedDeliveries(secondInvId);
      const subs1 = new Map<string, DlvTimingRow>();
      for (const r of dlvRows1) {
        const sid = r.subscriptionId?.trim();
        if (sid && !subs1.has(sid)) subs1.set(sid, r);
      }
      const sharedEntries: Array<{ sid: string; timing1: RoundSubTiming; timing2: RoundSubTiming }> = [];
      const seenShared = new Set<string>();
      for (const r of dlvRows2) {
        const sid = r.subscriptionId?.trim();
        if (sid && subs1.has(sid) && !seenShared.has(sid)) {
          seenShared.add(sid);
          sharedEntries.push({
            sid,
            timing1: toRoundSubTiming(sid, subs1.get(sid)!),
            timing2: toRoundSubTiming(sid, r),
          });
        }
      }
      let chosen: { sid: string; timing1: RoundSubTiming; timing2: RoundSubTiming } | undefined;
      if (obsSel1.sid && obsSel2.sid && obsSel1.sid === obsSel2.sid) {
        chosen = sharedEntries.find((e) => e.sid === obsSel1.sid);
      } else if (sharedEntries.length === 1) {
        chosen = sharedEntries[0];
      }
      if (!chosen) {
        return {
          ok: false,
          code: "mcp_events_subscription_unverified",
          reason: `MCP Events qualification requires one causal accepted subscription across both rounds (found ${sharedEntries.length} shared accepted subscriptions; when multiple healthy subscribers exist, execution observations must identify the causal subscriptionId).`,
        };
      }
      if (!verifySubscriptionRevision(chosen.sid, chosen.timing1.dlvAt, enrollmentId)) {
        return {
          ok: false,
          code: "mcp_events_subscription_revision_mismatch",
          reason: `MCP Events subscription "${chosen.sid}" revision changed or was not verified prior to both accepted deliveries.`,
        };
      }
      sub1 = chosen.timing1;
      sub2 = chosen.timing2;
      verifiedSubscriptionId = chosen.sid;
    }

    // K20-004/K20-R3: establish the CAUSAL chain for event-triggered pickup —
    // an accepted event delivery on each round's OWN verified subscription
    // must PRECEDE the invocation's authenticated claim (picked_up_at).
    // Configured invocation mode alone never proves an event actually
    // triggered the pickup.
    {
      const deliveryMs1 = Date.parse(sub1.dlvAt);
      const deliveryMs2 = Date.parse(sub2.dlvAt);
      const claimMs1 = Date.parse(round1.inv.pickedUpAt ?? "");
      const claimMs2 = Date.parse(round2.inv.pickedUpAt ?? "");
      const causal =
        Number.isFinite(deliveryMs1) && Number.isFinite(deliveryMs2)
        && Number.isFinite(claimMs1) && Number.isFinite(claimMs2)
        && deliveryMs1 <= claimMs1
        && deliveryMs2 <= claimMs2;
      if (!causal) {
        return {
          ok: false,
          code: "event_triggered_pickup_unverified",
          reason: `MCP Events qualification requires accepted event deliveries on the verified subscriptions ("${sub1.sid}", "${sub2.sid}") to PRECEDE each round's authenticated claim (delivery1<=claim1, delivery2<=claim2); the persisted timestamps do not establish that an event actually triggered the pickup.`,
        };
      }
      eventTriggeredPickup = true;
    }
    roundSubscriptions = { sub1, sub2 };
  }

  // K18-020/K19-010: verification SCENARIO selection. A receipt carrying
  // `crossProviderReplacement` proves provider INTERCHANGEABILITY: the two
  // rounds were claimed/settled by two DISTINCT installations under an
  // authorized replacement transaction. Same-installation identity binding
  // applies otherwise.
  const crossProvider = evidence.crossProviderReplacement as Record<string, unknown> | undefined;
  const isCrossProviderScenario = Boolean(
    crossProvider
    && typeof crossProvider === "object"
    && typeof crossProvider.replacementTransactionId === "string"
    && crossProvider.replacementTransactionId.trim().length > 0,
  );

  // K20-001: the authorized replacement transaction binding applies to EVERY
  // transport — for scheduled_pull the enrollment identity IS the
  // installation, but the provider replacement itself must still be
  // durably owner-authorized and bound to the exact route/epoch.
  if (isCrossProviderScenario) {
    const replacementTxIdPre = String(crossProvider?.replacementTransactionId ?? "").trim();
    const takeoverPre = sqlite.prepare(`
      select id, route_id as routeId, superseded_route_epoch as supersededEpoch, invocation_id as invocationId, disposition
        from review_route_takeovers
       where id = ? limit 1
    `).get(replacementTxIdPre) as { id?: string; routeId?: string; supersededEpoch?: number; invocationId?: string; disposition?: string } | undefined;
    if (!takeoverPre?.id) {
      return {
        ok: false,
        code: "cross_provider_replacement_unauthorized",
        reason: `crossProviderReplacement.replacementTransactionId "${replacementTxIdPre}" has no durable review_route_takeovers record; provider replacement was not owner-authorized.`,
      };
    }
    if (!takeoverPre.disposition || takeoverPre.disposition.trim().length === 0) {
      return {
        ok: false,
        code: "cross_provider_replacement_disposition_missing",
        reason: `replacement transaction "${replacementTxIdPre}" has no recorded operator disposition.`,
      };
    }
    if (takeoverPre.routeId !== routeId) {
      return {
        ok: false,
        code: "cross_provider_replacement_route_mismatch",
        reason: `replacement transaction "${replacementTxIdPre}" authorizes route "${takeoverPre.routeId}", not the qualified route "${routeId}".`,
      };
    }
    if (typeof takeoverPre.supersededEpoch === "number" && typeof round1.inv.routeEpoch === "number"
      && takeoverPre.supersededEpoch !== round1.inv.routeEpoch) {
      return {
        ok: false,
        code: "cross_provider_replacement_epoch_mismatch",
        reason: `replacement transaction "${replacementTxIdPre}" superseded route epoch ${takeoverPre.supersededEpoch}, but the first-round invocation ran at epoch ${round1.inv.routeEpoch}.`,
      };
    }
    const takeoverInvocationPre = sqlite.prepare(
      "select id from reviewer_invocations where id = ? and route_id = ? and route_epoch = ? limit 1",
    ).get(takeoverPre.invocationId, takeoverPre.routeId, takeoverPre.supersededEpoch) as { id?: string } | undefined;
    if (!takeoverInvocationPre?.id) {
      return {
        ok: false,
        code: "cross_provider_replacement_invocation_mismatch",
        reason: `replacement transaction "${replacementTxIdPre}" dispositioned invocation "${takeoverPre.invocationId}", which does not exist on route "${takeoverPre.routeId}" at epoch ${takeoverPre.supersededEpoch}.`,
      };
    }
  }

  // K18-020: EVERY INSTALLED transport's receipt binds the exact provider
  // installation — the accepted dispatch attempts' authority identity
  // (transportConfigId, transportConfigRevision, credentialRefId,
  // credentialGeneration, and the config's providerAdapterId) must match
  // across both rounds. A generic external reviewer receipt must never
  // qualify a different provider adapter or configuration. scheduled_pull
  // has no dispatch attempts: its installation identity IS the enrollment
  // (verified above), so this binding applies only to installed transports.
  if (transport !== "scheduled_pull") {
    type AttemptIdentityRow = {
      transportConfigId?: string | null;
      transportConfigRevision?: string | null;
      credentialRefId?: string | null;
      credentialGeneration?: number | null;
      providerAdapterId?: string | null;
    };
    const loadAcceptedAttemptIdentity = (inv: InvRow): AttemptIdentityRow | undefined => {
      const row = sqlite.prepare(`
        select a.transport_config_id as transportConfigId,
               a.transport_config_revision as transportConfigRevision,
               a.credential_ref_id as credentialRefId,
               a.credential_generation as credentialGeneration,
               a.authority_snapshot_json as authoritySnapshotJson,
               a.authority_snapshot_sha256 as authoritySnapshotSha256,
               c.provider_adapter_id as providerAdapterId
          from reviewer_dispatch_attempts a
          left join reviewer_transport_configs c on c.id = a.transport_config_id
         where a.invocation_id = ?
           and a.transport = ?
           and a.state = 'accepted'
         order by a.attempt_number desc
         limit 1
      `).get(inv.id, inv.id === firstInvId ? transport : round2Transport) as (AttemptIdentityRow & { authoritySnapshotJson?: string | null; authoritySnapshotSha256?: string | null }) | undefined;
      if (!row) return undefined;
      // K19-011: the IMMUTABLE authority snapshot is the authoritative adapter
      // identity — the live config join is only a legacy fallback. Subsequent
      // configuration changes must not reinterpret historical receipts.
      if (row.authoritySnapshotJson && row.authoritySnapshotSha256) {
        const computed = createHash("sha256").update(row.authoritySnapshotJson).digest("hex");
        if (computed === row.authoritySnapshotSha256) {
          try {
            const snap = JSON.parse(row.authoritySnapshotJson) as { providerAdapterId?: string };
            if (typeof snap.providerAdapterId === "string" && snap.providerAdapterId.trim()) {
              return { ...row, providerAdapterId: snap.providerAdapterId };
            }
          } catch { /* corrupt snapshot falls back to config join */ }
        }
      }
      return row;
    };
    const id1 = loadAcceptedAttemptIdentity(round1.inv);
    const id2 = loadAcceptedAttemptIdentity(round2.inv);
    if (!id1 || !id2) {
      return {
        ok: false,
        code: "provider_installation_binding_unverified",
        reason: `external_reviewer_round_trip requires an accepted dispatch attempt with transport/credential authority identity for BOTH rounds (transport=${transport}).`,
      };
    }
    if (isCrossProviderScenario) {
      // K19-010: cross-provider verification — the installations MUST differ
      // (adapter or transport config), each round's dispatch authority must be
      // internally complete, and the authorized replacement transaction must
      // exist durably in review_route_takeovers.
      const distinct = id1.providerAdapterId !== id2.providerAdapterId
        || id1.transportConfigId !== id2.transportConfigId;
      if (!distinct) {
        return {
          ok: false,
          code: "cross_provider_installations_identical",
          reason: "crossProviderReplacement requires two DISTINCT provider installations (different adapter or transport config); both rounds resolved to the same installation.",
        };
      }
      const replacementTxId = String(crossProvider?.replacementTransactionId ?? "").trim();
      const takeover = sqlite.prepare(`
        select id, route_id as routeId, superseded_route_epoch as supersededEpoch, invocation_id as invocationId, disposition
          from review_route_takeovers
         where id = ? limit 1
      `).get(replacementTxId) as { id?: string; routeId?: string; supersededEpoch?: number; invocationId?: string; disposition?: string } | undefined;
      if (!takeover?.id) {
        return {
          ok: false,
          code: "cross_provider_replacement_unauthorized",
          reason: `crossProviderReplacement.replacementTransactionId "${replacementTxId}" has no durable review_route_takeovers record; provider replacement was not owner-authorized.`,
        };
      }
      if (!takeover.disposition || takeover.disposition.trim().length === 0) {
        return {
          ok: false,
          code: "cross_provider_replacement_disposition_missing",
          reason: `replacement transaction "${replacementTxId}" has no recorded operator disposition.`,
        };
      }
      // K20-001: the replacement transaction must bind the EXACT affected
      // route and the superseded epoch — a takeover record from a different
      // route never authorizes this invocation's replacement. The takeover's
      // dispositioned invocation must have actually run on that route at that
      // epoch (it may be a later in-flight round invocation, not necessarily
      // the settled first round).
      if (takeover.routeId !== routeId) {
        return {
          ok: false,
          code: "cross_provider_replacement_route_mismatch",
          reason: `replacement transaction "${replacementTxId}" authorizes route "${takeover.routeId}", not the qualified route "${routeId}".`,
        };
      }
      if (typeof takeover.supersededEpoch === "number" && typeof round1.inv.routeEpoch === "number"
        && takeover.supersededEpoch !== round1.inv.routeEpoch) {
        return {
          ok: false,
          code: "cross_provider_replacement_epoch_mismatch",
          reason: `replacement transaction "${replacementTxId}" superseded route epoch ${takeover.supersededEpoch}, but the first-round invocation ran at epoch ${round1.inv.routeEpoch}.`,
        };
      }
      const takeoverInvocation = sqlite.prepare(
        "select id from reviewer_invocations where id = ? and route_id = ? and route_epoch = ? limit 1",
      ).get(takeover.invocationId, takeover.routeId, takeover.supersededEpoch) as { id?: string } | undefined;
      if (!takeoverInvocation?.id) {
        return {
          ok: false,
          code: "cross_provider_replacement_invocation_mismatch",
          reason: `replacement transaction "${replacementTxId}" dispositioned invocation "${takeover.invocationId}", which does not exist on route "${takeover.routeId}" at epoch ${takeover.supersededEpoch}.`,
        };
      }
      // Both installations must be attributed for adapter-backed transports.
      // email_relay does not use provider adapters (K19-012) — its
      // installation identity is its durable relay configuration.
      if (transport === "https_webhook") {
        if (!id1.providerAdapterId || !id2.providerAdapterId) {
          return {
            ok: false,
            code: "provider_installation_binding_unverified",
            reason: "Cross-provider qualification requires providerAdapterId on BOTH rounds' accepted dispatch attempts.",
          };
        }
      }
    } else {
      const identityMatches = id1.transportConfigId === id2.transportConfigId
        && id1.transportConfigRevision === id2.transportConfigRevision
        && id1.credentialRefId === id2.credentialRefId
        && id1.credentialGeneration === id2.credentialGeneration
        && id1.providerAdapterId === id2.providerAdapterId;
      if (!identityMatches) {
        return {
          ok: false,
          code: "provider_installation_binding_mismatch",
          reason: "Round 1 and Round 2 dispatch authority identity differs (transportConfig/credential/providerAdapter); a receipt may only qualify one exact provider installation.",
        };
      }
      // For adapter-backed transports (https_webhook) the installation MUST be
      // attributed to a provider adapter. email_relay's identity IS its durable
      // relay configuration (delivery profile + recipient binding, verified by
      // the transport config registry) — it does not use provider adapters, and
      // manufacturing one for it would be a fabricated identity (K19-012).
      // mcp_events installations are subscription-bound and already verified
      // above (exact subscription, revision immutability, enrollment binding).
      if (transport === "https_webhook") {
        if (!id1.providerAdapterId) {
          return {
            ok: false,
            code: "provider_installation_binding_unverified",
            reason: "Accepted dispatch attempt's transport configuration lacks providerAdapterId; refusing an unattributed provider installation receipt.",
          };
        }
      }
    }
  }

  // K-WAKE-R12-007 & K-WAKE-R13-005: For HTTPS webhook qualification, consume and
  // verify the COMPLETE persisted durable `reviewer_dispatch_attempts` authority
  // snapshot (including `transportConfigRevision`, invocationId, enrollmentId,
  // enrollmentGeneration, routeEpoch, transportConfigId, credentialRefId, and
  // credentialGeneration) for BOTH rounds!
  let verifiedTransportConfigId: string | undefined;
  let verifiedTransportConfigRevision: string | undefined;
  let verifiedCredentialRefId: string | undefined;
  let verifiedCredentialGeneration: number | undefined;
  if (transport === "https_webhook" || round2Transport === "https_webhook") {
    type WebhookAttemptRow = {
      id?: string;
      enrollmentGeneration?: number | null;
      routeEpoch?: number | null;
      transportConfigId?: string | null;
      transportConfigRevision?: string | null;
      credentialRefId?: string | null;
      credentialGeneration?: number | null;
      authoritySnapshotJson?: string | null;
      authoritySnapshotSha256?: string | null;
    };
    // K20-001: each round's authority snapshot must bind ITS OWN enrollment
    // and generation. The snapshot equality requirements (invocationId,
    // enrollmentId, enrollmentGeneration, routeEpoch, transportConfigId,
    // transportConfigRevision, credentialRefId, credentialGeneration) are
    // verified against the per-round enrollment; the two rounds must each be
    // internally complete and consistent. Cross-provider qualification may
    // resolve to different transport configs; single-provider keeps the
    // strict same-installation equality below.
    const loadAcceptedWebhookAttempt = (inv: InvRow, roundEnrollmentId: string, roundEnrollmentGeneration: number): WebhookAttemptRow | undefined => {
      const roundTransport = inv.id === firstInvId ? transport : round2Transport;
      const row = sqlite.prepare(`
        select id,
               enrollment_generation as enrollmentGeneration,
               route_epoch as routeEpoch,
               transport_config_id as transportConfigId,
               transport_config_revision as transportConfigRevision,
               credential_ref_id as credentialRefId,
               credential_generation as credentialGeneration,
               authority_snapshot_json as authoritySnapshotJson,
               authority_snapshot_sha256 as authoritySnapshotSha256
          from reviewer_dispatch_attempts
         where invocation_id = ?
           and transport = ?
           and state = 'accepted'
         order by attempt_number desc
         limit 1
      `).get(inv.id, roundTransport) as WebhookAttemptRow | undefined;
      if (
        !row?.id
        || !row.authoritySnapshotJson
        || !row.authoritySnapshotSha256
        || !row.transportConfigId
        || !row.transportConfigRevision
        || !row.credentialRefId
        || typeof row.credentialGeneration !== "number"
      ) {
        return undefined;
      }
      const computedSha = createHash("sha256").update(row.authoritySnapshotJson).digest("hex");
      if (computedSha !== row.authoritySnapshotSha256) return undefined;
      if (row.enrollmentGeneration !== roundEnrollmentGeneration) return undefined;
      if (row.routeEpoch !== inv.routeEpoch) return undefined;
      let snap: Record<string, unknown>;
      try {
        const parsed = JSON.parse(row.authoritySnapshotJson) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
        snap = parsed as Record<string, unknown>;
      } catch {
        return undefined;
      }
      if (
        snap.invocationId !== inv.id
        || snap.enrollmentId !== roundEnrollmentId
        || snap.enrollmentGeneration !== roundEnrollmentGeneration
        || snap.routeEpoch !== inv.routeEpoch
        || snap.transportConfigId !== row.transportConfigId
        || snap.transportConfigRevision !== row.transportConfigRevision
        || snap.credentialRefId !== row.credentialRefId
        || snap.credentialGeneration !== row.credentialGeneration
      ) {
        return undefined;
      }
      return row;
    };
    const wh1 = loadAcceptedWebhookAttempt(round1.inv, enrollmentId, enrollmentGeneration);
    const wh2 = loadAcceptedWebhookAttempt(round2.inv, secondEnrollmentId, secondEnrollmentGeneration);
    if (!wh1 || !wh2) {
      return {
        ok: false,
        code: "webhook_dispatch_authority_unverified",
        reason: "HTTPS webhook qualification requires a complete, hash-verified accepted dispatch authority snapshot for BOTH rounds, each bound to its own enrollment and generation.",
      };
    }
    const sameInstallation = wh1.transportConfigId === wh2.transportConfigId
      && wh1.transportConfigRevision === wh2.transportConfigRevision
      && wh1.credentialRefId === wh2.credentialRefId
      && wh1.credentialGeneration === wh2.credentialGeneration;
    // Cross-provider rounds may resolve to distinct installations; single-
    // provider qualification keeps the strict same-installation binding.
    if (!isCrossProviderScenario && !sameInstallation) {
      return {
        ok: false,
        code: "webhook_dispatch_authority_unverified",
        reason: "HTTPS webhook qualification requires matching transportConfigId, transportConfigRevision, credentialRefId, and credentialGeneration across both rounds.",
      };
    }
    verifiedTransportConfigId = wh1.transportConfigId!;
    verifiedTransportConfigRevision = wh1.transportConfigRevision!;
    verifiedCredentialRefId = wh1.credentialRefId!;
    verifiedCredentialGeneration = wh1.credentialGeneration!;
  }

  // K-WAKE-R10-001..003 & K-WAKE-R11-003..005: Resolve authoritative observation
  // receipts from `external_execution_observations` bound to complete schema-153
  // identity (deploymentId, candidateContentSha256, principal, connector,
  // claimGeneration, canonical claim timestamp) and active qualification window!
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
      protocol: verifiedProtocol,
      ...(verifiedSubscriptionId ? { subscriptionId: verifiedSubscriptionId } : {}),
      ...(eventTriggeredPickup ? { eventTriggeredPickup: true } : {}),
      executionOriginStatus: "unverified",
      evidenceStage: hasProviderId ? "external_execution_identified" : "canonical_settlement_observed",
      observationReceiptIds: [],
    };
  }

  type ObsRow = {
    id?: string;
    qualificationWindowId?: string;
    buildId?: string;
    deploymentId?: string | null;
    candidateContentSha256?: string | null;
    enrollmentId?: string;
    enrollmentGeneration?: number;
    invocationId?: string;
    claimGeneration?: number | null;
    authenticatedPrincipalId?: string | null;
    connectorIdentity?: string | null;
    authenticatedObserverId?: string;
    observedExecutionStartedAt?: string;
    observedInvocationClaimedAt?: string;
    observationKind?: string;
    evidenceStage?: string;
  };
  const loadObs = (obsId: string, expectedInv: InvRow, expectedSettlement: SettlementRow, roundEnrollmentId: string, roundEnrollmentGeneration: number, roundEnr: EnrRow): ObsRow | undefined => {
    const row = sqlite.prepare(`
      select id,
             qualification_window_id as qualificationWindowId,
             build_id as buildId,
             deployment_id as deploymentId,
             candidate_content_sha256 as candidateContentSha256,
             enrollment_id as enrollmentId,
             enrollment_generation as enrollmentGeneration,
             invocation_id as invocationId,
             claim_generation as claimGeneration,
             authenticated_principal_id as authenticatedPrincipalId,
             connector_identity as connectorIdentity,
             authenticated_observer_id as authenticatedObserverId,
             observed_execution_started_at as observedExecutionStartedAt,
             observed_invocation_claimed_at as observedInvocationClaimedAt,
             observation_kind as observationKind,
             evidence_stage as evidenceStage
        from external_execution_observations
       where id = ?
       limit 1
    `).get(obsId) as ObsRow | undefined;
    if (
      !row?.id
      || row.invocationId !== expectedInv.id
      || row.enrollmentId !== roundEnrollmentId
      || row.enrollmentGeneration !== roundEnrollmentGeneration
      // K-WAKE-R10-003: Exact claimGeneration MUST match the settled claim!
      || row.claimGeneration !== expectedInv.claimGeneration
      || !row.authenticatedObserverId
      || !row.qualificationWindowId
      || !row.buildId
    ) {
      return undefined;
    }
    if (options?.expectedBuildId && row.buildId !== options.expectedBuildId) {
      return undefined;
    }
    // K-WAKE-R11-004: Verify persisted principal & connector identity against
    // the round's OWN enrollment (K20-001 per-round authority).
    const expectedPrincipal = expectedInv.claimedByPrincipalId ?? roundEnr.reviewerPrincipalId ?? undefined;
    if (expectedPrincipal && row.authenticatedPrincipalId !== expectedPrincipal) {
      return undefined;
    }
    if (roundEnr.connectorIdentity && row.connectorIdentity !== roundEnr.connectorIdentity) {
      return undefined;
    }
    if (row.observationKind !== "provider_attested" && row.observationKind !== "operator_controlled") {
      return undefined;
    }
    // K-WAKE-R11-005: Verify canonical invocation claim timestamp (`picked_up_at`)
    // and strict ordering: started <= actualClaim <= settlement!
    const actualClaimIso = expectedInv.pickedUpAt ?? "";
    const actualClaimMs = Date.parse(actualClaimIso);
    const sMs = Date.parse(row.observedExecutionStartedAt ?? "");
    const cMs = Date.parse(row.observedInvocationClaimedAt ?? "");
    const settledMs = Date.parse(expectedSettlement.committedAt ?? "");
    if (
      !Number.isFinite(actualClaimMs)
      || !Number.isFinite(sMs)
      || !Number.isFinite(cMs)
      || !Number.isFinite(settledMs)
      || row.observedInvocationClaimedAt !== actualClaimIso
      || sMs > actualClaimMs
      || actualClaimMs > settledMs
    ) {
      return undefined;
    }
    return row;
  };

  // K20-R3: causal event-correlation — for MCP Events, the accepted event
  // delivery on the round's OWN verified subscription must PRECEDE the
  // external execution observation of that round (delivery <= observed
  // start). Temporal ordering between delivery and claim alone (checked
  // below) does not prove the event initiated the execution; the delivery
  // must also precede the independently recorded observation of the
  // execution starting. Existing observation infrastructure only — no new
  // evidence subsystem.
  if (transport === "mcp_events" && roundSubscriptions) {
    const { sub1, sub2 } = roundSubscriptions;
    // R23-006: Bounded clock-skew tolerance (5s) for independently observed
    // receiver timestamps vs Kontrol's local send boundary.
    const MAX_RECEIVER_CLOCK_SKEW_MS = 5_000;
    const correlate = (roundSub: typeof sub1, inv: InvRow, obsId: string | undefined): boolean => {
      if (!obsId || !roundSub.dlvAt) return false;
      const obsRow = sqlite.prepare(`
        select observed_execution_started_at as observedExecutionStartedAt,
               event_id as eventId,
               subscription_id as subscriptionId,
               callback_generation as callbackGeneration,
               delivery_id as deliveryId,
               delivery_attempt_id as deliveryAttemptId,
               receiver_observed_at as receiverObservedAt
          from external_execution_observations
         where id = ? and invocation_id = ?
         limit 1
      `).get(obsId, inv.id) as {
        observedExecutionStartedAt?: string | null;
        eventId?: string | null;
        subscriptionId?: string | null;
        callbackGeneration?: number | null;
        deliveryId?: string | null;
        deliveryAttemptId?: string | null;
        receiverObservedAt?: string | null;
      } | undefined;
      if (!obsRow) return false;
      // R21-015: In strict deployment_qualification mode, BOTH subscriptionId
      // and eventId MUST be explicitly present and match the exact round
      // delivery, and explicit post-boundary delivery timing is required
      // (no legacy created_at-only fallback).
      if (executionMode === "deployment_qualification") {
        if (!obsRow.subscriptionId?.trim() || obsRow.subscriptionId.trim() !== roundSub.sid) {
          return false;
        }
        if (!obsRow.eventId?.trim() || !roundSub.eventId || obsRow.eventId.trim() !== roundSub.eventId) {
          return false;
        }
        if (!roundSub.hasExplicitDeliveryTiming && !obsRow.receiverObservedAt?.trim()) {
          return false;
        }
      } else {
        if (obsRow.subscriptionId?.trim() && obsRow.subscriptionId.trim() !== roundSub.sid) {
          return false;
        }
        if (obsRow.eventId?.trim() && roundSub.eventId && obsRow.eventId.trim() !== roundSub.eventId) {
          return false;
        }
      }

      // R23-005: Bind observation to immutable historical delivery & attempt
      // provenance (callback_generation, delivery_id, delivery_attempt_id).
      // Historical events delivered to callback generation A must NEVER become
      // evidence that callback generation B executed the reviewer.
      if (
        typeof obsRow.callbackGeneration === "number"
        && typeof roundSub.callbackGeneration === "number"
        && obsRow.callbackGeneration !== roundSub.callbackGeneration
      ) {
        return false;
      }
      if (obsRow.deliveryId?.trim() && roundSub.deliveryId && obsRow.deliveryId.trim() !== roundSub.deliveryId) {
        return false;
      }
      if (obsRow.deliveryAttemptId?.trim()) {
        const attRow = sqlite.prepare(`
          select id,
                 delivery_id as deliveryId,
                 invocation_id as invocationId,
                 subscription_id as subscriptionId,
                 event_id as eventId,
                 state,
                 callback_generation as callbackGeneration
            from reviewer_event_delivery_attempts
           where id = ?
           limit 1
        `).get(obsRow.deliveryAttemptId.trim()) as {
          id?: string;
          deliveryId?: string;
          invocationId?: string;
          subscriptionId?: string;
          eventId?: string;
          state?: string;
          callbackGeneration?: number | null;
        } | undefined;
        if (
          !attRow?.id
          || attRow.state !== "accepted"
          || attRow.invocationId !== inv.id
          || attRow.subscriptionId !== roundSub.sid
          || (roundSub.eventId && attRow.eventId !== roundSub.eventId)
          || (roundSub.deliveryId && attRow.deliveryId !== roundSub.deliveryId)
          || (typeof roundSub.callbackGeneration === "number" && attRow.callbackGeneration !== roundSub.callbackGeneration)
          || (typeof obsRow.callbackGeneration === "number" && attRow.callbackGeneration !== obsRow.callbackGeneration)
        ) {
          return false;
        }
      } else if (roundSub.deliveryId && typeof roundSub.callbackGeneration === "number") {
        // When immutable attempt history exists for this delivery, confirm at least
        // one accepted attempt matches the exact callback_generation (do not rely
        // solely on mutable current subscription configuration).
        const histAttempts = (sqlite.prepare(`
          select callback_generation as callbackGeneration, state
            from reviewer_event_delivery_attempts
           where delivery_id = ?
        `).all?.(roundSub.deliveryId) ?? []) as Array<{ callbackGeneration?: number | null; state?: string }>;
        if (histAttempts.length > 0) {
          const matchingAccepted = histAttempts.some(
            (a) => a.state === "accepted" && a.callbackGeneration === roundSub.callbackGeneration,
          );
          if (!matchingAccepted) return false;
        }
      }

      // R23-006: Explicit timestamp ordering validation across distinct evidence
      // classes (send boundary vs receiver acknowledgement / operator observation).
      // Independently observed event reception cannot precede Kontrol's send
      // boundary beyond the bounded clock-skew policy.
      const sendBoundaryMs = roundSub.sendBoundaryAt ? Date.parse(roundSub.sendBoundaryAt) : NaN;
      const obsReceiverMs = obsRow.receiverObservedAt?.trim() ? Date.parse(obsRow.receiverObservedAt.trim()) : NaN;
      const dlvReceiverMs = roundSub.receiverObservedAt ? Date.parse(roundSub.receiverObservedAt) : NaN;
      if (Number.isFinite(sendBoundaryMs)) {
        if (Number.isFinite(obsReceiverMs) && obsReceiverMs + MAX_RECEIVER_CLOCK_SKEW_MS < sendBoundaryMs) {
          return false;
        }
        if (Number.isFinite(dlvReceiverMs) && dlvReceiverMs + MAX_RECEIVER_CLOCK_SKEW_MS < sendBoundaryMs) {
          return false;
        }
      }

      // Prefer receiver-side event observation timestamp when recorded (handles
      // asynchronous reviewers that start execution before returning HTTP 200),
      // otherwise use sendBoundaryAt -> acceptedAt (-> legacy createdAt in dev mode only).
      const triggerAt =
        obsRow.receiverObservedAt?.trim()
        || roundSub.receiverObservedAt
        || roundSub.sendBoundaryAt
        || roundSub.acceptedAt
        || (executionMode === "deployment_qualification" ? "" : roundSub.dlvAt);
      const triggerMs = Date.parse(triggerAt);
      const observedStartMs = Date.parse(obsRow.observedExecutionStartedAt ?? "");
      if (!Number.isFinite(triggerMs) || !Number.isFinite(observedStartMs)) return false;
      if (triggerMs > observedStartMs) return false;
      if (Number.isFinite(sendBoundaryMs) && observedStartMs + MAX_RECEIVER_CLOCK_SKEW_MS < sendBoundaryMs) {
        return false;
      }
      return true;
    };
    if (!correlate(sub1!, round1.inv, obsIds[0]) || !correlate(sub2!, round2.inv, obsIds[1])) {
      return {
        ok: false,
        code: "event_observation_correlation_unverified",
        reason: `MCP Events qualification requires each round's accepted event delivery (subscriptions "${sub1?.sid}", "${sub2?.sid}") to PRECEDE the independent external execution observation of that round (delivery <= observedExecutionStartedAt); temporal delivery-to-claim ordering alone is not causal proof.`,
      };
    }
  }

  const obs1 = loadObs(obsIds[0]!, round1.inv, round1.rec, enrollmentId, enrollmentGeneration, enr);
  const obs2 = loadObs(obsIds[1]!, round2.inv, round2.rec, secondEnrollmentId, secondEnrollmentGeneration, enr2!);
  if (
    !obs1
    || !obs2
    || obs1.qualificationWindowId !== obs2.qualificationWindowId
    || obs1.buildId !== obs2.buildId
    || (obs1.deploymentId ?? null) !== (obs2.deploymentId ?? null)
    || (obs1.candidateContentSha256 ?? null) !== (obs2.candidateContentSha256 ?? null)
  ) {
    return {
      ok: false,
      code: "external_execution_observation_invalid",
      reason: "Authoritative external_execution_observations records for both rounds must exist, match exact invocations, claim generations, canonical claim timestamps, enrollment, principal, connector, buildId, deploymentId, and candidateContentSha256, and share one qualification window.",
    };
  }

  // K-WAKE-R10-002 & K-WAKE-R11-003..004: Mandatory fail-closed qualification window validation!
  const winCheck = resolveActiveExternalQualificationWindow(sqlite, {
    qualificationWindowId: obs1.qualificationWindowId!,
    stateDir: options?.stateDir,
    expectedBuildId: options?.expectedBuildId ?? obs1.buildId,
    expectedCandidateContentSha256: options?.expectedCandidateContentSha256 ?? obs1.candidateContentSha256 ?? undefined,
    executionMode,
    now: options?.now,
    allowAcceptedDeploymentWindow: true,
  });
  if (!winCheck.ok) {
    return {
      ok: false,
      code: winCheck.code,
      reason: winCheck.reason,
    };
  }

  // K-WAKE-R11-004: In deployment_qualification mode, BOTH observations MUST carry
  // exact deploymentId and candidateContentSha256 matching the active deployment window
  // and (when supplied) the authoritative runtime candidate digest!
  if (executionMode === "deployment_qualification") {
    if (
      !obs1.deploymentId
      || !obs1.candidateContentSha256
      || obs1.deploymentId !== winCheck.window.deploymentId
      || obs1.candidateContentSha256 !== winCheck.window.candidateContentSha256
      || (options?.expectedCandidateContentSha256 && obs1.candidateContentSha256 !== options.expectedCandidateContentSha256)
    ) {
      return {
        ok: false,
        code: "external_execution_deployment_identity_mismatch",
        reason: "External execution observations do not match the authoritative deploymentId and candidateContentSha256 of the active qualification window.",
      };
    }
  } else if (
    options?.expectedCandidateContentSha256
    && obs1.candidateContentSha256
    && obs1.candidateContentSha256 !== options.expectedCandidateContentSha256
  ) {
    return {
      ok: false,
      code: "external_execution_deployment_identity_mismatch",
      reason: "External execution observation candidateContentSha256 does not match expected candidate digest.",
    };
  }

  // K-WAKE-R11-005: Verify BOTH observations and settlements fall inside the qualification window!
  const winOpenedMs = Date.parse(winCheck.window.openedAt);
  const winExpiresMs = winCheck.window.expiresAt ? Date.parse(winCheck.window.expiresAt) : NaN;
  const obs1StartMs = Date.parse(obs1.observedExecutionStartedAt ?? "");
  const obs2StartMs = Date.parse(obs2.observedExecutionStartedAt ?? "");
  if (
    (Number.isFinite(winOpenedMs) && (obs1StartMs < winOpenedMs || obs2StartMs < winOpenedMs))
    || (Number.isFinite(winExpiresMs) && (settle1Ms > winExpiresMs || settle2Ms > winExpiresMs))
  ) {
    return {
      ok: false,
      code: "observation_outside_qualification_window",
      reason: "Observed executions and canonical settlements must occur within the active qualification window interval.",
    };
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
    protocol: verifiedProtocol,
    ...(verifiedSubscriptionId ? { subscriptionId: verifiedSubscriptionId } : {}),
    ...(eventTriggeredPickup ? { eventTriggeredPickup: true } : {}),
    executionOriginStatus: bothProviderAttested ? "provider_attested" : "operator_controlled",
    evidenceStage: bothProviderAttested ? "external_execution_verified" : "external_execution_observed",
    observationReceiptIds: [obs1.id!, obs2.id!],
    qualificationWindowId: obs1.qualificationWindowId,
    ...(obs1.deploymentId ? { deploymentId: obs1.deploymentId } : {}),
    verifiedBuildId: obs1.buildId,
    ...(obs1.candidateContentSha256 ? { verifiedCandidateContentSha256: obs1.candidateContentSha256 } : {}),
    ...(verifiedTransportConfigId ? { verifiedTransportConfigId } : {}),
    ...(verifiedTransportConfigRevision ? { verifiedTransportConfigRevision } : {}),
    ...(verifiedCredentialRefId ? { verifiedCredentialRefId } : {}),
    ...(verifiedCredentialGeneration !== undefined ? { verifiedCredentialGeneration } : {}),
  };
}
