import { readBoundDirectAuditReport } from "../mission/direct-audit-receipt.js";
import { assertDirectAuditApproval } from "./direct-audit-approval.js";
/**
 * Pre-transaction validation & snapshot/coverage preflight for review feedback
 * (R-005). Keeps `feedback-service.ts` focused on the SINGLE atomic SQLite
 * commit transaction without splitting durable writes.
 */
import { evaluateWorkSessionAuditCompletion, resolveSubmissionProducerRun } from "../mission/audit-completeness.js";
import { requiresReviewerApproval, validWorkSessionPolicy } from "../work-sessions/types.js";
import type { WorkspaceSnapshot } from "../review-checkpoints.js";
import { reviewCoverageApprovalBlock } from "../review-coverage-policy.js";
import { evaluateSupervisorMutationAuthority, type SupervisorActorKind } from "../supervisor/action-authority.js";
import { requireCurrentReviewClaim } from "./review-claim-authority.js";
import { assertReviewerIndependence, ReviewerIndependenceError } from "./reviewer-independence-authority.js";
import {
  resolveAllowedNextActions,
  TERMINAL_STATUSES,
  validateAllowedNextActions,
  WorkflowError,
  type ProvideFeedbackInput,
  type ReviewWorkflowDeps,
} from "./types.js";
import { approvalLeaseBlock, resolveApprovalLeaseRoot } from "./workspace-boundary.js";
import { isMigrationConflictBlocked } from "../mcp-origin/migration-conflicts.js";

export interface ValidatedFeedbackPreflight {
  session: any;
  currentPending: any;
  approvalLeaseRoot?: string;
  approvalCoverage: any;
  resolvedAllowed: ReturnType<typeof resolveAllowedNextActions>;
  nextStatus: "approved" | "rejected" | "changes_requested";
}

export async function validateFeedbackPreflight(
  deps: ReviewWorkflowDeps,
  input: ProvideFeedbackInput,
): Promise<ValidatedFeedbackPreflight> {
  const {
    workSessions,
    eventStore,
    agentRegistry,
    db,
    workspaces,
    reviewCheckpoints,
    missionLedger,
    supervisorRuns,
    reviewRoutes,
  } = deps;

  const session = workSessions.get(input.sessionId);
  if (!session) {
    throw new WorkflowError(`Session not found: ${input.sessionId}`, "not_found", 404);
  }

  if (!validWorkSessionPolicy(session.completionPolicy, session.workflowMode)) {
    throw new WorkflowError("Invalid persisted work-session policy; reconcile before settlement.", "conflict", 409);
  }

  // F-009: Single canonical reviewer-independence authority.
  try {
    assertReviewerIndependence({
      db,
      workSessionId: input.sessionId,
      submissionId: input.submissionId,
      reviewerPrincipalId: input.reviewerPrincipalId,
      reviewerParticipantId: input.reviewerParticipantId,
      verdict: input.verdict,
    });
  } catch (error) {
    if (error instanceof ReviewerIndependenceError) {
      throw new WorkflowError(error.message, "conflict", 409);
    }
    throw error;
  }

  if (supervisorRuns && input.invocationOrigin !== "internal_supervisor") {
    const activeRun = supervisorRuns.getByWorkSession(input.sessionId);
    const mutation = input.verdict === "approve"
      ? "approve"
      : input.verdict === "reject"
        ? "reject"
        : "request_correction";
    const actorKind: SupervisorActorKind = input.actorKind
      ?? (input.reviewerPrincipalId === "webui-reviewer" ? "webui_automation" : "authenticated_human_reviewer");
    const phaseDecision = evaluateSupervisorMutationAuthority({
      run: activeRun,
      session,
      actorKind,
      mutation,
    });
    if (!phaseDecision.allowed) {
      throw new WorkflowError(`Forbidden (${phaseDecision.code}): ${phaseDecision.reason}`, "conflict", 409);
    }
  }
  if (TERMINAL_STATUSES.has(session.status)) {
    throw new WorkflowError(
      `Session ${input.sessionId} is already ${session.status}; no further feedback accepted.`,
      "terminal",
      409,
    );
  }
  if (session.status !== "awaiting_review") {
    throw new WorkflowError(
      `Session ${input.sessionId} is ${session.status}, not awaiting_review.`,
      "bad_request",
      409,
    );
  }

  if (reviewRoutes && input.invocationOrigin !== "internal_supervisor") {
    const route = reviewRoutes.getRouteBySession(input.sessionId);
    if (route) {
      const submissions = workSessions.getSubmissions(input.sessionId);
      const target = submissions.find((candidate: { id?: string }) => candidate.id === input.submissionId);
      if (!target) {
        throw new WorkflowError(
          "Review routing conflict: feedback requires the current reviewer claim for the exact submission and route epoch.",
          "conflict",
          409,
        );
      }
      requireCurrentReviewClaim(
        {
          reviewRoutes,
          invocationOrigin: input.invocationOrigin,
          sessionId: input.sessionId,
          submissionId: input.submissionId,
          reviewEpoch: target.reviewEpoch,
          reviewerOwnerContextId: input.reviewerOwnerContextId,
          reviewerPrincipalId: input.reviewerPrincipalId,
          verdict: input.verdict,
          phase: "preflight",
        },
        (message, code, status) => new WorkflowError(message, code, status),
      );
    }
  }

  const submissions = workSessions.getSubmissions(input.sessionId);
  if (submissions.length === 0) {
    throw new WorkflowError(`No submissions to review for session ${input.sessionId}.`, "bad_request", 409);
  }
  const pending = submissions.filter((s: any) => s.status === "pending");
  const currentPending = pending[pending.length - 1];
  if (!currentPending || currentPending.id !== input.submissionId) {
    throw new WorkflowError(
      `Submission ${input.submissionId} is not the current pending submission.`,
      "not_pending",
      409,
    );
  }
  if (requiresReviewerApproval(session.completionPolicy)) {
    if (!input.diffSha256 || input.diffSha256 !== currentPending.diffSha256) {
      throw new WorkflowError(`Submission ${input.submissionId} diff hash is stale.`, "stale_submission", 409);
    }
    if (!input.reviewEpoch || input.reviewEpoch !== currentPending.reviewEpoch || input.reviewEpoch !== session.reviewEpoch) {
      throw new WorkflowError(`Submission ${input.submissionId} review epoch is stale.`, "stale_submission", 409);
    }
  }

  if (input.verdict === "approve") {
    if (isMigrationConflictBlocked(db, { sessionId: input.sessionId })) {
      throw new WorkflowError(
        `Session ${input.sessionId} has unresolved duplicate-continuation migration conflicts; reconcile before approving.`,
        "conflict",
        409,
      );
    }
    const coverageBlock = reviewCoverageApprovalBlock(
      currentPending.coverage,
      input.acceptIncompleteCoverage === true,
    );
    if (coverageBlock) throw new WorkflowError(`Submission ${input.submissionId}: ${coverageBlock}`, "conflict", 409);
  }

  let approvalLeaseRoot: string | undefined;
  if (input.verdict === "approve") {
    approvalLeaseRoot = await resolveApprovalLeaseRoot(deps, session);
    if (approvalLeaseRoot) {
      const leaseBlock = approvalLeaseBlock(
        workSessions.getActiveWorkspaceLease(approvalLeaseRoot),
        input.sessionId,
        session.workspaceSessionId,
      );
      if (leaseBlock) throw new WorkflowError(leaseBlock, "conflict", 409);
    }
  }

  if (input.verdict === "approve" && (session.taskKind === "audit" || session.taskContract?.requireCompleteReport || session.taskContract?.reportDepth === "full")) {
    const missionPacket = missionLedger?.getPacket(input.sessionId);
    const missionReceipt = missionLedger?.getResultReceipt(input.sessionId);
    const directReportEvent = readBoundDirectAuditReport(eventStore, currentPending);
    assertDirectAuditApproval(deps, session, currentPending);
    const producer = resolveSubmissionProducerRun(agentRegistry, input.sessionId, currentPending);
    const auditCompletion = evaluateWorkSessionAuditCompletion({
      session,
      run: producer.run,
      producerMismatchReason: producer.mismatchReason,
      latestSubmission: currentPending,
      observedToolEvents: workSessions.getSuccessfulInspectionEvents?.(input.sessionId)
        ?? workSessions.getAllToolEvents(input.sessionId),
      executionToolEvents: workSessions.getExecutionToolEvents?.(input.sessionId),
      criterionStates: missionPacket?.criterionStates,
      evidenceIds: missionReceipt?.verificationEvidenceIds,
      completionReportId: missionReceipt?.completionReport?.id ?? directReportEvent?.id,
      allowPendingSessionApproval: true,
    });
    if (!auditCompletion.completionEligible) {
      throw new WorkflowError(
        `Audit completion requirements not met: ${auditCompletion.blockingReasons.join("; ")}`,
        "conflict",
        409,
      );
    }
  }

  if (requiresReviewerApproval(session.completionPolicy) && input.verdict === "approve") {
    const pendingSnapshot: WorkspaceSnapshot | undefined = currentPending.snapshotKind && currentPending.snapshotRef
      ? { kind: currentPending.snapshotKind, ref: currentPending.snapshotRef, createdAt: currentPending.createdAt }
      : currentPending.snapshotCommit
        ? { kind: "git", ref: currentPending.snapshotCommit, createdAt: currentPending.createdAt }
        : undefined;
    const missionApproval = missionLedger?.canApprove(input.sessionId, {
      submissionId: currentPending.id,
      snapshotCommit: currentPending.snapshotCommit,
      reviewEpoch: currentPending.reviewEpoch,
    });
    if (missionApproval && !missionApproval.allowed) {
      throw new WorkflowError(`Mission approval predicate failed: ${missionApproval.reasons.join("; ")}`, "conflict", 409);
    }
    const expectedReportHash = missionLedger?.getCompletionReportHash(input.sessionId, {
      submissionId: currentPending.id,
      snapshotCommit: currentPending.snapshotCommit,
      reviewEpoch: currentPending.reviewEpoch,
    });
    if (expectedReportHash && input.completionReportSha256 !== expectedReportHash) {
      throw new WorkflowError("Completion report hash is missing or stale for this approval.", "stale_submission", 409);
    }
    if (!workspaces || !reviewCheckpoints) {
      throw new WorkflowError(
        "Workspace/review-checkpoint service unavailable; cannot verify submission snapshot.",
        "server_error",
        500,
      );
    }
    const ws = workspaces.getWorkspace(session.workspaceSessionId);
    if (!pendingSnapshot) {
      throw new WorkflowError(`Submission ${input.submissionId} has no bound workspace snapshot.`, "stale_submission", 409);
    }
    const currentMatches = typeof reviewCheckpoints.assertSnapshotMatches === "function"
      ? await reviewCheckpoints.assertSnapshotMatches({
          workspaceId: session.workspaceSessionId,
          root: ws.root,
          expected: pendingSnapshot,
        })
      : (await reviewCheckpoints.reviewChangesAgainstCommit({
          workspaceId: session.workspaceSessionId,
          root: ws.root,
          baselineCommit: pendingSnapshot.ref,
        })).summary.files === 0;
    if (!currentMatches) {
      throw new WorkflowError(
        `Workspace snapshot changed since submission ${input.submissionId}; cannot approve a stale submission. Submit a fresh review.`,
        "stale_submission",
        409,
      );
    }
  }

  let approvalCoverage = currentPending.coverage;
  if (input.verdict === "approve" && reviewCheckpoints
    && typeof reviewCheckpoints.checkpointCoverage === "function" && workspaces) {
    const wsForCoverage = workspaces.getWorkspace(session.workspaceSessionId);
    try {
      approvalCoverage = await reviewCheckpoints.checkpointCoverage({
        workspaceId: session.workspaceSessionId,
        root: wsForCoverage.root,
        workSessionId: session.id,
      });
    } catch (error) {
      const code = (error as { code?: unknown } | undefined)?.code;
      approvalCoverage = {
        status: "unknown",
        backend: "unknown",
        uncoveredPaths: [],
        reasons: ["Coverage revalidation failed at approval; the submission requires a new successful assessment."],
        assessedAt: new Date().toISOString(),
        errorCode: typeof code === "string" && /^[A-Za-z0-9_:-]{1,80}$/.test(code) ? code : "classification_failed",
      };
    }
    const freshBlock = reviewCoverageApprovalBlock(
      approvalCoverage,
      input.acceptIncompleteCoverage === true,
    );
    if (freshBlock) throw new WorkflowError(`Submission ${input.submissionId}: ${freshBlock}`, "conflict", 409);
  }

  // The earlier snapshot check precedes an async coverage assessment. For
  // direct audits compare again after that assessment, immediately before
  // the feedback commit (the transaction rechecks durable epoch/receipts).
  if (input.verdict === "approve" && session.submittedBy === "direct-audit") {
    if (!reviewCheckpoints || !workspaces || !currentPending.snapshotKind || !currentPending.snapshotRef
      || !await reviewCheckpoints.assertSnapshotMatches({
        workspaceId: session.workspaceSessionId, root: workspaces.getWorkspace(session.workspaceSessionId).root,
        expected: { kind: currentPending.snapshotKind, ref: currentPending.snapshotRef, createdAt: currentPending.createdAt },
      })) throw new WorkflowError("Direct audit source changed during approval assessment.", "stale_submission", 409);
  }

  validateAllowedNextActions(input.allowedNextActions);
  const resolvedAllowed = resolveAllowedNextActions(input);
  const nextStatus =
    input.verdict === "approve"
      ? "approved"
      : input.verdict === "reject"
        ? "rejected"
        : "changes_requested";

  if (input.verdict === "changes_requested" && deps.interruptWorkSessionForCorrection) {
    try {
      await deps.interruptWorkSessionForCorrection(input.sessionId);
    } catch (error) {
      throw new WorkflowError(
        `Cannot request changes until the prior work-session processes are confirmed stopped: ${error instanceof Error ? error.message : String(error)}`,
        "conflict",
        409,
      );
    }
  }

  return {
    session,
    currentPending,
    approvalLeaseRoot,
    approvalCoverage,
    resolvedAllowed,
    nextStatus,
  };
}
