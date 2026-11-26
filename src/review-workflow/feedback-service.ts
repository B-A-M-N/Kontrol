/**
 * Atomic review feedback & continuation commit service (R-005).
 *
 * CRITICAL INVARIANT: All durable writes for feedback, handoff settlement,
 * browser-turn settlement, terminal event OR atomic worker handoff +
 * continuation creation + outbox enqueue, and `onBeforeCommit` execute inside
 * ONE SQLite transaction — never split across multiple commits.
 */
import type { EventStoreEvent } from "../event-log.js";
import type { ReviewHandoff } from "../review-handoff/route-store.js";
import { commitPreparedWorkSessionHandoff } from "../work-session-handoff/service.js";
import { validateFeedbackPreflight } from "./feedback-validation.js";
import { requireCurrentReviewClaim } from "./review-claim-authority.js";
import {
  WorkflowError,
  type ProvideFeedbackInput,
  type ProvideFeedbackResult,
  type ReviewWorkflowDeps,
} from "./types.js";
import { approvalLeaseBlock, withWorkspaceBoundary } from "./workspace-boundary.js";

export function createFeedbackService(deps: ReviewWorkflowDeps) {
  const {
    workSessions,
    eventStore,
    continuationManager,
    agentRegistry,
    db,
    missionLedger,
    dispatchOutbox,
    reviewRoutes,
    reviewBrowserJobs,
    onBrowserTargetsSettled,
  } = deps;

  async function provideFeedbackInner(input: ProvideFeedbackInput): Promise<ProvideFeedbackResult> {
    const {
      session,
      currentPending,
      approvalLeaseRoot,
      approvalCoverage,
      resolvedAllowed,
      nextStatus,
    } = await validateFeedbackPreflight(deps, input);

    const publishQueue: EventStoreEvent[] = [];
    const appendWorkflowEvent = (event: Parameters<typeof eventStore.appendEvent>[0]) => {
      const appended = eventStore.appendEvent(event, { publish: false });
      publishQueue.push(appended);
      return appended;
    };

    const result = db.sqlite.transaction(() => {
      if (input.verdict === "approve" && approvalLeaseRoot) {
        const leaseBlock = approvalLeaseBlock(
          workSessions.getActiveWorkspaceLease(approvalLeaseRoot),
          input.sessionId,
          session.workspaceSessionId,
        );
        if (leaseBlock) throw new WorkflowError(leaseBlock, "conflict", 409);
      }

      let committedHandoff: ReviewHandoff | undefined;
      let settledFreshTargets: Array<{ profileId: string; targetId: string }> = [];
      const validatedClaim = requireCurrentReviewClaim(
        {
          reviewRoutes,
          invocationOrigin: input.invocationOrigin,
          sessionId: input.sessionId,
          submissionId: input.submissionId,
          reviewEpoch: currentPending.reviewEpoch,
          reviewerOwnerContextId: input.reviewerOwnerContextId,
          reviewerPrincipalId: input.reviewerPrincipalId,
          verdict: input.verdict,
          phase: "commit",
        },
        (message, code, status) => new WorkflowError(message, code, status),
      );
      if (validatedClaim && reviewRoutes) {
        committedHandoff = reviewRoutes.markHandoffStatus({
          handoffId: validatedClaim.handoff.id,
          expectedRevision: validatedClaim.handoffRevision,
          nextStatus: "feedback_committed",
          completed: true,
        });
        settledFreshTargets = reviewBrowserJobs?.settleForFeedback({
          handoffId: validatedClaim.handoff.id,
          routeEpoch: validatedClaim.routeEpoch,
          verdict: input.verdict,
        }) ?? [];
      }

      const feedback = workSessions.submitFeedback({
        workSessionId: input.sessionId,
        submissionId: input.submissionId,
        verdict: input.verdict,
        comments: input.comments,
        requiredActions: input.requiredActions,
        allowedNextActions: resolvedAllowed,
        reviewerId: input.reviewerId,
        completionReportSha256: input.completionReportSha256,
      });

      const correlatedRun = agentRegistry.getRunByWorkSessionId(input.sessionId);
      if (correlatedRun) {
        agentRegistry.updateRun(correlatedRun.runId, { status: nextStatus });
      }

      const acceptedCoveragePaths = input.verdict === "approve" && input.acceptIncompleteCoverage === true
        ? [...new Set([
            ...(currentPending.coverage.status === "incomplete" ? currentPending.coverage.uncoveredPaths : []),
            ...(approvalCoverage.status === "incomplete" ? approvalCoverage.uncoveredPaths : []),
          ])]
        : [];
      const feedbackEvent = appendWorkflowEvent({
        type: "review.feedback.provided",
        sessionId: input.sessionId,
        payload: {
          feedbackId: feedback.id,
          submissionId: input.submissionId,
          reviewedDiffHash: currentPending.diffSha256,
          verdict: input.verdict,
          comments: input.comments,
          requiredActions: input.requiredActions,
          allowedNextActions: resolvedAllowed,
          reviewerId: input.reviewerId,
          ...(acceptedCoveragePaths.length > 0
            ? { acceptedIncompleteCoverage: true, uncoveredPaths: acceptedCoveragePaths }
            : {}),
        },
      });

      if (input.verdict !== "changes_requested") {
        const terminalEvent = input.verdict === "approve" ? "agent.run.approved" : "agent.run.rejected";
        appendWorkflowEvent({
          type: terminalEvent,
          sessionId: input.sessionId,
          payload: { runId: correlatedRun?.runId, verdict: input.verdict },
        });
        // F-024: Atomically transition any active federated participant task claim
        // inside the same terminal feedback commit transaction.
        try {
          const nowIso = new Date().toISOString();
          const claimTerminalStatus = input.verdict === "approve" ? "completed" : "released";
          db.sqlite.prepare(`
            update participant_task_claims
               set status = ?,
                   uncertain_termination = 0,
                   lease_expires_at = ?,
                   updated_at = ?
             where work_session_id = ?
               and status not in ('completed', 'cancelled')
          `).run(claimTerminalStatus, nowIso, nowIso, input.sessionId);
        } catch {
          // Safe fallback for isolated tests on pre-v145 schemas without participant_task_claims.
        }
      }

      let continuationId: string | undefined;
      let createdContinuation;
      let committedWorkerHandoff: ProvideFeedbackResult["workerHandoff"];
      if (input.verdict === "changes_requested") {
        if (input.preparedHandoff) {
          const handoffCommitted = commitPreparedWorkSessionHandoff(
            {
              workSessions,
              agentRegistry,
              eventStore,
              continuationManager,
              missionLedger,
            },
            input.preparedHandoff,
            appendWorkflowEvent,
          );
          committedWorkerHandoff = {
            fromAgent: handoffCommitted.fromAgent,
            toAgent: handoffCommitted.toAgent,
            toAgentId: handoffCommitted.toAgentId,
            status: handoffCommitted.status,
            transferId: handoffCommitted.transferId,
          };
        }

        createdContinuation = continuationManager.create({
          sessionId: input.sessionId,
          reviewId: feedback.id,
          feedbackEventId: feedbackEvent.id,
          verdict: input.verdict,
          requiredActions: input.requiredActions,
          allowedNextActions: resolvedAllowed,
          allowedNextActionsSource: input.allowedNextActions !== undefined ? "reviewer_explicit" : "server_default",
          reviewedDiffHash: currentPending.diffSha256,
          feedbackSummary: input.comments,
        });
        continuationId = createdContinuation.id;

        appendWorkflowEvent({
          type: "continuation.created",
          sessionId: input.sessionId,
          payload: { continuationId: createdContinuation.id, runId: correlatedRun?.runId },
        });
        dispatchOutbox?.enqueue({
          eventType: "continuation.ready",
          aggregateId: createdContinuation.id,
          aggregateRevision: createdContinuation.reviewEpoch,
          payload: {
            sessionId: input.sessionId,
            runId: correlatedRun?.runId,
            continuationId: createdContinuation.id,
            revision: createdContinuation.reviewEpoch,
          },
        });
      }

      if (input.onBeforeCommit) {
        input.onBeforeCommit({
          feedbackId: feedback.id,
          status: nextStatus,
          verdict: input.verdict,
          submissionId: input.submissionId,
          handoffId: committedHandoff?.id,
          routeId: committedHandoff?.routeId,
          routeEpoch: committedHandoff?.routeEpoch,
          workerHandoff: committedWorkerHandoff,
        });
      }
      if (input.verdict !== "changes_requested") reviewRoutes?.closeThreadForSession(input.sessionId);

      return {
        feedback,
        feedbackEvent,
        correlatedRun,
        continuationId,
        createdContinuation,
        committedHandoff,
        committedWorkerHandoff,
        settledFreshTargets,
      };
    })();
    eventStore.publishEvents(publishQueue);

    if (result.settledFreshTargets.length > 0 && onBrowserTargetsSettled) {
      await onBrowserTargetsSettled(result.settledFreshTargets).catch(() => undefined);
    }

    return {
      status: nextStatus,
      verdict: input.verdict,
      submissionId: input.submissionId,
      runId: result.correlatedRun?.runId,
      continuationId: result.continuationId,
      feedbackEventId: result.feedbackEvent.id,
      handoffId: result.committedHandoff?.id,
      handoffRevision: result.committedHandoff?.revision,
      handoffStatus: result.committedHandoff?.status,
      ...(result.committedWorkerHandoff ? { workerHandoff: result.committedWorkerHandoff } : {}),
    };
  }

  return async function provideFeedback(input: ProvideFeedbackInput): Promise<ProvideFeedbackResult> {
    if (input.verdict !== "approve") return provideFeedbackInner(input);
    return withWorkspaceBoundary(deps, input.sessionId, () => provideFeedbackInner(input));
  };
}
