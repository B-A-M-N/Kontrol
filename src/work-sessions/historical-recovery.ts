/**
 * Historical unrouted work-session recovery classification (Audit Section 9C).
 *
 * Distinct from pinned-conversation activation recovery (`classifyActivationCheckpoint`),
 * this module classifies historical work sessions that lack an active review route
 * into one of five safe, actionable operator dispositions:
 *
 *   - `attach_authorized_route`        : valid immutable pending submission ready for route attachment
 *   - `recover_execution_ownership`    : interrupted but recoverable single-owner execution
 *   - `checkpoint_evidence_unavailable`: missing checkpoint or incomplete immutable submission evidence
 *   - `abandon_or_archive`             : stale unowned non-terminal session safe to abandon/archive
 *   - `preserve_fence_requires_resolution`: ambiguous execution ownership / active lease fence
 */
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  acpRuns,
  reviewRoutes,
  workSessions,
  workSessionSubmissions,
  workspaceLeases,
} from "../db/schema.js";
import { TERMINAL_STATUSES } from "../review-workflow.js";
import { ACTIVE_PARTICIPANT_CLAIM_STATUSES } from "../review-workflow/cancellation-quiescence.js";

export type HistoricalWorkSessionDisposition =
  | "not_applicable"
  | "attach_authorized_route"
  | "recover_execution_ownership"
  | "checkpoint_evidence_unavailable"
  | "abandon_or_archive"
  | "preserve_fence_requires_resolution";

export interface ParticipantFenceInspection {
  present: boolean;
  active: boolean;
  inspectionError?: string;
  participantId?: string;
  claimStatus?: string;
  uncertainTermination?: boolean;
  leaseExpiresAt?: string | null;
  assignmentId?: string | null;
  executionGeneration?: number | null;
  terminationReceiptId?: string | null;
  cancellationIntentId?: string;
  cancellationIntentStatus?: string;
  cancellationIntentParticipantId?: string | null;
  cancellationIntentAssignmentId?: string | null;
  cancellationIntentExecutionGeneration?: number | null;
  legacyMissingAssignmentId?: boolean;
}

export interface HistoricalWorkSessionRecoveryReport {
  workSessionId: string;
  sessionStatus: string;
  hasActiveReviewRoute: boolean;
  disposition: HistoricalWorkSessionDisposition;
  recommendedAction: string;
  fencePreserved: boolean;
  details: {
    latestSubmissionId?: string;
    latestSubmissionStatus?: string;
    hasValidImmutableSnapshot: boolean;
    activeRunCount: number;
    latestRunId?: string;
    latestRunStatus?: string;
    activeLeaseOwnerWorkSessionId?: string;
    participantFenceActive: boolean;
    participantId?: string;
    participantClaimStatus?: string;
    participantUncertainTermination?: boolean;
    participantLeaseExpiresAt?: string | null;
    cancellationIntentId?: string;
    cancellationIntentStatus?: string;
    legacyMissingAssignmentId?: boolean;
    participantInspectionError?: string;
  };
}

function inspectParticipantFence(
  database: DatabaseHandle,
  workSessionId: string,
): ParticipantFenceInspection {
  try {
    const claim = database.sqlite.prepare(`
      select participant_id as participantId,
             status,
             uncertain_termination as uncertainTermination,
             lease_expires_at as leaseExpiresAt,
             assignment_id as assignmentId,
             execution_generation as executionGeneration,
             termination_receipt_id as terminationReceiptId
        from participant_task_claims
       where work_session_id = ?
       limit 1
    `).get(workSessionId) as {
      participantId: string;
      status: string;
      uncertainTermination: number;
      leaseExpiresAt: string | null;
      assignmentId: string | null;
      executionGeneration: number | null;
      terminationReceiptId: string | null;
    } | undefined;

    let intent: {
      id: string;
      status: string;
      participantId: string | null;
      assignmentId: string | null;
      executionGeneration: number | null;
    } | undefined;
    try {
      intent = database.sqlite.prepare(`
        select id,
               status,
               participant_id as participantId,
               assignment_id as assignmentId,
               execution_generation as executionGeneration
          from work_session_cancellation_intents
         where target_work_session_id = ?
         order by created_at desc
         limit 1
      `).get(workSessionId) as {
        id: string;
        status: string;
        participantId: string | null;
        assignmentId: string | null;
        executionGeneration: number | null;
      } | undefined;
    } catch (intentErr) {
      const msg = intentErr instanceof Error ? intentErr.message : String(intentErr);
      if (!/no such table:\s*work_session_cancellation_intents/i.test(msg)) {
        return { present: true, active: true, inspectionError: `cancellation intent inspection failed: ${msg}` };
      }
    }

    if (!claim) {
      return {
        present: false,
        active: false,
        ...(intent ? {
          cancellationIntentId: intent.id,
          cancellationIntentStatus: intent.status,
          cancellationIntentParticipantId: intent.participantId,
          cancellationIntentAssignmentId: intent.assignmentId,
          cancellationIntentExecutionGeneration: intent.executionGeneration,
        } : {}),
      };
    }

    const active = claim.uncertainTermination === 1 || ACTIVE_PARTICIPANT_CLAIM_STATUSES.has(claim.status);
    return {
      present: true,
      active,
      participantId: claim.participantId,
      claimStatus: claim.status,
      uncertainTermination: claim.uncertainTermination === 1,
      leaseExpiresAt: claim.leaseExpiresAt,
      assignmentId: claim.assignmentId,
      executionGeneration: claim.executionGeneration,
      terminationReceiptId: claim.terminationReceiptId,
      ...(intent ? {
        cancellationIntentId: intent.id,
        cancellationIntentStatus: intent.status,
        cancellationIntentParticipantId: intent.participantId,
        cancellationIntentAssignmentId: intent.assignmentId,
        cancellationIntentExecutionGeneration: intent.executionGeneration,
      } : {}),
      legacyMissingAssignmentId: !claim.assignmentId || Boolean(intent && !intent.assignmentId),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/no such table:\s*participant_task_claims/i.test(msg)) {
      return { present: false, active: false };
    }
    // Fail closed: DB/inspection failure must never silently establish quiescence.
    return { present: true, active: true, inspectionError: `participant claim inspection failed: ${msg}` };
  }
}

const ACTIVE_RUN_STATUSES = new Set(["created", "running", "resuming", "dispatch_uncertain", "cancelling"]);

export function classifyHistoricalWorkSessionRecovery(
  database: DatabaseHandle,
  workSessionId: string,
): HistoricalWorkSessionRecoveryReport | undefined {
  const session = database.db.select().from(workSessions).where(eq(workSessions.id, workSessionId)).get();
  if (!session) return undefined;

  const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.workSessionId, workSessionId)).get();
  const hasActiveReviewRoute = Boolean(route && (route.status === "active" || route.status === "paused"));

  const submissions = database.db.select().from(workSessionSubmissions)
    .where(eq(workSessionSubmissions.workSessionId, workSessionId))
    .all()
    .sort((a, b) => (b.submissionNumber ?? 0) - (a.submissionNumber ?? 0));
  const latestSubmission = submissions[0];

  const runs = database.db.select().from(acpRuns)
    .where(eq(acpRuns.workSessionId, workSessionId))
    .all()
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const activeRuns = runs.filter((r) => ACTIVE_RUN_STATUSES.has(r.status));
  const latestRun = runs[0];

  const lease = database.db.select().from(workspaceLeases)
    .where(eq(workspaceLeases.workspaceSessionId, session.workspaceSessionId))
    .get();
  const participantFence = inspectParticipantFence(database, workSessionId);

  const hasValidImmutableSnapshot = Boolean(
    latestSubmission
    && (latestSubmission.snapshotKind === "git" || latestSubmission.snapshotKind === "filesystem")
    && typeof latestSubmission.snapshotRef === "string"
    && latestSubmission.snapshotRef.trim().length > 0
    && typeof latestSubmission.diffSha256 === "string"
    && latestSubmission.diffSha256.trim().length > 0,
  );

  const details = {
    ...(latestSubmission ? { latestSubmissionId: latestSubmission.id, latestSubmissionStatus: latestSubmission.status } : {}),
    hasValidImmutableSnapshot,
    activeRunCount: activeRuns.length,
    ...(latestRun ? { latestRunId: latestRun.runId, latestRunStatus: latestRun.status } : {}),
    ...(lease ? { activeLeaseOwnerWorkSessionId: lease.workSessionId } : {}),
    participantFenceActive: participantFence.active,
    ...(participantFence.participantId ? { participantId: participantFence.participantId } : {}),
    ...(participantFence.claimStatus ? { participantClaimStatus: participantFence.claimStatus } : {}),
    ...(participantFence.uncertainTermination !== undefined ? { participantUncertainTermination: participantFence.uncertainTermination } : {}),
    ...(participantFence.leaseExpiresAt !== undefined ? { participantLeaseExpiresAt: participantFence.leaseExpiresAt } : {}),
    ...(participantFence.cancellationIntentId ? { cancellationIntentId: participantFence.cancellationIntentId } : {}),
    ...(participantFence.cancellationIntentStatus ? { cancellationIntentStatus: participantFence.cancellationIntentStatus } : {}),
    ...(participantFence.legacyMissingAssignmentId !== undefined ? { legacyMissingAssignmentId: participantFence.legacyMissingAssignmentId } : {}),
    ...(participantFence.inspectionError ? { participantInspectionError: participantFence.inspectionError } : {}),
  };

  if (TERMINAL_STATUSES.has(session.status) || hasActiveReviewRoute) {
    return {
      workSessionId,
      sessionStatus: session.status,
      hasActiveReviewRoute,
      disposition: "not_applicable",
      recommendedAction: TERMINAL_STATUSES.has(session.status)
        ? "Work session is already terminal."
        : "Work session already has an attached review route; use review-route controls.",
      fencePreserved: false,
      details,
    };
  }

  // 1. Ambiguous execution ownership / cancelling / uncertain dispatch / active participant fence -> preserve fence!
  const leaseConflict = Boolean(lease && lease.workSessionId !== workSessionId);
  const ambiguousRunState =
    activeRuns.length > 1
    || session.status === "cancelling"
    || activeRuns.some((r) => r.status === "dispatch_uncertain" || r.status === "cancelling")
    || participantFence.active;
  if (ambiguousRunState || leaseConflict) {
    return {
      workSessionId,
      sessionStatus: session.status,
      hasActiveReviewRoute: false,
      disposition: "preserve_fence_requires_resolution",
      recommendedAction: participantFence.active
        ? "Preserve workspace lease fence and resolve unresolved external participant execution via reconcile_historical_participant with independent absence evidence."
        : "Preserve workspace lease fence and resolve ambiguous or uncertain execution ownership before modifying or attaching a route.",
      fencePreserved: true,
      details,
    };
  }

  // 2. Pending review submission: distinguish valid immutable snapshot vs missing checkpoint evidence.
  if (session.status === "awaiting_review" || latestSubmission?.status === "pending") {
    if (hasValidImmutableSnapshot) {
      return {
        workSessionId,
        sessionStatus: session.status,
        hasActiveReviewRoute: false,
        disposition: "attach_authorized_route",
        recommendedAction: "Attach an authorized reviewer route via configure_review_loop to review this valid immutable pending submission.",
        fencePreserved: false,
        details,
      };
    }
    return {
      workSessionId,
      sessionStatus: session.status,
      hasActiveReviewRoute: false,
      disposition: "checkpoint_evidence_unavailable",
      recommendedAction: "Original immutable checkpoint evidence is unavailable; refuse automatic route attachment and explicitly archive or rerun in a clean workspace.",
      fencePreserved: true,
      details,
    };
  }

  // 3. Interrupted but recoverable single-owner execution.
  if (activeRuns.length === 1 && (session.status === "in_progress" || session.status === "changes_requested")) {
    return {
      workSessionId,
      sessionStatus: session.status,
      hasActiveReviewRoute: false,
      disposition: "recover_execution_ownership",
      recommendedAction: "Inspect adapter execution ownership or reconcile/cancel the interrupted worker attempt before resuming.",
      fencePreserved: true,
      details,
    };
  }

  // 4. Stale unowned non-terminal session (no active run, no pending submission).
  return {
    workSessionId,
    sessionStatus: session.status,
    hasActiveReviewRoute: false,
    disposition: "abandon_or_archive",
    recommendedAction: "Session has no live worker ownership or pending submission; explicitly abandon/archive via resolve_historical_work_session.",
    fencePreserved: false,
    details,
  };
}

export interface ReconcileDeadHistoricalExecutionResult {
  ok: boolean;
  reason?: string;
  reconciledRunIds: string[];
  previousDisposition?: HistoricalWorkSessionDisposition;
  partialReconciliation?: boolean;
  unresolvedParticipantFence?: ParticipantFenceInspection;
}

/**
 * K-REV-065: Operator-confirmed reconciliation for historical `running`,
 * `cancelling`, or `dispatch_uncertain` ACP runs whose exact agent identity is
 * deregistered/unbound and whose worker lease is expired.
 *
 * Fail-closed invariants:
 * - Requires explicit `confirmNoLiveExecution: true` and audit `reason`.
 * - Refuses if ANY non-terminal run belongs to a currently alive registered agent.
 * - Refuses if ANY non-terminal run holds an unexpired `workerLeaseUntil`.
 * - Never replays or dispatches uncertain work; transitions correlated non-terminal
 *   `acp_runs` rows to `"cancelled"` with an audit trail while preserving all
 *   historical records.
 */
export function reconcileDeadHistoricalExecution(input: {
  database: DatabaseHandle;
  workSessionId: string;
  aliveAgentIds: ReadonlySet<string>;
  confirmNoLiveExecution: boolean;
  reason: string;
  now?: Date;
}): ReconcileDeadHistoricalExecutionResult {
  const report = classifyHistoricalWorkSessionRecovery(input.database, input.workSessionId);
  if (!report) {
    return { ok: false, reason: `Work session ${input.workSessionId} not found.`, reconciledRunIds: [] };
  }
  if (report.disposition !== "recover_execution_ownership" && report.disposition !== "preserve_fence_requires_resolution") {
    return {
      ok: false,
      reason: `Work session ${input.workSessionId} has disposition "${report.disposition}"; reconcile_dead_execution applies only to recover_execution_ownership or preserve_fence_requires_resolution.`,
      reconciledRunIds: [],
      previousDisposition: report.disposition,
    };
  }
  if (!input.confirmNoLiveExecution) {
    return {
      ok: false,
      reason: "Operator must explicitly set confirmNoLiveExecution=true after verifying no live process remains.",
      reconciledRunIds: [],
      previousDisposition: report.disposition,
    };
  }
  const reason = input.reason.trim();
  if (reason.length < 4) {
    return {
      ok: false,
      reason: "A non-empty operator audit reason (at least 4 characters) is required.",
      reconciledRunIds: [],
      previousDisposition: report.disposition,
    };
  }

  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  const runs = input.database.db.select().from(acpRuns)
    .where(eq(acpRuns.workSessionId, input.workSessionId))
    .all();
  const activeRuns = runs.filter((r) => ACTIVE_RUN_STATUSES.has(r.status));

  for (const run of activeRuns) {
    if (run.agentId && input.aliveAgentIds.has(run.agentId)) {
      return {
        ok: false,
        reason: `Refused: run ${run.runId} belongs to live registered agent ${run.agentId}; cancel through the live adapter instead.`,
        reconciledRunIds: [],
        previousDisposition: report.disposition,
      };
    }
    if (run.workerLeaseUntil) {
      const leaseMs = Date.parse(run.workerLeaseUntil);
      if (Number.isFinite(leaseMs) && leaseMs > nowMs) {
        return {
          ok: false,
          reason: `Refused: run ${run.runId} still has an active worker lease until ${run.workerLeaseUntil}.`,
          reconciledRunIds: [],
          previousDisposition: report.disposition,
        };
      }
    }
  }

  const auditMessage = `operator_reconciled_dead_execution: ${reason}`;
  const reconciledRunIds: string[] = [];
  input.database.sqlite.transaction(() => {
    for (const run of activeRuns) {
      input.database.db.update(acpRuns)
        .set({
          status: "cancelled",
          errorMessage: auditMessage,
          finishedAt: nowIso,
        })
        .where(eq(acpRuns.runId, run.runId))
        .run();
      reconciledRunIds.push(run.runId);
    }
  })();

  const participantFence = inspectParticipantFence(input.database, input.workSessionId);
  return {
    ok: true,
    reconciledRunIds,
    previousDisposition: report.disposition,
    partialReconciliation: participantFence.active,
    ...(participantFence.active ? { unresolvedParticipantFence: participantFence } : {}),
  };
}

export type ParticipantRecoveryEvidenceClass =
  | "observed_remote_termination"
  | "operator_attestation";

export interface ReconcileHistoricalParticipantFenceResult {
  ok: boolean;
  reason?: string;
  alreadyReconciled?: boolean;
  workSessionId: string;
  participantId?: string;
  cancellationIntentId?: string;
  evidenceClass?: ParticipantRecoveryEvidenceClass;
  recoveryEventId?: string;
  evidenceSha256?: string;
  previousDisposition?: HistoricalWorkSessionDisposition;
}

const PARTICIPANT_LIVE_HEARTBEAT_WINDOW_MS = 10 * 60_000;
const PARTICIPANT_RECOVERY_EVENT_TYPE = "work_session.historical_participant_reconciled";

/**
 * K-REV-079 / K-REV-084: Authenticated operator recovery for historical
 * external participant claims (including legacy records lacking `assignment_id`
 * or `execution_generation`).
 *
 * Fail-closed invariants:
 * - Requires exact identity binding (`workSessionId`, `participantId`,
 *   `cancellationIntentId` when an intent exists, `assignmentId` when present
 *   on the claim/intent, and `executionGeneration` when provided/non-legacy).
 * - Distinguishes `observed_remote_termination` (requires `observedEvidenceRef`)
 *   from `operator_attestation` (never represented as a participant-issued
 *   termination receipt or participant acknowledgement).
 * - Requires explicit `authorizationConfirmationId`, `confirmParticipantExecutionAbsent: true`,
 *   complete `absenceEvidence` (min 12 chars), and audit `reason`.
 * - Persists the COMPLETE recovery evidence record durably in `event_log` inside
 *   the same SQLite transaction that clears the stale claim and completes the
 *   cancellation intent.
 * - Idempotent on repeated requests without fabricating acknowledgements.
 */
export function reconcileHistoricalParticipantFence(input: {
  database: DatabaseHandle;
  workSessionId: string;
  participantId: string;
  cancellationIntentId?: string;
  assignmentId?: string;
  executionGeneration?: number;
  evidenceClass: ParticipantRecoveryEvidenceClass;
  observedEvidenceRef?: string;
  authorizationConfirmationId: string;
  confirmParticipantExecutionAbsent: boolean;
  absenceEvidence: string;
  reason: string;
  operatorPrincipalId?: string;
  now?: Date;
}): ReconcileHistoricalParticipantFenceResult {
  const report = classifyHistoricalWorkSessionRecovery(input.database, input.workSessionId);
  if (!report) {
    return { ok: false, workSessionId: input.workSessionId, reason: `Work session ${input.workSessionId} not found.` };
  }
  const fence = inspectParticipantFence(input.database, input.workSessionId);
  if (fence.inspectionError) {
    return {
      ok: false,
      workSessionId: input.workSessionId,
      previousDisposition: report.disposition,
      reason: `Refused: participant state inspection failed (${fence.inspectionError}); cannot establish quiescence.`,
    };
  }
  if (!fence.present) {
    return {
      ok: false,
      workSessionId: input.workSessionId,
      previousDisposition: report.disposition,
      reason: `No participant task claim exists for work session ${input.workSessionId}.`,
    };
  }
  const expectedParticipantId = fence.participantId ?? "";
  if (input.participantId.trim() !== expectedParticipantId) {
    return {
      ok: false,
      workSessionId: input.workSessionId,
      previousDisposition: report.disposition,
      reason: `Refused: foreign participant "${input.participantId}" does not match bound claim participant "${expectedParticipantId}".`,
    };
  }
  if (fence.cancellationIntentId) {
    const providedIntent = input.cancellationIntentId?.trim() ?? "";
    if (!providedIntent || providedIntent !== fence.cancellationIntentId) {
      return {
        ok: false,
        workSessionId: input.workSessionId,
        participantId: expectedParticipantId,
        previousDisposition: report.disposition,
        reason: `Refused: cancellationIntentId "${providedIntent || "missing"}" does not match bound intent "${fence.cancellationIntentId}".`,
      };
    }
    // K-REV-084: Validate cancellation intent identity against the authoritative claim.
    if (
      fence.cancellationIntentParticipantId
      && fence.cancellationIntentParticipantId !== expectedParticipantId
    ) {
      return {
        ok: false,
        workSessionId: input.workSessionId,
        participantId: expectedParticipantId,
        previousDisposition: report.disposition,
        reason: `Refused: cancellation intent "${fence.cancellationIntentId}" belongs to participant "${fence.cancellationIntentParticipantId}", which does not match claim participant "${expectedParticipantId}".`,
      };
    }
    if (
      fence.cancellationIntentAssignmentId
      && fence.cancellationIntentAssignmentId !== (fence.assignmentId ?? "")
    ) {
      return {
        ok: false,
        workSessionId: input.workSessionId,
        participantId: expectedParticipantId,
        previousDisposition: report.disposition,
        reason: `Refused: cancellation intent "${fence.cancellationIntentId}" assignment "${fence.cancellationIntentAssignmentId}" does not match claim assignment "${fence.assignmentId ?? "null"}".`,
      };
    }
    if (
      fence.cancellationIntentExecutionGeneration !== null
      && fence.cancellationIntentExecutionGeneration !== undefined
      && fence.executionGeneration !== null
      && fence.executionGeneration !== undefined
      && fence.cancellationIntentExecutionGeneration !== fence.executionGeneration
    ) {
      return {
        ok: false,
        workSessionId: input.workSessionId,
        participantId: expectedParticipantId,
        previousDisposition: report.disposition,
        reason: `Refused: cancellation intent "${fence.cancellationIntentId}" generation ${fence.cancellationIntentExecutionGeneration} does not match claim generation ${fence.executionGeneration}.`,
      };
    }
  }
  if (fence.assignmentId) {
    const providedAssignment = input.assignmentId?.trim() ?? "";
    if (!providedAssignment || providedAssignment !== fence.assignmentId) {
      return {
        ok: false,
        workSessionId: input.workSessionId,
        participantId: expectedParticipantId,
        previousDisposition: report.disposition,
        reason: `Refused: assignmentId "${providedAssignment || "missing"}" does not match bound claim assignment "${fence.assignmentId}".`,
      };
    }
    // Modern claims with non-null assignment_id MUST explicitly bind executionGeneration.
    if (
      fence.executionGeneration !== null
      && fence.executionGeneration !== undefined
      && input.executionGeneration === undefined
    ) {
      return {
        ok: false,
        workSessionId: input.workSessionId,
        participantId: expectedParticipantId,
        previousDisposition: report.disposition,
        reason: `Refused: modern claim "${fence.assignmentId}" requires explicit executionGeneration (${fence.executionGeneration}).`,
      };
    }
  }
  if (
    input.executionGeneration !== undefined
    && fence.executionGeneration !== null
    && fence.executionGeneration !== undefined
    && input.executionGeneration !== fence.executionGeneration
  ) {
    return {
      ok: false,
      workSessionId: input.workSessionId,
      participantId: expectedParticipantId,
      previousDisposition: report.disposition,
      reason: `Refused: executionGeneration ${input.executionGeneration} does not match bound claim generation ${fence.executionGeneration}.`,
    };
  }

  // Idempotent return ONLY if a durable operator recovery event already committed
  // for this exact (participantId, assignmentId, executionGeneration, cancellationIntentId).
  if (!fence.active && fence.claimStatus === "cancelled") {
    try {
      const prior = input.database.sqlite.prepare(`
        select id, payload
          from event_log
         where session_id = ?
           and type = ?
         order by seq desc
         limit 1
      `).get(input.workSessionId, PARTICIPANT_RECOVERY_EVENT_TYPE) as { id?: string; payload?: string } | undefined;
      if (prior?.id && prior.payload) {
        const parsed = JSON.parse(prior.payload) as {
          participantId?: string;
          assignmentId?: string | null;
          executionGeneration?: number | null;
          cancellationIntentId?: string | null;
          evidenceClass?: ParticipantRecoveryEvidenceClass;
          evidenceSha256?: string;
        };
        const fullIdentityMatch =
          parsed.participantId === expectedParticipantId
          && (parsed.assignmentId ?? null) === (fence.assignmentId ?? null)
          && (parsed.executionGeneration ?? null) === (fence.executionGeneration ?? null)
          && (parsed.cancellationIntentId ?? null) === (fence.cancellationIntentId ?? null);
        if (fullIdentityMatch) {
          return {
            ok: true,
            alreadyReconciled: true,
            workSessionId: input.workSessionId,
            participantId: expectedParticipantId,
            ...(fence.cancellationIntentId ? { cancellationIntentId: fence.cancellationIntentId } : {}),
            ...(parsed.evidenceClass ? { evidenceClass: parsed.evidenceClass } : {}),
            recoveryEventId: prior.id,
            ...(parsed.evidenceSha256 ? { evidenceSha256: parsed.evidenceSha256 } : {}),
            previousDisposition: report.disposition,
          };
        }
      }
    } catch {
      // Fall through to normal validation if event_log lookup cannot confirm prior recovery.
    }
  }

  if (input.evidenceClass !== "observed_remote_termination" && input.evidenceClass !== "operator_attestation") {
    return {
      ok: false,
      workSessionId: input.workSessionId,
      participantId: expectedParticipantId,
      previousDisposition: report.disposition,
      reason: `Refused: invalid evidenceClass "${String(input.evidenceClass)}"; expected "observed_remote_termination" or "operator_attestation".`,
    };
  }
  const authorizationConfirmationId = input.authorizationConfirmationId.trim();
  if (authorizationConfirmationId.length < 4) {
    return {
      ok: false,
      workSessionId: input.workSessionId,
      participantId: expectedParticipantId,
      previousDisposition: report.disposition,
      reason: "Explicit authenticated operator authorizationConfirmationId (at least 4 characters) is required.",
    };
  }
  if (!input.confirmParticipantExecutionAbsent) {
    return {
      ok: false,
      workSessionId: input.workSessionId,
      participantId: expectedParticipantId,
      previousDisposition: report.disposition,
      reason: "Operator must explicitly set confirmParticipantExecutionAbsent=true after independently establishing participant execution absence.",
    };
  }
  const reason = input.reason.trim();
  if (reason.length < 4) {
    return {
      ok: false,
      workSessionId: input.workSessionId,
      participantId: expectedParticipantId,
      previousDisposition: report.disposition,
      reason: "A non-empty operator audit reason (at least 4 characters) is required.",
    };
  }
  const absenceEvidence = input.absenceEvidence.trim();
  if (absenceEvidence.length < 12) {
    return {
      ok: false,
      workSessionId: input.workSessionId,
      participantId: expectedParticipantId,
      previousDisposition: report.disposition,
      reason: "Complete absenceEvidence (at least 12 characters describing remote participant/enrollment verification) is required.",
    };
  }
  const observedEvidenceRef = input.observedEvidenceRef?.trim() || undefined;
  if (input.evidenceClass === "observed_remote_termination" && (!observedEvidenceRef || observedEvidenceRef.length < 4)) {
    return {
      ok: false,
      workSessionId: input.workSessionId,
      participantId: expectedParticipantId,
      previousDisposition: report.disposition,
      reason: "evidenceClass=observed_remote_termination requires a non-empty observedEvidenceRef identifying the external termination observation.",
    };
  }

  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  // Fail closed on unexpired participant claim lease.
  if (fence.leaseExpiresAt) {
    const leaseMs = Date.parse(fence.leaseExpiresAt);
    if (Number.isFinite(leaseMs) && leaseMs > nowMs) {
      return {
        ok: false,
        workSessionId: input.workSessionId,
        participantId: expectedParticipantId,
        previousDisposition: report.disposition,
        reason: `Refused: participant claim still has an active lease until ${fence.leaseExpiresAt}.`,
      };
    }
  }

  // Fail closed if the bound participant is currently enrolled & recently active.
  try {
    const participantRow = input.database.sqlite.prepare(
      "select enrollment_status as enrollmentStatus, last_heartbeat_at as lastHeartbeatAt from participants where participant_id = ? limit 1",
    ).get(expectedParticipantId) as { enrollmentStatus?: string; lastHeartbeatAt?: string | null } | undefined;
    if (participantRow && participantRow.enrollmentStatus === "approved" && participantRow.lastHeartbeatAt) {
      const seenMs = Date.parse(participantRow.lastHeartbeatAt);
      if (Number.isFinite(seenMs) && (nowMs - seenMs) <= PARTICIPANT_LIVE_HEARTBEAT_WINDOW_MS) {
        return {
          ok: false,
          workSessionId: input.workSessionId,
          participantId: expectedParticipantId,
          previousDisposition: report.disposition,
          reason: `Refused: participant ${expectedParticipantId} is currently active (last heartbeat ${participantRow.lastHeartbeatAt}); obtain direct termination acknowledgement instead.`,
        };
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no such table:\s*participants/i.test(msg)) {
      return {
        ok: false,
        workSessionId: input.workSessionId,
        participantId: expectedParticipantId,
        previousDisposition: report.disposition,
        reason: `Refused: participant registry inspection failed (${msg}); cannot establish participant absence.`,
      };
    }
  }

  const recoveryEventId = `evt_part_recovery_${randomUUID()}`;
  const fullEvidenceRecord = {
    schemaVersion: 1,
    recoveryEventId,
    workSessionId: input.workSessionId,
    participantId: expectedParticipantId,
    assignmentId: fence.assignmentId ?? null,
    executionGeneration: fence.executionGeneration ?? null,
    legacyMissingAssignmentId: Boolean(fence.legacyMissingAssignmentId),
    cancellationIntentId: fence.cancellationIntentId ?? null,
    evidenceClass: input.evidenceClass,
    ...(observedEvidenceRef ? { observedEvidenceRef } : {}),
    absenceEvidence,
    reason,
    authorizationConfirmationId,
    operatorPrincipalId: input.operatorPrincipalId ?? "operator",
    participantIssuedReceipt: false,
    reconciledAt: nowIso,
  };
  const evidenceSha256 = createHash("sha256").update(JSON.stringify(fullEvidenceRecord)).digest("hex");
  const persistedPayload = JSON.stringify({ ...fullEvidenceRecord, evidenceSha256 });
  // K-REV-084: Never fabricate a participant-issued termination receipt for an
  // operator attestation; only record an explicit observed-termination marker
  // when external termination was independently observed.
  const observedReceiptMarker = input.evidenceClass === "observed_remote_termination"
    ? `observed_termination:${evidenceSha256.slice(0, 16)}`
    : null;

  const sessionRow = input.database.db.select({ workspaceSessionId: workSessions.workspaceSessionId })
    .from(workSessions)
    .where(eq(workSessions.id, input.workSessionId))
    .get();

  input.database.sqlite.transaction(() => {
    const claimUpdate = input.database.sqlite.prepare(`
      update participant_task_claims
         set status = 'cancelled',
             uncertain_termination = 0,
             termination_receipt_id = coalesce(termination_receipt_id, ?),
             updated_at = ?
       where work_session_id = ?
         and participant_id = ?
         and coalesce(assignment_id, '') = coalesce(?, '')
         and coalesce(execution_generation, -1) = coalesce(?, -1)
    `).run(
      observedReceiptMarker,
      nowIso,
      input.workSessionId,
      expectedParticipantId,
      fence.assignmentId ?? null,
      fence.executionGeneration ?? null,
    );
    if (claimUpdate.changes !== 1) {
      throw new Error(`Participant claim identity changed concurrently for ${input.workSessionId}; rolling back recovery.`);
    }

    if (fence.cancellationIntentId) {
      // Never populate acknowledged_by_participant_id / acknowledged_at for
      // operator-reconciled records so operator attestations are never
      // confused with participant-issued acknowledgements.
      const intentUpdate = input.database.sqlite.prepare(`
        update work_session_cancellation_intents
           set status = 'completed',
               completed_at = coalesce(completed_at, ?),
               termination_receipt_id = coalesce(termination_receipt_id, ?)
         where id = ?
           and target_work_session_id = ?
           and (participant_id is null or participant_id = ?)
           and (assignment_id is null or assignment_id = ?)
           and (execution_generation is null or execution_generation = ?)
      `).run(
        nowIso,
        observedReceiptMarker,
        fence.cancellationIntentId,
        input.workSessionId,
        expectedParticipantId,
        fence.assignmentId ?? null,
        fence.executionGeneration ?? null,
      );
      if (intentUpdate.changes !== 1) {
        throw new Error(`Cancellation intent identity mismatch during commit for ${fence.cancellationIntentId}; rolling back recovery.`);
      }
    }

    input.database.sqlite.prepare(`
      insert into event_log (id, type, session_id, payload, created_at, workspace_session_id)
      values (?, ?, ?, ?, ?, ?)
    `).run(
      recoveryEventId,
      PARTICIPANT_RECOVERY_EVENT_TYPE,
      input.workSessionId,
      persistedPayload,
      nowIso,
      sessionRow?.workspaceSessionId ?? null,
    );
  })();

  return {
    ok: true,
    alreadyReconciled: false,
    workSessionId: input.workSessionId,
    participantId: expectedParticipantId,
    ...(fence.cancellationIntentId ? { cancellationIntentId: fence.cancellationIntentId } : {}),
    evidenceClass: input.evidenceClass,
    recoveryEventId,
    evidenceSha256,
    previousDisposition: report.disposition,
  };
}
