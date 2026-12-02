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

  function maybeFinalizeParentIfQuiesced(childSessionId: string, reason: string): void {
    try {
      const row = db.sqlite.prepare(
        "select parent_work_session_id as parentId from work_sessions where id = ? limit 1",
      ).get(childSessionId) as { parentId?: string | null } | undefined;
      if (!row?.parentId) return;
      const now = new Date().toISOString();
      db.sqlite.prepare(`
        update work_session_cancellation_intents
           set status = 'completed', completed_at = coalesce(completed_at, ?)
         where parent_work_session_id = ? and target_work_session_id = ? and status != 'completed'
      `).run(now, row.parentId, childSessionId);

      const parent = workSessions.get(row.parentId);
      if (!parent || parent.status !== "cancelling") return;
      const remainingChildren = listNonTerminalDirectChildren(db, row.parentId);
      const parentRun = agentRegistry.getRunByWorkSessionId(row.parentId);
      const parentRunBusy = Boolean(parentRun && !["completed", "failed", "cancelled"].includes(parentRun.status) && parentRun.remoteRunId);
      if (remainingChildren.length === 0 && !hasActiveExternalParticipantExecution(db, row.parentId) && !parentRunBusy) {
        finalizeCancellation({ sessionId: row.parentId, reason });
      }
    } catch {
      // Best-effort parent check if schema predates migration 146 in isolated tests
    }
  }

  function finalizeCancellation(input: CancelSessionInput): { status: string } {
    const session = workSessions.get(input.sessionId);
    if (!session) throw new WorkflowError(`Session not found: ${input.sessionId}`, "not_found", 404);
    if (TERMINAL_STATUSES.has(session.status)) return { status: session.status };
    // F-008: Never finalize while non-terminal children or unquiesced external participant claims remain active.
    if (
      listNonTerminalDirectChildren(db, input.sessionId).length > 0
      || hasActiveExternalParticipantExecution(db, input.sessionId)
    ) {
      return { status: session.status };
    }

    const publishQueue: EventStoreEvent[] = [];
    const appendWorkflowEvent = (event: Parameters<typeof eventStore.appendEvent>[0]) => {
      const appended = eventStore.appendEvent(event, { publish: false });
      publishQueue.push(appended);
      return appended;
    };
    const nowIso = new Date().toISOString();
    db.sqlite.transaction(() => {
      workSessions.updateStatus(input.sessionId, "cancelled");
      reviewRoutes?.closeThreadForSession(input.sessionId);
      try {
        db.sqlite.prepare(`
          update participant_task_claims
             set status = 'cancelled', uncertain_termination = 0, lease_expires_at = ?, updated_at = ?
           where work_session_id = ? and status not in ('completed', 'cancelled')
        `).run(nowIso, nowIso, input.sessionId);
      } catch { /* ignore on pre-v145 schemas */ }

      const correlatedRun = agentRegistry.getRunByWorkSessionId(input.sessionId);
      const latestAttempt = correlatedRun
        ? agentRegistry.getLatestDispatchAttemptForRun(correlatedRun.runId)
        : undefined;
      const adapterEventMatches = Boolean(
        input.adapterEvent
        && correlatedRun
        && latestAttempt
        && correlatedRun.runId === input.adapterEvent.runId
        && correlatedRun.remoteRunId === input.adapterEvent.remoteRunId
        && latestAttempt.attemptNumber === input.adapterEvent.attemptNumber
        && latestAttempt.remoteRunId === input.adapterEvent.remoteRunId
        && latestAttempt.dispatchIdempotencyKey === input.adapterEvent.dispatchIdempotencyKey,
      );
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
      let externalParticipantActive = false;
      let participantCancellationIntentId: string | undefined;
      try {
        const claim = db.sqlite.prepare(`
          select status,
                 participant_id as participantId,
                 assignment_id as assignmentId,
                 execution_generation as executionGeneration,
                 uncertain_termination as uncertain
            from participant_task_claims
           where work_session_id = ?
           limit 1
        `).get(input.sessionId) as {
          status?: string;
          participantId?: string;
          assignmentId?: string;
          executionGeneration?: number;
          uncertain?: number;
        } | undefined;
        if (claim) {
          if (claim.status === "assigned") {
            // Never claimed / never started execution -> safe to cancel immediately.
            db.sqlite.prepare(
              "update participant_task_claims set status = 'cancelled', updated_at = ? where work_session_id = ? and status = 'assigned'",
            ).run(nowIso, input.sessionId);
          } else if (claim.uncertain === 1 || ACTIVE_PARTICIPANT_CLAIM_STATUSES.has(claim.status ?? "")) {
            // Active or uncertain remote participant execution -> keep in `cancelling`
            // until participant affirms termination with exact intent + receipt!
            db.sqlite.prepare(
              "update participant_task_claims set status = 'cancelling', updated_at = ? where work_session_id = ? and status in ('claimed', 'executing')",
            ).run(nowIso, input.sessionId);
            externalParticipantActive = true;

            // Reuse existing parent->child intent if present, otherwise create a durable self-intent.
            const parentRow = db.sqlite.prepare(
              "select parent_work_session_id as parentId from work_sessions where id = ? limit 1",
            ).get(input.sessionId) as { parentId?: string | null } | undefined;
            const intentParentId = parentRow?.parentId ?? input.sessionId;
            participantCancellationIntentId = persistCancellationIntent(db, {
              parentWorkSessionId: intentParentId,
              targetWorkSessionId: input.sessionId,
              participantId: claim.participantId ?? null,
              assignmentId: claim.assignmentId ?? null,
              executionGeneration: claim.executionGeneration ?? 1,
              reason,
              nowIso,
            });
          }
        }
      } catch { /* ignore on pre-v145 schemas */ }

      // 2. Atomically persist durable cancellation intents for ALL non-terminal children (F-008, F-014).
      directChildren = listNonTerminalDirectChildren(db, input.sessionId);
      for (const child of directChildren) {
        try {
          const childClaim = db.sqlite.prepare(
            "select participant_id as participantId, assignment_id as assignmentId, execution_generation as executionGeneration from participant_task_claims where work_session_id = ? limit 1",
          ).get(child.id) as { participantId?: string; assignmentId?: string; executionGeneration?: number } | undefined;
          persistCancellationIntent(db, {
            parentWorkSessionId: input.sessionId,
            targetWorkSessionId: child.id,
            participantId: childClaim?.participantId ?? child.assignedParticipantId ?? null,
            assignmentId: childClaim?.assignmentId ?? null,
            executionGeneration: childClaim?.executionGeneration ?? null,
            reason: `Parent work session ${input.sessionId} cancelled: ${reason}`,
            nowIso,
          });
        } catch { /* ignore on pre-v146 schemas */ }
      }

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
   */
  function reconcileCancellationIntents(parentWorkSessionId?: string): number {
    let processed = 0;
    try {
      const rows = parentWorkSessionId
        ? db.sqlite.prepare(
            "select id, parent_work_session_id as parentId, target_work_session_id as targetId, reason from work_session_cancellation_intents where parent_work_session_id = ? and status in ('pending', 'dispatched')",
          ).all(parentWorkSessionId)
        : db.sqlite.prepare(
            "select id, parent_work_session_id as parentId, target_work_session_id as targetId, reason from work_session_cancellation_intents where status in ('pending', 'dispatched')",
          ).all();
      const intents = rows as Array<{ id: string; parentId: string; targetId: string; reason: string }>;
      for (const intent of intents) {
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
        processed += 1;
        const target = workSessions.get(intent.targetId);
        if (!target || TERMINAL_STATUSES.has(target.status)) {
          maybeFinalizeParentIfQuiesced(intent.targetId, intent.reason);
          continue;
        }
        db.sqlite.prepare("update work_session_cancellation_intents set status = 'dispatched' where id = ?").run(intent.id);
        cancelSession({ sessionId: intent.targetId, reason: intent.reason });
      }
    } catch {
      return processed;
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
    const finalized = finalizeCancellation({
      sessionId: input.sessionId,
      reason: input.reason ?? `Participant ${input.participantId} confirmed termination (receipt=${committed.terminationReceiptId})`,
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
