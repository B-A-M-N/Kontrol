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
import { recordInvocationSettlementReceiptTx, settleInvocationInFeedbackTx, type SettledInvocationTxState } from "./invocation-settlement-tx.js";
import { validateFeedbackPreflight } from "./feedback-validation.js";
import { assertFeedbackCommitAuthority } from "./direct-audit-approval.js";
import { requireCurrentReviewClaim } from "./review-claim-authority.js";
import { WorkflowError, type ProvideFeedbackInput, type ProvideFeedbackResult, type ReviewWorkflowDeps } from "./types.js";
import { buildBeforeCommitPayload, buildFeedbackEventPayload, buildTerminalFeedbackEventPayload, projectFeedbackResponse } from "./feedback-response-projection.js";
import { approvalLeaseBlock, withWorkspaceBoundary } from "./workspace-boundary.js";
import { isMigrationConflictBlocked } from "../mcp-origin/migration-conflicts.js";
import {
  commitPreparedOriginTransferTx,
  enqueueOriginContinuationDeliveryTx,
  enqueueTerminalOriginNoticeTx,
  resolveContinuationTargetKindTx,
  resolveSubmissionOriginContextTx,
  settleParticipantClaimsOnTerminalFeedbackTx,
} from "./feedback-origin-delivery.js";

export function createFeedbackService(deps: ReviewWorkflowDeps) {
  const {
    workSessions, eventStore, continuationManager, agentRegistry, db, workspaces,
    missionLedger, dispatchOutbox, reviewRoutes, reviewBrowserJobs, onBrowserTargetsSettled,
  } = deps;

  async function provideFeedbackInner(input: ProvideFeedbackInput): Promise<ProvideFeedbackResult> {
    const { session, currentPending, approvalLeaseRoot, approvalCoverage, resolvedAllowed, nextStatus } = await validateFeedbackPreflight(deps, input);

    const publishQueue: EventStoreEvent[] = [];
    const appendWorkflowEvent = (event: Parameters<typeof eventStore.appendEvent>[0]) => {
      const appended = eventStore.appendEvent(event, { publish: false });
      publishQueue.push(appended);
      return appended;
    };

    const result = db.sqlite.transaction(() => {
      assertFeedbackCommitAuthority(deps, session, currentPending, input.verdict === "approve");
      // Corrective Review 95884e88 Item 2: Recheck unresolved migration conflicts
      // INSIDE the feedback commit transaction (fail closed on storage errors).
      if (isMigrationConflictBlocked(db, { sessionId: input.sessionId })) {
        throw new WorkflowError(
          `Session ${input.sessionId} has unresolved duplicate-continuation migration conflicts; reconcile before committing review feedback.`,
          "conflict",
          409,
        );
      }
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
        payload: buildFeedbackEventPayload(input, {
          feedbackId: feedback.id,
          reviewedDiffHash: currentPending.diffSha256,
          allowedNextActions: resolvedAllowed,
          effectiveReviewerId,
          acceptedCoveragePaths,
        }),
      });

      const originCtx = resolveSubmissionOriginContextTx(deps, input, session, correlatedRun);
      let originDeliveryId: string | undefined;
      let destinationOriginId: string | undefined;
      let destinationOriginGeneration: number | undefined;

      if (input.verdict !== "changes_requested") {
        ({ originDeliveryId, destinationOriginId, destinationOriginGeneration } = enqueueTerminalOriginNoticeTx(
          originCtx, input, session, currentPending, feedback.id, correlatedRun,
        ));
        appendWorkflowEvent({
          type: input.verdict === "approve" ? "agent.run.approved" : "agent.run.rejected",
          sessionId: input.sessionId,
          payload: buildTerminalFeedbackEventPayload(input, { runId: correlatedRun?.runId, effectiveReviewerId }),
        });
        settleParticipantClaimsOnTerminalFeedbackTx(
          db, input.sessionId, session.workspaceSessionId, input.submissionId, currentPending.reviewEpoch, nextStatus, input.verdict, committedHandoff,
        );
      }

      let continuationId: string | undefined;
      let createdContinuation;
      let committedWorkerHandoff: ProvideFeedbackResult["workerHandoff"];
      if (input.verdict === "changes_requested") {
        let transferId: string | undefined;
        let resolvedOriginId = originCtx.defaultOriginId;
        let resolvedOriginGeneration = originCtx.defaultOriginGeneration;

        if (input.preparedHandoff) {
          const handoffCommitted = commitPreparedWorkSessionHandoff(
            { workSessions, agentRegistry, eventStore, continuationManager, missionLedger },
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
          transferId = handoffCommitted.transferId;
        } else if (input.preparedOriginTransfer) {
          const committed = commitPreparedOriginTransferTx(deps, originCtx, input, appendWorkflowEvent);
          resolvedOriginId = committed.resolvedOriginId;
          resolvedOriginGeneration = committed.resolvedOriginGeneration;
          transferId = committed.transferId;
          committedWorkerHandoff = committed.committedWorkerHandoff;
        }

        const targetKind = resolveContinuationTargetKindTx(deps, input, originCtx, correlatedRun, resolvedOriginId);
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
          targetKind,
          ...(targetKind === "mcp_origin" && resolvedOriginId ? {
            targetOriginId: resolvedOriginId,
            targetOriginGeneration: resolvedOriginGeneration,
          } : {}),
          sourceSubmissionId: input.submissionId,
          ...(transferId ? { transferId } : {}),
        });
        continuationId = createdContinuation.id;

        ({ originDeliveryId, destinationOriginId, destinationOriginGeneration } = enqueueOriginContinuationDeliveryTx(
          originCtx, input, session, currentPending, {
            continuationId: createdContinuation.id,
            feedbackId: feedback.id,
            targetKind,
            resolvedOriginId,
            resolvedOriginGeneration,
            transferId,
            resolvedAllowed,
          },
        ));
        const contPayload = {
          continuationId: createdContinuation.id,
          runId: correlatedRun?.runId,
          targetKind,
          ...(destinationOriginId ? { destinationOriginId, destinationOriginGeneration, originDeliveryId } : {}),
        };
        appendWorkflowEvent({ type: "continuation.created", sessionId: input.sessionId, payload: contPayload });
        dispatchOutbox?.enqueue({
          eventType: "continuation.ready",
          aggregateId: createdContinuation.id,
          aggregateRevision: createdContinuation.reviewEpoch,
          payload: { sessionId: input.sessionId, revision: createdContinuation.reviewEpoch, ...contPayload },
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
        originDeliveryId,
        destinationOriginId,
        destinationOriginGeneration,
      };
    })();
    eventStore.publishEvents(publishQueue);

    if (result.settledFreshTargets.length > 0 && onBrowserTargetsSettled) {
      await onBrowserTargetsSettled(result.settledFreshTargets).catch(() => undefined);
    }

    return {
      ...projectFeedbackResponse({ status: nextStatus, verdict: input.verdict, submissionId: input.submissionId }, result),
      ...(result.originDeliveryId ? { originDeliveryId: result.originDeliveryId } : {}),
      ...(result.destinationOriginId ? { destinationOriginId: result.destinationOriginId } : {}),
      ...(result.destinationOriginGeneration !== undefined ? { destinationOriginGeneration: result.destinationOriginGeneration } : {}),
    };
  }

  return async function provideFeedback(input: ProvideFeedbackInput): Promise<ProvideFeedbackResult> {
    if (input.verdict !== "approve") return provideFeedbackInner(input);
    return withWorkspaceBoundary(deps, input.sessionId, () => provideFeedbackInner(input));
  };
}
