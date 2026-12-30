/**
 * Atomic review feedback & continuation commit service (R-005).
 *
 * CRITICAL INVARIANT: every durable write (feedback, handoff/browser-turn
 * settlement, terminal event, worker handoff + continuation + outbox,
 * `onBeforeCommit`) executes inside ONE SQLite transaction — never split.
 */
import type { EventStoreEvent } from "../event-log.js";
import type { ReviewHandoff } from "../review-handoff/route-store.js";
import type { InvocationSettlementReceipt } from "../reviewer-invocation/types.js";
import { commitPreparedWorkSessionHandoff } from "../work-session-handoff/service.js";
import { enqueueExternalWorkflowEvent } from "../reviewer-invocation/external-events.js";
import { recordInvocationSettlementReceiptTx, settleInvocationInFeedbackTx, type SettledInvocationTxState } from "./invocation-settlement-tx.js";
import { validateFeedbackPreflight } from "./feedback-validation.js";
import { assertFeedbackCommitAuthority } from "./direct-audit-approval.js";
import { requireCurrentReviewClaim } from "./review-claim-authority.js";
import { WorkflowError, type ProvideFeedbackInput, type ProvideFeedbackResult, type ReviewWorkflowDeps } from "./types.js";
import { buildBeforeCommitPayload, projectFeedbackResponse } from "./feedback-response-projection.js";
import { approvalLeaseBlock, withWorkspaceBoundary } from "./workspace-boundary.js";

export function createFeedbackService(deps: ReviewWorkflowDeps) {
  const {
    workSessions,
    eventStore,
    continuationManager,
    agentRegistry,
    db,
    workspaces,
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
      assertFeedbackCommitAuthority(deps, session, currentPending, input.verdict === "approve");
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
      let settledInvocation: SettledInvocationTxState | undefined;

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

      // K-WAKE-R2-007 & K-WAKE-R3-010: Revalidate external reviewer invocation authority
      // AND exact canonical resource binding INSIDE the SQLite commit transaction.
      if (input.invocationSettlement) {
        settledInvocation = settleInvocationInFeedbackTx({
          db, reviewRoutes, workspaces, extraProtectedPaths: deps.extraProtectedPaths,
          invocationSettlement: input.invocationSettlement,
          reviewerPrincipalId: input.reviewerPrincipalId, sessionId: input.sessionId,
          submissionId: input.submissionId, reviewEpoch: currentPending.reviewEpoch, verdict: input.verdict, validatedClaim,
        });
      }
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

      const effectiveReviewerId = input.reviewerPrincipalId?.trim() || input.reviewerId?.trim() || undefined;
      const feedback = workSessions.submitFeedback({
        workSessionId: input.sessionId,
        submissionId: input.submissionId,
        verdict: input.verdict,
        comments: input.comments,
        requiredActions: input.requiredActions,
        allowedNextActions: resolvedAllowed,
        reviewerId: effectiveReviewerId,
        completionReportSha256: input.completionReportSha256,
      });

      let settlementReceipt: InvocationSettlementReceipt | undefined;
      if (input.invocationSettlement && settledInvocation) {
        settlementReceipt = recordInvocationSettlementReceiptTx({
          settled: settledInvocation,
          invocationSettlement: input.invocationSettlement,
          submissionId: input.submissionId,
          reviewEpoch: currentPending.reviewEpoch,
          feedbackId: feedback.id,
          verdict: input.verdict,
          actorKind: input.actorKind,
          committedHandoff,
        });
      }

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
          reviewerId: effectiveReviewerId,
          invocationOrigin: input.invocationOrigin,
          ...(input.reviewerPrincipalId ? { reviewerPrincipalId: input.reviewerPrincipalId } : {}),
          ...(input.reviewerOwnerContextId ? { reviewerOwnerContextId: input.reviewerOwnerContextId } : {}),
          ...(input.actorKind ? { actorKind: input.actorKind } : {}),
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
          payload: {
            runId: correlatedRun?.runId,
            verdict: input.verdict,
            invocationOrigin: input.invocationOrigin,
            ...(effectiveReviewerId ? { reviewerId: effectiveReviewerId } : {}),
            ...(input.reviewerPrincipalId ? { reviewerPrincipalId: input.reviewerPrincipalId } : {}),
            ...(input.actorKind ? { actorKind: input.actorKind } : {}),
          },
        });
        const completedAtIso = new Date().toISOString();
        enqueueExternalWorkflowEvent(db.sqlite, {
          eventId: `ws_completed_${input.sessionId}_${nextStatus}`,
          eventType: "work_session.completed",
          classification: "lifecycle",
          workSessionId: input.sessionId,
          workspaceSessionId: session.workspaceSessionId,
          aggregateId: input.sessionId,
          aggregateRevision: currentPending.reviewEpoch,
          occurredAt: completedAtIso,
          ...(committedHandoff?.routeId ? { routeId: committedHandoff.routeId } : {}),
          ...(committedHandoff?.routeEpoch !== undefined ? { routeEpoch: committedHandoff.routeEpoch } : {}),
          payload: {
            status: nextStatus,
            verdict: input.verdict,
            submissionId: input.submissionId,
            reviewEpoch: currentPending.reviewEpoch,
          },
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
        input.onBeforeCommit(buildBeforeCommitPayload({
          feedback,
          status: nextStatus,
          verdict: input.verdict,
          submissionId: input.submissionId,
          committedHandoff,
          committedWorkerHandoff,
        }));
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
        settlementReceipt,
      };
    })();
    eventStore.publishEvents(publishQueue);

    if (result.settledFreshTargets.length > 0 && onBrowserTargetsSettled) {
      await onBrowserTargetsSettled(result.settledFreshTargets).catch(() => undefined);
    }

    return projectFeedbackResponse({ status: nextStatus, verdict: input.verdict, submissionId: input.submissionId }, result);
  }

  return async function provideFeedback(input: ProvideFeedbackInput): Promise<ProvideFeedbackResult> {
    if (input.verdict !== "approve") return provideFeedbackInner(input);
    return withWorkspaceBoundary(deps, input.sessionId, () => provideFeedbackInner(input));
  };
}
