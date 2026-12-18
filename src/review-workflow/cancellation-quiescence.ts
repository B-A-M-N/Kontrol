/**
 * Cancellation Quiescence, Durable Intents, and Participant Termination Ack
 * Authority (F-008, F-014, Section 14).
 *
 * Security & durability invariants:
 * - A cancelling work session with an active participant claim persists a
 *   durable `work_session_cancellation_intents` row binding
 *   `(target_work_session_id, participant_id, assignment_id, execution_generation)`.
 * - `acknowledgeParticipantCancellation` transactionally requires exact
 *   `{ workSessionId, participantId, assignmentId, executionGeneration,
 *      cancellationIntentId, terminationReceiptId }`.
 * - Missing assignment, foreign participant, non-cancelling session, missing
 *   intent, generation mismatch, or insufficient termination evidence ALWAYS
 *   fail closed (preserving `uncertain` when termination evidence is invalid).
 * - Duplicate matching ack returns the immutable already-committed result
 *   idempotently without re-mutating state.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import { isMissingColumnError, isMissingTableError } from "./cancellation-proof.js";
import { TERMINAL_STATUSES, WorkflowError } from "./types.js";

export const ACTIVE_PARTICIPANT_CLAIM_STATUSES = new Set([
  "claimed",
  "executing",
  "cancelling",
  "uncertain",
]);

export interface PendingCancellationIntent {
  id: string;
  parentWorkSessionId: string;
  targetWorkSessionId: string;
  participantId?: string;
  assignmentId?: string;
  executionGeneration?: number;
  reason: string;
  status: string;
  createdAt: string;
}

export function hasActiveExternalParticipantExecution(db: DatabaseHandle, sessionId: string): boolean {
  try {
    const claim = db.sqlite.prepare(
      "select status, uncertain_termination as uncertain from participant_task_claims where work_session_id = ? limit 1",
    ).get(sessionId) as { status?: string; uncertain?: number } | undefined;
    if (!claim) return false;
    return claim.uncertain === 1 || ACTIVE_PARTICIPANT_CLAIM_STATUSES.has(claim.status ?? "");
  } catch (err) {
    if (isMissingTableError(err, "participant_task_claims")) return false;
    return true;
  }
}

export function listNonTerminalDirectChildren(
  db: DatabaseHandle,
  sessionId: string,
): Array<{ id: string; status: string; assignedParticipantId?: string | null }> {
  try {
    const rows = db.sqlite.prepare(
      "select id, status, assigned_participant_id as assignedParticipantId from work_sessions where parent_work_session_id = ?",
    ).all(sessionId) as Array<{ id: string; status: string; assignedParticipantId?: string | null }>;
    return rows.filter((r) => !TERMINAL_STATUSES.has(r.status));
  } catch (err) {
    if (isMissingColumnError(err, "parent_work_session_id")) return [];
    throw new WorkflowError(`Failed to inspect non-terminal child sessions for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`, "server_error", 500);
  }
}

export function persistCancellationIntent(
  db: DatabaseHandle,
  input: {
    parentWorkSessionId: string;
    targetWorkSessionId: string;
    participantId?: string | null;
    assignmentId?: string | null;
    executionGeneration?: number | null;
    reason: string;
    nowIso: string;
  },
): string {
  const existing = db.sqlite.prepare(`
    select id
      from work_session_cancellation_intents
     where parent_work_session_id = ?
       and target_work_session_id = ?
     limit 1
  `).get(input.parentWorkSessionId, input.targetWorkSessionId) as { id?: string } | undefined;

  if (existing?.id) {
    db.sqlite.prepare(`
      update work_session_cancellation_intents
         set participant_id = coalesce(?, participant_id),
             assignment_id = coalesce(?, assignment_id),
             execution_generation = coalesce(?, execution_generation)
       where id = ?
    `).run(
      input.participantId ?? null,
      input.assignmentId ?? null,
      input.executionGeneration ?? null,
      existing.id,
    );
    return existing.id;
  }

  const intentId = `wscancel_${randomUUID()}`;
  db.sqlite.prepare(`
    insert into work_session_cancellation_intents (
      id, parent_work_session_id, target_work_session_id, participant_id,
      assignment_id, execution_generation, reason, status, created_at
    ) values (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `).run(
    intentId,
    input.parentWorkSessionId,
    input.targetWorkSessionId,
    input.participantId ?? null,
    input.assignmentId ?? null,
    input.executionGeneration ?? null,
    input.reason,
    input.nowIso,
  );
  return intentId;
}

export function listPendingCancellationIntentsForParticipant(
  db: DatabaseHandle,
  participantId: string,
  workSessionId?: string,
): PendingCancellationIntent[] {
  try {
    const rows = workSessionId
      ? db.sqlite.prepare(`
          select id,
                 parent_work_session_id as parentWorkSessionId,
                 target_work_session_id as targetWorkSessionId,
                 participant_id as participantId,
                 assignment_id as assignmentId,
                 execution_generation as executionGeneration,
                 reason,
                 status,
                 created_at as createdAt
            from work_session_cancellation_intents
           where target_work_session_id = ?
             and participant_id = ?
             and status in ('pending', 'dispatched')
           order by created_at asc
        `).all(workSessionId, participantId)
      : db.sqlite.prepare(`
          select id,
                 parent_work_session_id as parentWorkSessionId,
                 target_work_session_id as targetWorkSessionId,
                 participant_id as participantId,
                 assignment_id as assignmentId,
                 execution_generation as executionGeneration,
                 reason,
                 status,
                 created_at as createdAt
            from work_session_cancellation_intents
           where participant_id = ?
             and status in ('pending', 'dispatched')
           order by created_at asc
        `).all(participantId);
    return (rows as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      parentWorkSessionId: String(row.parentWorkSessionId),
      targetWorkSessionId: String(row.targetWorkSessionId),
      ...(row.participantId ? { participantId: String(row.participantId) } : {}),
      ...(row.assignmentId ? { assignmentId: String(row.assignmentId) } : {}),
      ...(typeof row.executionGeneration === "number" ? { executionGeneration: row.executionGeneration } : {}),
      reason: String(row.reason),
      status: String(row.status),
      createdAt: String(row.createdAt),
    }));
  } catch (err) {
    if (isMissingTableError(err, "work_session_cancellation_intents")) return [];
    throw new WorkflowError(`Failed to inspect pending cancellation intents for participant ${participantId}: ${err instanceof Error ? err.message : String(err)}`, "server_error", 500);
  }
}

export interface ValidateCancellationAckInput {
  sessionId: string;
  sessionStatus: string;
  participantId: string;
  assignmentId: string;
  executionGeneration: number;
  cancellationIntentId: string;
  terminationReceiptId: string;
}

export interface ValidateCancellationAckResult {
  alreadyCommitted: boolean;
  cancellationIntentId: string;
  terminationReceiptId: string;
  assignmentId: string;
  executionGeneration: number;
}

/**
 * Transactionally validate and commit an affirmative participant termination
 * acknowledgement (F-014). Fails closed on every missing/mismatched field.
 */
export function validateAndCommitParticipantCancellationAck(
  db: DatabaseHandle,
  input: ValidateCancellationAckInput,
): ValidateCancellationAckResult {
  const participantId = input.participantId?.trim();
  const assignmentId = input.assignmentId?.trim();
  const cancellationIntentId = input.cancellationIntentId?.trim();
  const terminationReceiptId = input.terminationReceiptId?.trim();

  if (!participantId) {
    throw new WorkflowError("Authenticated participantId is required to acknowledge cancellation.", "bad_request", 403);
  }
  if (!assignmentId) {
    throw new WorkflowError("Exact assignmentId is required to acknowledge cancellation.", "bad_request", 400);
  }
  if (!Number.isSafeInteger(input.executionGeneration) || input.executionGeneration < 1) {
    throw new WorkflowError("Valid executionGeneration (>= 1) is required to acknowledge cancellation.", "bad_request", 400);
  }
  if (!cancellationIntentId) {
    throw new WorkflowError("Exact cancellationIntentId is required to acknowledge cancellation.", "bad_request", 400);
  }

  const nowIso = new Date().toISOString();

  const outcome = db.sqlite.transaction((): (ValidateCancellationAckResult & { insufficientEvidence?: false }) | { insufficientEvidence: true } => {
    const claim = db.sqlite.prepare(`
      select work_session_id as workSessionId,
             assignment_id as assignmentId,
             participant_id as participantId,
             status,
             execution_generation as executionGeneration,
             uncertain_termination as uncertainTermination,
             termination_receipt_id as terminationReceiptId
        from participant_task_claims
       where work_session_id = ?
       limit 1
    `).get(input.sessionId) as {
      workSessionId: string;
      assignmentId: string;
      participantId: string;
      status: string;
      executionGeneration: number;
      uncertainTermination: number;
      terminationReceiptId?: string | null;
    } | undefined;

    if (!claim) {
      throw new WorkflowError(
        `Work session ${input.sessionId} has no federated participant assignment to acknowledge.`,
        "not_found",
        404,
      );
    }
    if (claim.participantId !== participantId) {
      throw new WorkflowError(
        `Participant ${participantId} does not own assignment on work session ${input.sessionId}.`,
        "conflict",
        403,
      );
    }

    const intent = db.sqlite.prepare(`
      select id,
             parent_work_session_id as parentWorkSessionId,
             target_work_session_id as targetWorkSessionId,
             participant_id as participantId,
             assignment_id as assignmentId,
             execution_generation as executionGeneration,
             status,
             termination_receipt_id as terminationReceiptId,
             acknowledged_by_participant_id as acknowledgedByParticipantId
        from work_session_cancellation_intents
       where id = ?
         and target_work_session_id = ?
       limit 1
    `).get(cancellationIntentId, input.sessionId) as {
      id: string;
      parentWorkSessionId: string;
      targetWorkSessionId: string;
      participantId?: string | null;
      assignmentId?: string | null;
      executionGeneration?: number | null;
      status: string;
      terminationReceiptId?: string | null;
      acknowledgedByParticipantId?: string | null;
    } | undefined;

    if (!intent) {
      throw new WorkflowError(
        `No durable cancellation intent '${cancellationIntentId}' exists for work session ${input.sessionId}.`,
        "conflict",
        409,
      );
    }
    if (intent.participantId && intent.participantId !== participantId) {
      throw new WorkflowError(
        `Cancellation intent ${cancellationIntentId} is bound to another participant.`,
        "conflict",
        403,
      );
    }

    // F-014: Duplicate matching ack returns immutable existing committed result!
    if (
      intent.status === "completed"
      && claim.status === "cancelled"
      && intent.terminationReceiptId === terminationReceiptId
      && intent.acknowledgedByParticipantId === participantId
      && claim.assignmentId === assignmentId
      && claim.executionGeneration === input.executionGeneration
    ) {
      return {
        alreadyCommitted: true,
        cancellationIntentId: intent.id,
        terminationReceiptId: intent.terminationReceiptId,
        assignmentId: claim.assignmentId,
        executionGeneration: claim.executionGeneration,
      };
    }

    if (input.sessionStatus !== "cancelling") {
      throw new WorkflowError(
        `Work session ${input.sessionId} is '${input.sessionStatus}', not 'cancelling'; cancellation acknowledgement refused.`,
        "conflict",
        409,
      );
    }
    if (claim.assignmentId !== assignmentId || (intent.assignmentId && intent.assignmentId !== assignmentId)) {
      throw new WorkflowError(
        `Assignment mismatch on cancellation ack: expected ${claim.assignmentId}, got ${assignmentId}.`,
        "conflict",
        409,
      );
    }
    if (
      claim.executionGeneration !== input.executionGeneration
      || (intent.executionGeneration !== null && intent.executionGeneration !== undefined && intent.executionGeneration !== input.executionGeneration)
    ) {
      throw new WorkflowError(
        `Execution generation mismatch on cancellation ack: active generation is ${claim.executionGeneration}, got ${input.executionGeneration}.`,
        "conflict",
        409,
      );
    }
    if (!terminationReceiptId || terminationReceiptId.length < 4) {
      // Insufficient termination evidence MUST commit & preserve `uncertain`!
      db.sqlite.prepare(`
        update participant_task_claims
           set status = 'uncertain',
               uncertain_termination = 1,
               updated_at = ?
         where work_session_id = ? and participant_id = ?
      `).run(nowIso, input.sessionId, participantId);
      return { insufficientEvidence: true };
    }

    // Commit exact cancellation acknowledgement across intent(s) and claim.
    db.sqlite.prepare(`
      update work_session_cancellation_intents
         set status = 'completed',
             termination_receipt_id = ?,
             acknowledged_by_participant_id = ?,
             acknowledged_at = ?,
             completed_at = ?
       where id = ?
         and target_work_session_id = ?
    `).run(terminationReceiptId, participantId, nowIso, nowIso, intent.id, input.sessionId);

    // Also mark any sibling/parent intent pointing at this exact target session completed.
    db.sqlite.prepare(`
      update work_session_cancellation_intents
         set status = 'completed',
             termination_receipt_id = coalesce(termination_receipt_id, ?),
             acknowledged_by_participant_id = coalesce(acknowledged_by_participant_id, ?),
             acknowledged_at = coalesce(acknowledged_at, ?),
             completed_at = coalesce(completed_at, ?)
       where target_work_session_id = ?
         and status != 'completed'
    `).run(terminationReceiptId, participantId, nowIso, nowIso, input.sessionId);

    db.sqlite.prepare(`
      update participant_task_claims
         set status = 'cancelled',
             uncertain_termination = 0,
             termination_receipt_id = ?,
             lease_expires_at = ?,
             updated_at = ?
       where work_session_id = ?
         and assignment_id = ?
         and execution_generation = ?
         and participant_id = ?
    `).run(
      terminationReceiptId,
      nowIso,
      nowIso,
      input.sessionId,
      assignmentId,
      input.executionGeneration,
      participantId,
    );

    return {
      alreadyCommitted: false,
      cancellationIntentId: intent.id,
      terminationReceiptId,
      assignmentId,
      executionGeneration: input.executionGeneration,
    };
  })();

  if (outcome.insufficientEvidence) {
    throw new WorkflowError(
      `Insufficient termination evidence for ${input.sessionId}: non-empty terminationReceiptId (>= 4 chars) is required; execution remains uncertain.`,
      "conflict",
      409,
    );
  }
  return outcome;
}
