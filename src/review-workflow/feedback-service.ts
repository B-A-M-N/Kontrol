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
import { buildBeforeCommitPayload, buildFeedbackEventPayload, buildTerminalFeedbackEventPayload, projectFeedbackResponse } from "./feedback-response-projection.js";
import { approvalLeaseBlock, withWorkspaceBoundary } from "./workspace-boundary.js";
import { createMcpOriginStore } from "../mcp-origin/origin-store.js";
import { createOriginReturnInboxStore } from "../mcp-origin/return-inbox-store.js";
import { isMigrationConflictBlocked } from "../mcp-origin/migration-conflicts.js";
import type { ContinuationTargetKind } from "../mcp-origin/types.js";
import { shouldTolerateMissingTable } from "../db/schema-state.js";
import { isMissingTableError } from "./cancellation-proof.js";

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

      const originStore = createMcpOriginStore(db);
      const originInbox = createOriginReturnInboxStore(db);
      // P0-2 & P0-3 & Corrective Review E: Derive default return target strictly
      // from the immutable `submission_origin_links` record of the submission
      // being reviewed (NEVER last caller, active workspace, agent name, or
      // browser conversation). Allow a binding_generation bump ONLY on that
      // exact same originId; fail closed if a reviewed client session lacks
      // an immutable link or carries conflicting target evidence.
      const submissionOriginLink = originStore.getSubmissionOriginLink(input.submissionId);
      const liveSessionForOrigin = workSessions.get(input.sessionId) ?? session;
      const isReviewedClientOriginSession = Boolean(liveSessionForOrigin.activeOriginId || liveSessionForOrigin.authorOriginId);
      if (isReviewedClientOriginSession && !correlatedRun && !submissionOriginLink) {
        // Check if this is an intentional legacy pre-165 submission vs a corrupted/missing link.
        if (liveSessionForOrigin.requiredReviewTarget || liveSessionForOrigin.workflowMode === "kontrol_enforced") {
          throw new WorkflowError(
            `Immutable submission_origin_links record missing for submission ${input.submissionId} on enforced MCP-origin session ${input.sessionId}.`,
            "conflict",
            409,
          );
        }
      }
      const linkedOriginId = submissionOriginLink?.originId;
      const defaultOriginId = linkedOriginId
        ?? (!correlatedRun ? (liveSessionForOrigin.activeOriginId ?? liveSessionForOrigin.authorOriginId) : undefined);
      const defaultOriginRecord = defaultOriginId ? originStore.getOrigin(defaultOriginId) : undefined;
      if (linkedOriginId && defaultOriginRecord && defaultOriginRecord.id !== linkedOriginId) {
        throw new WorkflowError(
          `Origin link mismatch for submission ${input.submissionId}: expected ${linkedOriginId}.`,
          "conflict",
          409,
        );
      }
      // Allow generation bump ONLY on the same originId (e.g. after owner rebind).
      const defaultOriginGeneration = (defaultOriginRecord && defaultOriginRecord.id === defaultOriginId)
        ? Math.max(defaultOriginRecord.bindingGeneration, submissionOriginLink?.bindingGeneration ?? 1)
        : (submissionOriginLink?.bindingGeneration ?? liveSessionForOrigin.activeOriginGeneration ?? 1);

      let originDeliveryId: string | undefined;
      let destinationOriginId: string | undefined;
      let destinationOriginGeneration: number | undefined;

      if (input.verdict !== "changes_requested") {
        // P0-3 #1: Approval and rejection need replayable terminal notices for
        // MCP origins without creating a corrective work item.
        if (defaultOriginId && !correlatedRun) {
          const notice = originInbox.enqueueTerminalNotice({
            workSessionId: input.sessionId,
            workspaceSessionId: session.workspaceSessionId,
            feedbackId: feedback.id,
            sourceSubmissionId: input.submissionId,
            reviewEpoch: currentPending.reviewEpoch,
            verdict: input.verdict === "approve" ? "approve" : "reject",
            destinationOriginId: defaultOriginId,
            destinationGeneration: defaultOriginGeneration,
            snapshotKind: currentPending.snapshotKind,
            snapshotRef: currentPending.snapshotRef ?? currentPending.snapshotCommit,
            reviewedDiffHash: currentPending.diffSha256,
            summaryText: input.comments,
          });
          originDeliveryId = notice.id;
          destinationOriginId = notice.destinationOriginId;
          destinationOriginGeneration = notice.destinationGeneration;
        }
        appendWorkflowEvent({
          type: input.verdict === "approve" ? "agent.run.approved" : "agent.run.rejected",
          sessionId: input.sessionId,
          payload: buildTerminalFeedbackEventPayload(input, {
            runId: correlatedRun?.runId,
            effectiveReviewerId,
          }),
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
        } catch (err) {
          // Safe fallback ONLY for isolated tests on pre-v145 schemas without participant_task_claims.
          if (!isMissingTableError(err, "participant_task_claims")) throw err;
        }
      }

      let continuationId: string | undefined;
      let createdContinuation;
      let committedWorkerHandoff: ProvideFeedbackResult["workerHandoff"];
      if (input.verdict === "changes_requested") {
        let transferId: string | undefined;
        let resolvedOriginId = defaultOriginId;
        let resolvedOriginGeneration = defaultOriginGeneration;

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
          transferId = handoffCommitted.transferId;
        } else if (input.preparedOriginTransfer) {
          // P0-5 + Corrective Review D: Explicit reviewer-authorized transfer to
          // a verified alternate MCP origin. Revalidate destination origin binding
          // and accepted transfer invitation INSIDE the feedback commit tx, freeze
          // source origin, keep author_origin_id immutable, update active_origin_id
          // /generation, mark invitation committed, and move open inbox deliveries.
          const tr = input.preparedOriginTransfer;
          const destOriginLive = originStore.getOrigin(tr.toOriginId);
          if (
            !destOriginLive
            || destOriginLive.status !== "active"
            || destOriginLive.workSessionId !== input.sessionId
            || destOriginLive.bindingGeneration !== tr.toOriginGeneration
          ) {
            throw new WorkflowError(
              `Origin transfer failed: destination origin ${tr.toOriginId} (gen ${tr.toOriginGeneration}) is no longer active on session ${input.sessionId}.`,
              "conflict",
              409,
            );
          }
          // Corrective Review 95884e88 Item 4: Require an accepted, unexpired
          // owner transfer invitation even when invoked directly outside the
          // bridge, validate the entire exact tuple, and persist committed_transfer_id.
          if (!tr.invitationId) {
            throw new WorkflowError(
              `Origin transfer failed: an accepted owner transfer invitation (invitationId) is mandatory for MCP origin transfers.`,
              "conflict",
              409,
            );
          }
          const invCommitted = originStore.markTransferInvitationCommitted({
            invitationId: tr.invitationId,
            transferId: tr.transferId,
            workSessionId: input.sessionId,
            fromOriginId: tr.fromOriginId,
            fromOriginGeneration: tr.fromOriginGeneration,
            toOriginId: tr.toOriginId,
            toOriginGeneration: tr.toOriginGeneration,
          });
          if (!invCommitted) {
            throw new WorkflowError(
              `Origin transfer failed: transfer invitation ${tr.invitationId} is missing, expired, mismatched, or no longer accepted.`,
              "conflict",
              409,
            );
          }
          // Mark any matching durable transfer intent as committed inside the same tx.
          try {
            const nowCommitIso = new Date().toISOString();
            db.sqlite.prepare(`
              update origin_transfer_intents
                 set state = 'committed', updated_at = ?
               where id = ? and work_session_id = ? and state = 'quiescing_source'
            `).run(nowCommitIso, tr.transferId, input.sessionId);
          } catch (err) {
            if (!shouldTolerateMissingTable(db, err, "origin_transfer_intents", 166)) throw err;
          }
          const frozen = originStore.markOriginStatus({
            originId: tr.fromOriginId,
            expectedGeneration: tr.fromOriginGeneration,
            status: "transferred",
          });
          if (!frozen) {
            throw new WorkflowError(
              `Origin transfer failed: source origin ${tr.fromOriginId} (gen ${tr.fromOriginGeneration}) changed concurrently.`,
              "conflict",
              409,
            );
          }
          workSessions.updateOriginBinding?.(input.sessionId, {
            activeOriginId: tr.toOriginId,
            activeOriginGeneration: tr.toOriginGeneration,
          });
          originInbox.transferOpenDeliveries({
            workSessionId: input.sessionId,
            fromOriginId: tr.fromOriginId,
            toOriginId: tr.toOriginId,
            toOriginGeneration: tr.toOriginGeneration,
            transferId: tr.transferId,
          });
          appendWorkflowEvent({
            type: "session.handoff",
            sessionId: input.sessionId,
            payload: {
              transferId: tr.transferId,
              ...(tr.invitationId ? { invitationId: tr.invitationId } : {}),
              fromOriginId: tr.fromOriginId,
              fromOriginGeneration: tr.fromOriginGeneration,
              toOriginId: tr.toOriginId,
              toOriginGeneration: tr.toOriginGeneration,
              reason: tr.reason,
              state: "committed",
              contextTransferPacket: tr.contextTransferPacket,
              contextTransferSha256: tr.contextTransferSha256,
            },
          });
          appendWorkflowEvent({
            type: "session.handoff.state",
            sessionId: input.sessionId,
            payload: {
              transferId: tr.transferId,
              fromOriginId: tr.fromOriginId,
              toOriginId: tr.toOriginId,
              state: "committed",
            },
          });
          resolvedOriginId = tr.toOriginId;
          resolvedOriginGeneration = tr.toOriginGeneration;
          transferId = tr.transferId;
          committedWorkerHandoff = {
            fromAgent: tr.fromOriginId,
            toAgent: tr.toOriginId,
            toAgentId: tr.toOriginId,
            status: "requested",
            transferId: tr.transferId,
          };
        }

        // P0-3 #1 + Corrective Review E: Persist typed durable return target for
        // EVERY continuation. Never swallow arbitrary SQL errors; only ignore
        // missing-table errors on isolated pre-migration schemas. Fail closed on
        // conflicting target evidence (e.g. both an MCP origin link and an ACP run
        // unless an explicit handoff resolved the target).
        const isPeerPull = (() => {
          try {
            const row = db.sqlite.prepare(
              "select 1 from scheduled_jobs where work_session_id = ? and dispatch_target = 'peer_pull' limit 1",
            ).get(input.sessionId);
            return Boolean(row);
          } catch (err) {
            if (isMissingTableError(err, "scheduled_jobs")) return false;
            throw err;
          }
        })();
        const isParticipantSession = (() => {
          try {
            const row = db.sqlite.prepare(
              "select assigned_participant_id as pid from work_sessions where id = ? limit 1",
            ).get(input.sessionId) as { pid?: string | null } | undefined;
            return Boolean(row?.pid);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/no such column:\s*assigned_participant_id/i.test(msg)) return false;
            throw err;
          }
        })();
        if (!input.preparedOriginTransfer && !input.preparedHandoff) {
          const conflictingTargets = [
            Boolean(isPeerPull),
            Boolean(correlatedRun && !isPeerPull),
            Boolean(submissionOriginLink && !correlatedRun && !isPeerPull),
            Boolean(isParticipantSession && !correlatedRun && !isPeerPull && !submissionOriginLink),
          ].filter(Boolean).length;
          if (conflictingTargets > 1 || (Boolean(submissionOriginLink) && Boolean(correlatedRun))) {
            throw new WorkflowError(
              `Ambiguous continuation return target for session ${input.sessionId}: conflicting origin/run/participant evidence.`,
              "conflict",
              409,
            );
          }
        }
        const targetKind: ContinuationTargetKind = input.preparedOriginTransfer
          ? "mcp_origin"
          : input.preparedHandoff
            ? "acp_attempt"
            : isPeerPull
              ? "peer_pull"
              : correlatedRun
                ? "acp_attempt"
                : resolvedOriginId
                  ? "mcp_origin"
                  : isParticipantSession
                    ? "participant"
                    : "legacy_unknown";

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

        if (targetKind === "mcp_origin" && resolvedOriginId) {
          const delivery = originInbox.enqueueContinuationDelivery({
            workSessionId: input.sessionId,
            workspaceSessionId: session.workspaceSessionId,
            continuationId: createdContinuation.id,
            feedbackId: feedback.id,
            sourceSubmissionId: input.submissionId,
            reviewEpoch: currentPending.reviewEpoch,
            verdict: input.verdict,
            destinationOriginId: resolvedOriginId,
            destinationGeneration: resolvedOriginGeneration,
            transferId,
            allowedNextActions: resolvedAllowed,
            requiredActions: input.requiredActions ?? [],
            promptRef: createdContinuation.id,
            snapshotKind: currentPending.snapshotKind,
            snapshotRef: currentPending.snapshotRef ?? currentPending.snapshotCommit,
            reviewedDiffHash: currentPending.diffSha256,
            summaryText: input.comments,
          });
          originDeliveryId = delivery.id;
          destinationOriginId = delivery.destinationOriginId;
          destinationOriginGeneration = delivery.destinationGeneration;
        }

        appendWorkflowEvent({
          type: "continuation.created",
          sessionId: input.sessionId,
          payload: {
            continuationId: createdContinuation.id,
            runId: correlatedRun?.runId,
            targetKind,
            ...(destinationOriginId ? { destinationOriginId, destinationOriginGeneration, originDeliveryId } : {}),
          },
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
            targetKind,
            ...(destinationOriginId ? { destinationOriginId, destinationOriginGeneration, originDeliveryId } : {}),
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
