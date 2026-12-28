import { readBoundDirectAuditReport, directAuditRecordProblem } from "../mission/direct-audit-receipt.js";
import type { WorkSession, WorkSessionSubmission } from "../work-sessions/types.js";
import { WorkflowError, assertReviewPolicyAtCommit, type ReviewWorkflowDeps } from "./types.js";

/** Internal-only verification of evidence already bound by an authorized report
 * submitter. Does not grant the approving principal read access to origins. */
export function assertDirectAuditApproval(
  deps: ReviewWorkflowDeps, session: WorkSession, submission: WorkSessionSubmission,
): void {
  if (session.submittedBy !== "direct-audit") return;
  const event = readBoundDirectAuditReport(deps.eventStore, submission);
  if (!event || event.payload.reportVersion !== 2 || session.reviewEpoch !== submission.reviewEpoch
    || session.latestSubmission?.id !== submission.id) {
    throw new WorkflowError("No current v2 direct-audit receipt is bound to this exact review epoch.", "conflict", 409);
  }
  const problem = directAuditRecordProblem({
    deps, session, summaryJson: submission.summaryJson,
    source: { kind: submission.snapshotKind, ref: submission.snapshotRef },
    observedToolEvents: deps.workSessions.getSuccessfulInspectionEvents?.(session.id)
      ?? deps.workSessions.getAllToolEvents(session.id),
    authorizeOrigin: () => true,
    expectedSha256: String(event.payload.reportSha256), expectedCoverageSha256: String(event.payload.coverageSha256),
    expectedSummary: String(event.payload.summary),
  });
  if (problem) throw new WorkflowError(problem, "conflict", 409);
}

/** Recheck durable evidence inside the same transaction that commits feedback. */
export function assertDirectAuditApprovalAtCommit(
  deps: ReviewWorkflowDeps, session: WorkSession, expected: WorkSessionSubmission,
): void {
  if (session.submittedBy !== "direct-audit") return;
  const current = deps.workSessions.get(session.id);
  if (!current || current.status !== "awaiting_review" || current.reviewEpoch !== expected.reviewEpoch
    || current.latestSubmission?.id !== expected.id || current.latestSubmission.status !== "pending") {
    throw new WorkflowError("Direct audit submission changed before approval.", "stale_submission", 409);
  }
  assertDirectAuditApproval(deps, current, current.latestSubmission);
}

/** Commit-time authority for all settlement, plus exact audit verification for approval. */
export function assertFeedbackCommitAuthority(
  deps: ReviewWorkflowDeps, session: WorkSession, expected: WorkSessionSubmission, approving: boolean,
): void {
  assertReviewPolicyAtCommit(deps.workSessions.get(session.id), session);
  if (approving) assertDirectAuditApprovalAtCommit(deps, session, expected);
}
