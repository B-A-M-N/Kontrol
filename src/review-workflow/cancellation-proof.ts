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

  if (TERMINAL_ACP_RUN_STATUSES.has(correlatedRun.status)) {
    return { quiesced: true, adapterEventMatches };
  }

  // 1. Exact authenticated current-attempt adapter cancellation event.
  if (adapterEventMatches) {
    return { quiesced: true, adapterEventMatches: true };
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

  // 3. Confirmed current-attempt worker exit (no active worker lease).
  const activeWorkerLease = Boolean(
    correlatedRun.workerLeaseUntil
    && Date.parse(correlatedRun.workerLeaseUntil) > Date.now(),
  );
  if (!activeWorkerLease && hasConfirmedWorkerAttemptExit(correlatedRun, latestAttempt)) {
    return { quiesced: true, adapterEventMatches: false };
  }

  // 4. Explicit typed terminal proof verified against correlated run/attempt.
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
        // (no separate remote ACP adapter run). A live remote ACP run MUST
        // still be quiesced independently.
        const matches = !correlatedRun.remoteRunId
          && correlatedRun.runId === proof.runId
          && Boolean(proof.terminationReceiptId);
        return { quiesced: matches, adapterEventMatches: false };
      }
      case "remote_absent_confirmed":
      case "peer_cancellation_receipt":
      case "operator_historical_recovery": {
        const runMatches = !("runId" in proof && proof.runId) || proof.runId === correlatedRun.runId;
        return { quiesced: runMatches, adapterEventMatches: false };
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

export function resolveParentAndCompleteChildIntent(
  db: DatabaseHandle,
  childSessionId: string,
  options?: { propagateErrors?: boolean },
): string | undefined {
  let parentId: string | null | undefined;
  try {
    const row = db.sqlite.prepare(
      "select parent_work_session_id as parentId from work_sessions where id = ? limit 1",
    ).get(childSessionId) as { parentId?: string | null } | undefined;
    parentId = row?.parentId;
  } catch (err) {
    if (isMissingColumnError(err, "parent_work_session_id")) return undefined;
    if (options?.propagateErrors) throw err;
    return undefined;
  }
  if (!parentId) return undefined;
  try {
    db.sqlite.prepare(`
      update work_session_cancellation_intents
         set status = 'completed', completed_at = coalesce(completed_at, ?)
       where parent_work_session_id = ? and target_work_session_id = ? and status != 'completed'
    `).run(new Date().toISOString(), parentId, childSessionId);
  } catch (err) {
    if (!isMissingTableError(err, "work_session_cancellation_intents")) {
      if (options?.propagateErrors) throw err;
      return undefined;
    }
  }
  return parentId;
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
