/**
 * Supervisor approval service — owns the automatic approval decision when
 * the durable mission predicate allows completion.
 *
 * Extracted from src/server/acp-runtime.ts onApprove closure.
 * Authority: consume only qualifying mission evidence bound to the exact
 * current submission, snapshot, and review epoch. Never approve without
 * a matching canApprove result.
 */
import type { MissionLedger } from "../mission-ledger.js";
import type { WorkSessionManager } from "../work-sessions.js";
import type { ReviewWorkflowService } from "../review-workflow.js";
import { submissionSnapshotFields } from "./decision-engine.js";

export interface ApprovalServiceDeps {
  missionLedger: MissionLedger;
  workSessions: WorkSessionManager;
  reviewWorkflow: ReviewWorkflowService;
}

export class ApprovalService {
  private deps: ApprovalServiceDeps;

  constructor(deps: ApprovalServiceDeps) {
    this.deps = deps;
  }

  /**
   * Attempt automatic approval for a work session.
   * Throws if no current submission exists or canApprove denies.
   */
  async approveIfAuthorized(workSessionId: string): Promise<void> {
    const { missionLedger, workSessions, reviewWorkflow } = this.deps;
    const session = workSessions.get(workSessionId);
    const latest = session?.latestSubmission;
    if (!session || !latest?.id) {
      throw new Error("Cannot automatically approve without a current submission.");
    }
    const approval = missionLedger.canApprove(workSessionId, {
      submissionId: latest.id,
      ...submissionSnapshotFields(latest),
      reviewEpoch: latest.reviewEpoch,
    });
    if (!approval.allowed) {
      throw new Error(`Automatic approval blocked: ${approval.reasons.join("; ")}`);
    }
    await reviewWorkflow.provideFeedback({
      sessionId: workSessionId,
      submissionId: latest.id,
      diffSha256: latest.diffSha256,
      reviewEpoch: latest.reviewEpoch,
      verdict: "approve",
      comments: "Automatically approved after current trusted mission verification.",
      invocationOrigin: "internal_supervisor",
      actorKind: "internal_supervisor",
      reviewerId: `supervisor:${workSessionId}`,
      completionReportSha256: missionLedger.getCompletionReportHash(workSessionId, {
        submissionId: latest.id,
        ...submissionSnapshotFields(latest),
        reviewEpoch: latest.reviewEpoch,
      }),
    });
  }
}

export function createApprovalService(deps: ApprovalServiceDeps): ApprovalService {
  return new ApprovalService(deps);
}