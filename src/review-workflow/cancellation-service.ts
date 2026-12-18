/**
 * Single Canonical Durable Work-Session Cancellation & Quiescence Service (F-008, F-014).
 *
 * Security & durability invariants:
 * - Recording `cancelling` AND persisting `work_session_cancellation_intents`
 *   for active participant claims and all non-terminal descendants happen
 *   atomically in ONE SQLite transaction.
 * - A session NEVER finalizes to terminal `cancelled` while:
 *     (a) a correlated remote ACP run is active/uncertain,
 *     (b) an external federated participant claim is active (`claimed`, `executing`, `cancelling`, `uncertain`), OR
 *     (c) any descendant work session has not yet quiesced.
 * - Unclaimed (`assigned`) participant reservations never started execution and
 *   may be safely cancelled immediately inside the transaction.
 * - `acknowledgeParticipantCancellation()` requires exact
 *   `{ sessionId, participantId, assignmentId, executionGeneration,
 *      cancellationIntentId, terminationReceiptId }` via `cancellation-quiescence.ts`.
 * - Reconciling intents after restart resumes pending descendant cancellations
 *   and finalizes parents once all quiescence conditions hold.
 */
import type { EventStoreEvent } from "../event-log.js";
import { enqueueExternalWorkflowEvent } from "../reviewer-invocation/external-events.js";
import {
  evaluateCorrelatedAcpRunQuiescence,
  fenceParticipantClaimForCancellation,
  isMissingTableError,
  listPendingCancellationIntentsForReconciliation,
  lookupParticipantBoundRunId,
  persistDescendantCancellationIntents,
  resolveParentAndCompleteChildIntent,
} from "./cancellation-proof.js";
import {
  ACTIVE_PARTICIPANT_CLAIM_STATUSES,
  hasActiveExternalParticipantExecution,
  listNonTerminalDirectChildren,
  persistCancellationIntent,
  validateAndCommitParticipantCancellationAck,
} from "./cancellation-quiescence.js";
import {
  TERMINAL_STATUSES,
  WorkflowError,
  type AcknowledgeParticipantCancellationInput,
  type AcknowledgeParticipantCancellationResult,
  type CancelSessionInput,
  type ReviewWorkflowDeps,
} from "./types.js";

export function createCancellationService(deps: ReviewWorkflowDeps) {
  const { workSessions, eventStore, continuationManager, agentRegistry, db, dispatchOutbox, reviewRoutes } = deps;

  function maybeFinalizeParentIfQuiesced(childSessionId: string, reason: string, options?: { propagateErrors?: boolean }): void {
    const parentId = resolveParentAndCompleteChildIntent(db, childSessionId, options);
    if (!parentId) return;
    const parent = workSessions.get(parentId);
    if (!parent || parent.status !== "cancelling") return;
    let remainingChildren: Array<{ id: string; status: string; assignedParticipantId?: string | null }>;
    try {
      remainingChildren = listNonTerminalDirectChildren(db, parentId);
    } catch (err) {
      if (options?.propagateErrors) throw err;
      return;
    }
    if (remainingChildren.length > 0 || hasActiveExternalParticipantExecution(db, parentId)) return;
    const parentRun = agentRegistry.getRunByWorkSessionId(parentId);
    const parentAttempt = parentRun ? agentRegistry.getLatestDispatchAttemptForRun?.(parentRun.runId) : undefined;
    if (!evaluateCorrelatedAcpRunQuiescence({ sessionId: parentId, reason }, parentRun, parentAttempt).quiesced) return;
    try {
      finalizeCancellation({ sessionId: parentId, reason });
    } catch (err) {
      if (options?.propagateErrors) throw err;
    }
  }

  function finalizeCancellation(input: CancelSessionInput): { status: string } {
    const session = workSessions.get(input.sessionId);
    if (!session) throw new WorkflowError(`Session not found: ${input.sessionId}`, "not_found", 404);
    if (TERMINAL_STATUSES.has(session.status)) return { status: session.status };

    // F-008 / K-REV-085: Never finalize while non-terminal descendants, active
    // external participant claims, or unquiesced correlated ACP runs remain.
    // Any DB inspection failure in `listNonTerminalDirectChildren` propagates
    // and prevents terminalization (never treated as an empty child list).
    if (
      listNonTerminalDirectChildren(db, input.sessionId).length > 0
      || hasActiveExternalParticipantExecution(db, input.sessionId)
    ) {
      return { status: session.status };
    }

    const correlatedRun = agentRegistry.getRunByWorkSessionId(input.sessionId);
    const latestAttempt = correlatedRun
      ? agentRegistry.getLatestDispatchAttemptForRun?.(correlatedRun.runId)
      : undefined;
    const acpQuiescence = evaluateCorrelatedAcpRunQuiescence(input, correlatedRun, latestAttempt);
    if (!acpQuiescence.quiesced) {
      return { status: session.status };
    }
    const adapterEventMatches = acpQuiescence.adapterEventMatches;

    const publishQueue: EventStoreEvent[] = [];
    const appendWorkflowEvent = (event: Parameters<typeof eventStore.appendEvent>[0]) => {
      const appended = eventStore.appendEvent(event, { publish: false });
      publishQueue.push(appended);
      return appended;
    };
    const nowIso = new Date().toISOString();
    db.sqlite.transaction(() => {
      // Re-verify child quiescence inside the transaction boundary as well.
      if (
        listNonTerminalDirectChildren(db, input.sessionId).length > 0
        || hasActiveExternalParticipantExecution(db, input.sessionId)
      ) {
        throw new WorkflowError(
          `Cannot finalize cancellation for ${input.sessionId}: active descendant or participant execution detected inside transaction.`,
          "conflict",
          409,
        );
      }

      workSessions.updateStatus(input.sessionId, "cancelled");
      reviewRoutes?.closeThreadForSession(input.sessionId);
      try {
        db.sqlite.prepare(`
          update participant_task_claims
             set status = 'cancelled', uncertain_termination = 0, lease_expires_at = ?, updated_at = ?
           where work_session_id = ? and status not in ('completed', 'cancelled')
        `).run(nowIso, nowIso, input.sessionId);
      } catch (err) {
        // K-REV-085: Only pre-v145 isolated schemas lacking `participant_task_claims`
        // may skip this update. Real DB errors MUST roll back terminalization.
        if (!isMissingTableError(err, "participant_task_claims")) throw err;
      }

      if (correlatedRun) {
        agentRegistry.updateRun(correlatedRun.runId, { status: "cancelled", finishedAt: nowIso, workerLeaseUntil: null });
      }
      const cancellation = dispatchOutbox?.listByAggregate(input.sessionId).find(
        (event) => event.eventType === "worker.cancellation.requested" && ["pending", "claimed"].includes(event.status),
      );
      if (cancellation) {
        if (cancellation.status === "claimed" && cancellation.claimedBy && cancellation.claimToken) {
          dispatchOutbox?.markCompleted({ eventId: cancellation.id, claimOwner: cancellation.claimedBy, claimToken: cancellation.claimToken });
        } else {
          db.sqlite
            .prepare("update dispatch_outbox set status = 'completed', completed_at = ? where id = ? and status = 'pending'")
            .run(nowIso, cancellation.id);
        }
      }
      appendWorkflowEvent({
        ...(adapterEventMatches && input.adapterEvent ? { id: input.adapterEvent.id } : {}),
        type: "agent.run.cancelled",
        sessionId: input.sessionId,
        payload: {
          reason: input.reason ?? "cancelled",
          ...(adapterEventMatches && input.adapterEvent ? {
            runId: input.adapterEvent.runId,
            remoteRunId: input.adapterEvent.remoteRunId,
            attemptNumber: input.adapterEvent.attemptNumber,
            dispatchId: input.adapterEvent.dispatchIdempotencyKey,
          } : {}),
        },
      });
      enqueueExternalWorkflowEvent(db.sqlite, {
        eventId: `ws_cancelled_${input.sessionId}`,
        eventType: "work_session.cancelled",
        classification: "lifecycle",
        workSessionId: input.sessionId,
        workspaceSessionId: session.workspaceSessionId,
        aggregateId: input.sessionId,
        aggregateRevision: 1,
        occurredAt: nowIso,
        payload: {
          status: "cancelled",
        },
      });
    })();
    eventStore.publishEvents(publishQueue);
    maybeFinalizeParentIfQuiesced(input.sessionId, input.reason ?? "cancelled");
    return { status: "cancelled" };
  }

  function cancelSession(input: CancelSessionInput): { status: string } {
    const session = workSessions.get(input.sessionId);
    if (!session) {
      throw new WorkflowError(`Session not found: ${input.sessionId}`, "not_found", 404);
    }
    if (TERMINAL_STATUSES.has(session.status)) {
      return { status: session.status };
    }
    if (session.status === "cancelling") {
      reconcileCancellationIntents(input.sessionId);
      const refreshed = workSessions.get(input.sessionId);
      return { status: refreshed?.status ?? "cancelling" };
    }

    const publishQueue: EventStoreEvent[] = [];
    let finalizeImmediately = false;
    let directChildren: Array<{ id: string; status: string; assignedParticipantId?: string | null }> = [];
    const reason = input.reason ?? "cancelled";
    const nowIso = new Date().toISOString();

    const appendWorkflowEvent = (event: Parameters<typeof eventStore.appendEvent>[0]) => {
      const appended = eventStore.appendEvent(event, { publish: false });
      publishQueue.push(appended);
      return appended;
    };

    db.sqlite.transaction(() => {
      workSessions.updateStatus(input.sessionId, "cancelling");
      const supersededContinuations = continuationManager.supersedeForSession(
        input.sessionId,
        input.reason ?? "session cancelled",
      );

      // 1. Fence participant task claim atomically inside the cancellation transaction
      //    AND persist a durable intent binding `(assignmentId, executionGeneration)` (F-014).
      const participantFence = fenceParticipantClaimForCancellation(db, {
        sessionId: input.sessionId,
        reason,
        nowIso,
        activeClaimStatuses: ACTIVE_PARTICIPANT_CLAIM_STATUSES,
        persistIntent: (params) => persistCancellationIntent(db, params),
      });
      const externalParticipantActive = participantFence.externalParticipantActive;
      const participantCancellationIntentId = participantFence.cancellationIntentId;

      // 2. Atomically persist durable cancellation intents for ALL non-terminal children (F-008, F-014).
      directChildren = listNonTerminalDirectChildren(db, input.sessionId);
      persistDescendantCancellationIntents(db, {
        parentSessionId: input.sessionId,
        children: directChildren,
        reason,
        nowIso,
        persistIntent: (params) => persistCancellationIntent(db, params),
      });

      const correlatedRun = agentRegistry.getRunByWorkSessionId(input.sessionId);
      let runCanFinalizeImmediately = true;
      if (correlatedRun) {
        const dispatchAttempt = agentRegistry.getLatestDispatchAttemptForRun?.(correlatedRun.runId);
        // Missing remote metadata / missing dispatch receipt is NEVER proof of non-dispatch;
        // only an explicit unstarted/rejected dispatch attempt permits immediate finalization.
        const dispatchDefinitelyNotStarted = Boolean(
          dispatchAttempt && ["unstarted", "rejected"].includes(dispatchAttempt.status),
        );
        agentRegistry.updateRun(correlatedRun.runId, { status: "cancelling" });
        dispatchOutbox?.enqueue({
          eventType: "worker.cancellation.requested",
          aggregateId: input.sessionId,
          aggregateRevision: session.reviewEpoch,
          payload: { runId: correlatedRun.runId, reason },
        });
        runCanFinalizeImmediately = !correlatedRun.remoteRunId && dispatchDefinitelyNotStarted;
      }

      finalizeImmediately = runCanFinalizeImmediately && !externalParticipantActive && directChildren.length === 0;

      appendWorkflowEvent({
        type: "agent.run.cancellation_requested",
        sessionId: input.sessionId,
        payload: {
          reason,
          supersededContinuations,
          descendantCount: directChildren.length,
          externalParticipantActive,
          ...(participantCancellationIntentId ? { cancellationIntentId: participantCancellationIntentId } : {}),
        },
      });
    })();

    eventStore.publishEvents(publishQueue);

    // 3. Drive persisted child cancellation intents immediately (crash-safe: persisted in SQLite above!).
    if (directChildren.length > 0) {
      reconcileCancellationIntents(input.sessionId);
      const afterChildren = workSessions.get(input.sessionId);
      return { status: afterChildren?.status ?? "cancelling" };
    }

    return finalizeImmediately ? finalizeCancellation(input) : { status: "cancelling" };
  }

  /**
   * Reconcile durable pending descendant cancellation intents (safe on startup/recovery).
   * K-REV-085: Never silently swallow DB inspection/reconciliation errors. Preserves
   * pending work for failed intents and throws a retryable WorkflowError detailing
   * any partial failure after attempting independent intents.
   */
  function reconcileCancellationIntents(parentWorkSessionId?: string): number {
    const intents = listPendingCancellationIntentsForReconciliation(db, parentWorkSessionId);

    let processed = 0;
    const failures: Array<{ intentId: string; targetId: string; message: string }> = [];

    for (const intent of intents) {
      try {
        if (intent.parentId === intent.targetId) {
          // Self-intent for an active participant waiting on participant ack; check if target already terminal.
          const selfTarget = workSessions.get(intent.targetId);
          if (!selfTarget || TERMINAL_STATUSES.has(selfTarget.status)) {
            db.sqlite.prepare(
              "update work_session_cancellation_intents set status = 'completed', completed_at = coalesce(completed_at, ?) where id = ?",
            ).run(new Date().toISOString(), intent.id);
            processed += 1;
          }
          continue;
        }
        const target = workSessions.get(intent.targetId);
        if (!target || TERMINAL_STATUSES.has(target.status)) {
          maybeFinalizeParentIfQuiesced(intent.targetId, intent.reason, { propagateErrors: true });
          processed += 1;
          continue;
        }
        cancelSession({ sessionId: intent.targetId, reason: intent.reason });
        db.sqlite.prepare(
          "update work_session_cancellation_intents set status = 'dispatched' where id = ? and status = 'pending'",
        ).run(intent.id);
        processed += 1;
      } catch (err) {
        failures.push({
          intentId: intent.id,
          targetId: intent.targetId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (failures.length > 0) {
      const summary = failures.map((f) => `${f.intentId}(target=${f.targetId}): ${f.message}`).join("; ");
      throw new WorkflowError(
        `Cancellation intent reconciliation partially failed (processed=${processed}, failed=${failures.length}): ${summary}`,
        "server_error",
        500,
      );
    }

    return processed;
  }

  /**
   * Hardened affirmative cancellation acknowledgement (F-014).
   * Requires exact `{ sessionId, participantId, assignmentId, executionGeneration,
   * cancellationIntentId, terminationReceiptId }` transactionally; never falls
   * back to generic cancellation finalization.
   */
  function acknowledgeParticipantCancellation(
    input: AcknowledgeParticipantCancellationInput,
  ): AcknowledgeParticipantCancellationResult {
    const session = workSessions.get(input.sessionId);
    if (!session) throw new WorkflowError(`Session not found: ${input.sessionId}`, "not_found", 404);

    const committed = validateAndCommitParticipantCancellationAck(db, {
      sessionId: input.sessionId,
      sessionStatus: session.status,
      participantId: input.participantId,
      assignmentId: input.assignmentId,
      executionGeneration: input.executionGeneration,
      cancellationIntentId: input.cancellationIntentId,
      terminationReceiptId: input.terminationReceiptId,
    });

    if (committed.alreadyCommitted) {
      return {
        status: session.status,
        alreadyCommitted: true,
        cancellationIntentId: committed.cancellationIntentId,
        terminationReceiptId: committed.terminationReceiptId,
        assignmentId: committed.assignmentId,
        executionGeneration: committed.executionGeneration,
      };
    }

    const remainingChildren = listNonTerminalDirectChildren(db, input.sessionId);
    if (remainingChildren.length > 0) {
      reconcileCancellationIntents(input.sessionId);
      return {
        status: workSessions.get(input.sessionId)?.status ?? "cancelling",
        alreadyCommitted: false,
        cancellationIntentId: committed.cancellationIntentId,
        terminationReceiptId: committed.terminationReceiptId,
        assignmentId: committed.assignmentId,
        executionGeneration: committed.executionGeneration,
      };
    }
    const participantBoundRunId = lookupParticipantBoundRunId(db, input.sessionId, input.participantId);
    const finalized = finalizeCancellation({
      sessionId: input.sessionId,
      reason: input.reason ?? `Participant ${input.participantId} confirmed termination (receipt=${committed.terminationReceiptId})`,
      ...(participantBoundRunId
        ? {
            terminalProof: {
              kind: "participant_bound_run_terminated" as const,
              runId: participantBoundRunId,
              terminationReceiptId: committed.terminationReceiptId,
            },
          }
        : {}),
    });
    return {
      status: finalized.status,
      alreadyCommitted: false,
      cancellationIntentId: committed.cancellationIntentId,
      terminationReceiptId: committed.terminationReceiptId,
      assignmentId: committed.assignmentId,
      executionGeneration: committed.executionGeneration,
    };
  }

  return {
    cancelSession,
    finalizeCancellation,
    reconcileCancellationIntents,
    acknowledgeParticipantCancellation,
  };
}
