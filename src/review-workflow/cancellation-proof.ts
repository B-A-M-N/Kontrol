/**
 * Cancellation Error Classification & Correlated ACP Quiescence Proof Authority (K-REV-085).
 *
 * Isolates narrow legacy-schema error classification and independent ACP run /
 * dispatch-attempt terminal proof verification so `cancellation-service.ts` and
 * `cancellation-quiescence.ts` stay focused and fail-closed.
 */
import { hasConfirmedWorkerAttemptExit } from "../acp/registry/types.js";
import type { AgentRegistryManager } from "../acp-registry.js";
import type { DatabaseHandle } from "../db/client.js";
import { WorkflowError, type CancelSessionInput } from "./types.js";

export const TERMINAL_ACP_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "failed_protocol",
  "cancelled",
  "approved",
  "rejected",
]);

export function isMissingTableError(err: unknown, tableName: string): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return new RegExp(`no such table:\\s*${tableName}\\b`, "i").test(msg);
}

export function isMissingColumnError(err: unknown, columnName: string): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return new RegExp(`no such column:\\s*${columnName}\\b`, "i").test(msg);
}

/**
 * Independently verify whether a correlated ACP run is quiesced inside the
 * finalization boundary. Callers cannot bypass live/uncertain ACP runs or
 * substitute superseded-attempt events as termination proof.
 */
export function evaluateCorrelatedAcpRunQuiescence(
  db: DatabaseHandle,
  input: CancelSessionInput,
  correlatedRun: ReturnType<AgentRegistryManager["getRunByWorkSessionId"]>,
  latestAttempt: ReturnType<AgentRegistryManager["getLatestDispatchAttemptForRun"]>,
): { quiesced: boolean; adapterEventMatches: boolean } {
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

  if (!correlatedRun) {
    return { quiesced: true, adapterEventMatches: false };
  }

  // If the caller supplied an adapterEvent, it MUST match the current run +
  // latest attempt. A superseded/mismatched adapter event can NEVER be used
  // as current-attempt termination proof.
  if (input.adapterEvent && !adapterEventMatches) {
    return { quiesced: false, adapterEventMatches: false };
  }

  // 1. Exact authenticated current-attempt adapter cancellation event (the
  //    worker/adapter itself confirming termination of this exact attempt).
  if (adapterEventMatches) {
    return { quiesced: true, adapterEventMatches: true };
  }

  // K-REV-085: Independently check whether a live worker lease still exists
  // BEFORE trusting any terminal run status or non-adapter proof. Contradictory
  // live lease evidence MUST fail closed.
  const activeWorkerLease = Boolean(
    correlatedRun.workerLeaseUntil
    && Date.parse(correlatedRun.workerLeaseUntil) > Date.now(),
  );
  if (activeWorkerLease) {
    return { quiesced: false, adapterEventMatches: false };
  }

  if (TERMINAL_ACP_RUN_STATUSES.has(correlatedRun.status)) {
    return { quiesced: true, adapterEventMatches: false };
  }

  // 2. Confirmed non-dispatch: no remoteRunId AND durable dispatch attempt
  //    explicitly recorded unstarted/rejected.
  const dispatchDefinitelyNotStarted = Boolean(
    !correlatedRun.remoteRunId
    && latestAttempt
    && ["unstarted", "rejected"].includes(latestAttempt.status),
  );
  if (dispatchDefinitelyNotStarted) {
    return { quiesced: true, adapterEventMatches: false };
  }

  // 3. Confirmed current-attempt worker exit (with no active worker lease).
  if (hasConfirmedWorkerAttemptExit(correlatedRun, latestAttempt)) {
    return { quiesced: true, adapterEventMatches: false };
  }

  // 4. Explicit typed terminal proof — independently verified against durable
  //    SQLite records rather than trusting caller-supplied fields.
  const proof = input.terminalProof;
  if (proof) {
    switch (proof.kind) {
      case "adapter_cancelled_event": {
        const matches = Boolean(
          latestAttempt
          && correlatedRun.runId === proof.runId
          && correlatedRun.remoteRunId === proof.remoteRunId
          && latestAttempt.attemptNumber === proof.attemptNumber
          && latestAttempt.remoteRunId === proof.remoteRunId
          && latestAttempt.dispatchIdempotencyKey === proof.dispatchIdempotencyKey,
        );
        return { quiesced: matches, adapterEventMatches: matches };
      }
      case "confirmed_not_dispatched": {
        const matches = dispatchDefinitelyNotStarted
          && (!proof.runId || proof.runId === correlatedRun.runId)
          && (!proof.dispatchIdempotencyKey || proof.dispatchIdempotencyKey === latestAttempt?.dispatchIdempotencyKey);
        return { quiesced: matches, adapterEventMatches: false };
      }
      case "confirmed_worker_exit": {
        const matches = correlatedRun.runId === proof.runId
          && (proof.attemptNumber === undefined || latestAttempt?.attemptNumber === proof.attemptNumber)
          && hasConfirmedWorkerAttemptExit(correlatedRun, latestAttempt);
        return { quiesced: matches, adapterEventMatches: false };
      }
      case "participant_bound_run_terminated": {
        // Only valid for a federated participant's own synthetic run record
        // (no separate remote ACP adapter run), verified against durable claim.
        if (correlatedRun.remoteRunId || correlatedRun.runId !== proof.runId || !proof.terminationReceiptId) {
          return { quiesced: false, adapterEventMatches: false };
        }
        try {
          const claim = db.sqlite.prepare(
            "select status, termination_receipt_id as receiptId from participant_task_claims where work_session_id = ? and run_id = ? limit 1",
          ).get(input.sessionId, proof.runId) as { status?: string; receiptId?: string | null } | undefined;
          const matches = Boolean(claim && claim.status === "cancelled" && claim.receiptId === proof.terminationReceiptId);
          return { quiesced: matches, adapterEventMatches: false };
        } catch {
          return { quiesced: false, adapterEventMatches: false };
        }
      }
      case "peer_cancellation_receipt": {
        // Independently verify the durable peer_jobs row in SQLite.
        try {
          const row = proof.peerJobId
            ? db.sqlite.prepare(
                "select status, work_session_id as workSessionId from peer_jobs where job_id = ? limit 1",
              ).get(proof.peerJobId) as { status?: string; workSessionId?: string | null } | undefined
            : db.sqlite.prepare(
                "select status, work_session_id as workSessionId from peer_jobs where work_session_id = ? order by created_at desc limit 1",
              ).get(input.sessionId) as { status?: string; workSessionId?: string | null } | undefined;
          const stoppedStatuses = new Set(["cancelled", "result_received", "staging", "awaiting_review", "review_changes_requested"]);
          const matches = Boolean(
            row
            && (!row.workSessionId || row.workSessionId === input.sessionId)
            && stoppedStatuses.has(row.status ?? ""),
          );
          return { quiesced: matches, adapterEventMatches: false };
        } catch {
          return { quiesced: false, adapterEventMatches: false };
        }
      }
      case "remote_absent_confirmed": {
        // Remote absence requires either an authoritative 404 for this exact
        // remoteRunId OR confirmed non-dispatch; missing remoteRunId alone is
        // NEVER proof of worker absence.
        const runMatches = !proof.runId || proof.runId === correlatedRun.runId;
        const confirmed404 = Boolean(correlatedRun.remoteRunId && proof.statusCode === 404);
        return { quiesced: runMatches && (confirmed404 || dispatchDefinitelyNotStarted), adapterEventMatches: false };
      }
      case "operator_historical_recovery": {
        // Independently verify durable recovery evidence in SQLite: either an
        // authentic persisted recovery event for this session, or the run was
        // already durably marked cancelled (checked above).
        if (!proof.recoveryEventId) {
          return { quiesced: false, adapterEventMatches: false };
        }
        try {
          const evt = db.sqlite.prepare(
            "select id from events where id = ? and session_id = ? limit 1",
          ).get(proof.recoveryEventId, input.sessionId) as { id?: string } | undefined;
          return { quiesced: Boolean(evt?.id), adapterEventMatches: false };
        } catch {
          return { quiesced: false, adapterEventMatches: false };
        }
      }
    }
  }

  // No verifiable terminal proof for a non-terminal correlated ACP run: fail closed.
  return { quiesced: false, adapterEventMatches: false };
}

export function fenceParticipantClaimForCancellation(
  db: DatabaseHandle,
  input: {
    sessionId: string;
    reason: string;
    nowIso: string;
    activeClaimStatuses: ReadonlySet<string>;
    persistIntent: (params: {
      parentWorkSessionId: string;
      targetWorkSessionId: string;
      participantId?: string | null;
      assignmentId?: string | null;
      executionGeneration?: number | null;
      reason: string;
      nowIso: string;
    }) => string;
  },
): { externalParticipantActive: boolean; cancellationIntentId?: string } {
  let claim: {
    status?: string;
    participantId?: string;
    assignmentId?: string;
    executionGeneration?: number;
    uncertain?: number;
  } | undefined;
  try {
    claim = db.sqlite.prepare(`
      select status,
             participant_id as participantId,
             assignment_id as assignmentId,
             execution_generation as executionGeneration,
             uncertain_termination as uncertain
        from participant_task_claims
       where work_session_id = ?
       limit 1
    `).get(input.sessionId) as typeof claim;
  } catch (err) {
    if (!isMissingTableError(err, "participant_task_claims")) throw err;
    return { externalParticipantActive: false };
  }
  if (!claim) return { externalParticipantActive: false };

  if (claim.status === "assigned") {
    db.sqlite.prepare(
      "update participant_task_claims set status = 'cancelled', updated_at = ? where work_session_id = ? and status = 'assigned'",
    ).run(input.nowIso, input.sessionId);
    return { externalParticipantActive: false };
  }

  if (claim.uncertain === 1 || input.activeClaimStatuses.has(claim.status ?? "")) {
    db.sqlite.prepare(
      "update participant_task_claims set status = 'cancelling', updated_at = ? where work_session_id = ? and status in ('claimed', 'executing')",
    ).run(input.nowIso, input.sessionId);
    let intentParentId = input.sessionId;
    try {
      const parentRow = db.sqlite.prepare(
        "select parent_work_session_id as parentId from work_sessions where id = ? limit 1",
      ).get(input.sessionId) as { parentId?: string | null } | undefined;
      if (parentRow?.parentId) intentParentId = parentRow.parentId;
    } catch (err) {
      if (!isMissingColumnError(err, "parent_work_session_id")) throw err;
    }
    const cancellationIntentId = input.persistIntent({
      parentWorkSessionId: intentParentId,
      targetWorkSessionId: input.sessionId,
      participantId: claim.participantId ?? null,
      assignmentId: claim.assignmentId ?? null,
      executionGeneration: claim.executionGeneration ?? 1,
      reason: input.reason,
      nowIso: input.nowIso,
    });
    return { externalParticipantActive: true, cancellationIntentId };
  }

  return { externalParticipantActive: false };
}

export function persistDescendantCancellationIntents(
  db: DatabaseHandle,
  input: {
    parentSessionId: string;
    children: ReadonlyArray<{ id: string; assignedParticipantId?: string | null }>;
    reason: string;
    nowIso: string;
    persistIntent: (params: {
      parentWorkSessionId: string;
      targetWorkSessionId: string;
      participantId?: string | null;
      assignmentId?: string | null;
      executionGeneration?: number | null;
      reason: string;
      nowIso: string;
    }) => string;
  },
): void {
  for (const child of input.children) {
    let childClaim: { participantId?: string; assignmentId?: string; executionGeneration?: number } | undefined;
    try {
      childClaim = db.sqlite.prepare(
        "select participant_id as participantId, assignment_id as assignmentId, execution_generation as executionGeneration from participant_task_claims where work_session_id = ? limit 1",
      ).get(child.id) as typeof childClaim;
    } catch (err) {
      if (!isMissingTableError(err, "participant_task_claims")) throw err;
    }
    try {
      input.persistIntent({
        parentWorkSessionId: input.parentSessionId,
        targetWorkSessionId: child.id,
        participantId: childClaim?.participantId ?? child.assignedParticipantId ?? null,
        assignmentId: childClaim?.assignmentId ?? null,
        executionGeneration: childClaim?.executionGeneration ?? null,
        reason: `Parent work session ${input.parentSessionId} cancelled: ${input.reason}`,
        nowIso: input.nowIso,
      });
    } catch (err) {
      if (!isMissingTableError(err, "work_session_cancellation_intents")) throw err;
    }
  }
}

export function lookupParticipantBoundRunId(
  db: DatabaseHandle,
  sessionId: string,
  participantId: string,
): string | undefined {
  try {
    const row = db.sqlite.prepare(
      "select run_id as runId from participant_task_claims where work_session_id = ? and participant_id = ? limit 1",
    ).get(sessionId, participantId) as { runId?: string | null } | undefined;
    return row?.runId ?? undefined;
  } catch (err) {
    if (!isMissingTableError(err, "participant_task_claims") && !isMissingColumnError(err, "run_id")) throw err;
    return undefined;
  }
}

export function findParentWorkSessionId(
  db: DatabaseHandle,
  childSessionId: string,
  options?: { propagateErrors?: boolean },
): string | undefined {
  try {
    const row = db.sqlite.prepare(
      "select parent_work_session_id as parentId from work_sessions where id = ? limit 1",
    ).get(childSessionId) as { parentId?: string | null } | undefined;
    return row?.parentId ?? undefined;
  } catch (err) {
    if (isMissingColumnError(err, "parent_work_session_id")) return undefined;
    if (options?.propagateErrors) throw err;
    return undefined;
  }
}

export function markParentChildIntentCompleted(
  db: DatabaseHandle,
  parentId: string,
  childSessionId: string,
  options?: { propagateErrors?: boolean },
): boolean {
  try {
    db.sqlite.prepare(`
      update work_session_cancellation_intents
         set status = 'completed', completed_at = coalesce(completed_at, ?)
       where parent_work_session_id = ? and target_work_session_id = ? and status != 'completed'
    `).run(new Date().toISOString(), parentId, childSessionId);
    return true;
  } catch (err) {
    if (isMissingTableError(err, "work_session_cancellation_intents")) return true;
    if (options?.propagateErrors) throw err;
    return false;
  }
}

/**
 * Scan `cancelling` parent sessions that have durable cancellation intents
 * (including parents whose child intents were already marked completed prior to
 * a transient parent-finalization failure), so no parent can be stranded.
 */
export function listCancellingParentsWithIntents(
  db: DatabaseHandle,
  parentWorkSessionId?: string,
): Array<{ parentId: string; reason: string }> {
  try {
    const rows = parentWorkSessionId
      ? db.sqlite.prepare(`
          select ws.id as parentId,
                 coalesce((select reason from work_session_cancellation_intents where parent_work_session_id = ws.id order by created_at desc limit 1), 'cancelled') as reason
            from work_sessions ws
           where ws.id = ?
             and ws.status = 'cancelling'
             and exists (
               select 1 from work_session_cancellation_intents i
                where i.parent_work_session_id = ws.id
                  and i.target_work_session_id != ws.id
             )
        `).all(parentWorkSessionId)
      : db.sqlite.prepare(`
          select ws.id as parentId,
                 coalesce((select reason from work_session_cancellation_intents where parent_work_session_id = ws.id order by created_at desc limit 1), 'cancelled') as reason
            from work_sessions ws
           where ws.status = 'cancelling'
             and exists (
               select 1 from work_session_cancellation_intents i
                where i.parent_work_session_id = ws.id
                  and i.target_work_session_id != ws.id
             )
        `).all();
    return rows as Array<{ parentId: string; reason: string }>;
  } catch (err) {
    if (isMissingTableError(err, "work_session_cancellation_intents")) return [];
    const msg = err instanceof Error ? err.message : String(err);
    throw new WorkflowError(
      `Failed to enumerate cancelling parent sessions${parentWorkSessionId ? ` for ${parentWorkSessionId}` : ""}: ${msg}`,
      "server_error",
      500,
    );
  }
}

export function settleCancellationOutboxAndEnqueueParent(
  db: DatabaseHandle,
  dispatchOutbox: import("../dispatch-outbox.js").DispatchOutbox | undefined,
  workSessions: { get(id: string): { status: string; reviewEpoch: number } | undefined },
  sessionId: string,
  reason: string,
  nowIso: string,
): void {
  const outboxEvents = dispatchOutbox?.listByAggregate(sessionId) ?? [];
  for (const evt of outboxEvents) {
    if (
      (evt.eventType === "worker.cancellation.requested" || evt.eventType === "work_session.cancellation.reconcile_parent")
      && ["pending", "claimed"].includes(evt.status)
    ) {
      if (evt.status === "claimed" && evt.claimedBy && evt.claimToken) {
        dispatchOutbox?.markCompleted({ eventId: evt.id, claimOwner: evt.claimedBy, claimToken: evt.claimToken });
      } else {
        db.sqlite
          .prepare("update dispatch_outbox set status = 'completed', completed_at = ? where id = ? and status = 'pending'")
          .run(nowIso, evt.id);
      }
    }
  }
  const cancellingParentId = findParentWorkSessionId(db, sessionId);
  if (cancellingParentId && dispatchOutbox) {
    const parentSession = workSessions.get(cancellingParentId);
    if (parentSession && parentSession.status === "cancelling") {
      dispatchOutbox.enqueue({
        eventType: "work_session.cancellation.reconcile_parent",
        aggregateId: cancellingParentId,
        aggregateRevision: parentSession.reviewEpoch,
        payload: { parentWorkSessionId: cancellingParentId, childSessionId: sessionId, reason },
      });
    }
  }
}

export function listPendingCancellationIntentsForReconciliation(
  db: DatabaseHandle,
  parentWorkSessionId?: string,
): Array<{ id: string; parentId: string; targetId: string; reason: string }> {
  try {
    const rows = parentWorkSessionId
      ? db.sqlite.prepare(
          "select id, parent_work_session_id as parentId, target_work_session_id as targetId, reason from work_session_cancellation_intents where parent_work_session_id = ? and status in ('pending', 'dispatched')",
        ).all(parentWorkSessionId)
      : db.sqlite.prepare(
          "select id, parent_work_session_id as parentId, target_work_session_id as targetId, reason from work_session_cancellation_intents where status in ('pending', 'dispatched')",
        ).all();
    return rows as Array<{ id: string; parentId: string; targetId: string; reason: string }>;
  } catch (err) {
    if (isMissingTableError(err, "work_session_cancellation_intents")) return [];
    const msg = err instanceof Error ? err.message : String(err);
    throw new WorkflowError(
      `Failed to enumerate pending cancellation intents${parentWorkSessionId ? ` for ${parentWorkSessionId}` : ""}: ${msg}`,
      "server_error",
      500,
    );
  }
}
