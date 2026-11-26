/**
 * Fenced Participant Assignment & Pull-Claim Store (F-001, F-003, F-007, F-021, F-023, R-003).
 *
 * Security & lifecycle invariants:
 * - Never overwrites an active (`claimed`, `executing`, `cancelling`, `uncertain`)
 *   assignment via blind upsert; reassignment requires explicit termination confirmation.
 * - Lease expiry transitions an active execution to `uncertain` (`uncertain_termination = 1`)
 *   rather than blindly re-issuing the task while remote execution may still be running.
 * - Claim leases are clamped to `min(requestedLeaseDeadline, assignmentDeadline, rootDeadlineAt)`
 *   and expired assignments are refused via `execution-lease-authority.ts` (F-023).
 * - Explicit `workSessionId` claims and automatic pull claims enforce the exact same
 *   work-session eligibility and workspace-scope intersection via `workspace-authority.ts`.
 * - Every successful claim returns a complete immutable `ParticipantExecutionEnvelope`.
 */
import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { participantTaskClaims, type ParticipantTaskClaimRow } from "../db/schema.js";
import { verifyPersistedParticipantCredential } from "./credential-authority.js";
import { createParticipantDirectory } from "./directory.js";
import { buildParticipantExecutionEnvelope, deriveAllowedOperations } from "./execution-binding.js";
import {
  clampLeaseDeadlineMs,
  renewParticipantTaskLease,
} from "./execution-lease-authority.js";
import {
  ParticipantError,
  type ParticipantAssignmentStatus,
  type ParticipantExecutionEnvelope,
  type ParticipantTaskClaim,
} from "./types.js";
import { assertParticipantWorkspaceAuthorized } from "./workspace-authority.js";

const ELIGIBLE_SESSION_STATUSES = new Set(["in_progress", "changes_requested", "resuming"]);
const BLOCKING_ASSIGNMENT_STATUSES = new Set(["claimed", "executing", "cancelling", "uncertain"]);

function parseAllowedOps(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function rowToParticipantTaskClaim(row: ParticipantTaskClaimRow): ParticipantTaskClaim {
  return {
    assignmentId: row.assignmentId ?? `passign_${row.workSessionId}`,
    workSessionId: row.workSessionId,
    participantId: row.participantId,
    claimToken: row.claimToken,
    status: row.status as ParticipantAssignmentStatus,
    executionGeneration: row.executionGeneration ?? 1,
    ...(row.runId ? { runId: row.runId } : {}),
    ...(row.dispatchAttemptId ? { dispatchAttemptId: row.dispatchAttemptId } : {}),
    allowedOperations: parseAllowedOps(row.allowedOperationsJson),
    ...(row.deadlineAt ? { deadlineAt: row.deadlineAt } : {}),
    uncertainTermination: Boolean(row.uncertainTermination),
    ...(row.continuationId ? { continuationId: row.continuationId } : {}),
    ...(row.continuationAcknowledgedAt ? { continuationAcknowledgedAt: row.continuationAcknowledgedAt } : {}),
    ...(row.continuationConsumedAt ? { continuationConsumedAt: row.continuationConsumedAt } : {}),
    ...(row.terminationReceiptId ? { terminationReceiptId: row.terminationReceiptId } : {}),
    ...(row.claimedAt ? { claimedAt: row.claimedAt } : {}),
    ...(row.leaseExpiresAt ? { leaseExpiresAt: row.leaseExpiresAt } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function createAssignmentStore(
  database: DatabaseHandle,
  directory = createParticipantDirectory(database),
) {
  function assignWorkSession(input: {
    workSessionId: string;
    participantId: string;
    runId?: string;
    dispatchAttemptId?: string;
    deadlineAt?: string;
    idempotencyKey?: string;
    principalAuthorizedWorkspaceIds?: ReadonlySet<string>;
  }): ParticipantTaskClaim {
    const participant = directory.get(input.participantId);
    if (!participant) throw new ParticipantError(`Participant not found: ${input.participantId}`, "not_found", 404);
    if (participant.enrollmentStatus !== "approved") {
      throw new ParticipantError(`Participant ${input.participantId} is ${participant.enrollmentStatus}, not approved.`, "not_approved", 403);
    }
    if (!participant.effectiveCapabilities.includes("task:execute")) {
      throw new ParticipantError(`Participant ${input.participantId} does not hold effective task:execute capability.`, "forbidden", 403);
    }

    const wsRow = database.sqlite
      .prepare("select id, workspace_session_id as workspaceSessionId, status from work_sessions where id = ? limit 1")
      .get(input.workSessionId) as { id: string; workspaceSessionId: string; status: string } | undefined;
    if (!wsRow) throw new ParticipantError(`Work session not found: ${input.workSessionId}`, "not_found", 404);
    if (!ELIGIBLE_SESSION_STATUSES.has(wsRow.status)) {
      throw new ParticipantError(`Work session ${input.workSessionId} is ${wsRow.status} and cannot accept an assignment.`, "conflict", 409);
    }

    assertParticipantWorkspaceAuthorized({
      participantId: participant.participantId,
      scope: participant.workspaceScope,
      workspaceId: wsRow.workspaceSessionId,
      principalAuthorizedWorkspaceIds: input.principalAuthorizedWorkspaceIds,
    });

    const now = new Date().toISOString();
    const allowedOps = deriveAllowedOperations(participant);
    const deadlineAt = input.deadlineAt ?? new Date(Date.now() + 30 * 60_000).toISOString();

    return database.sqlite.transaction(() => {
      const existing = database.db
        .select()
        .from(participantTaskClaims)
        .where(eq(participantTaskClaims.workSessionId, input.workSessionId))
        .get();

      if (existing) {
        if (input.idempotencyKey && existing.idempotencyKey === input.idempotencyKey && existing.participantId === input.participantId) {
          return rowToParticipantTaskClaim(existing);
        }
        if (existing.uncertainTermination || BLOCKING_ASSIGNMENT_STATUSES.has(existing.status)) {
          throw new ParticipantError(
            `Work session ${input.workSessionId} has an active or uncertain assignment (${existing.status}) for ${existing.participantId}; confirm termination before reassigning.`,
            "execution_uncertain",
            409,
          );
        }
      }

      const nextGen = (existing?.executionGeneration ?? 0) + 1;
      const assignmentId = `passign_${randomUUID()}`;
      const claimToken = `pclaim_${randomUUID()}`;

      database.sqlite.prepare(`
        insert into participant_task_claims (
          work_session_id, assignment_id, participant_id, claim_token, status,
          execution_generation, run_id, dispatch_attempt_id, allowed_operations_json,
          deadline_at, uncertain_termination, idempotency_key, created_at, updated_at
        ) values (?, ?, ?, ?, 'assigned', ?, ?, ?, ?, ?, 0, ?, ?, ?)
        on conflict(work_session_id) do update set
          assignment_id = excluded.assignment_id,
          participant_id = excluded.participant_id,
          claim_token = excluded.claim_token,
          status = 'assigned',
          execution_generation = excluded.execution_generation,
          run_id = excluded.run_id,
          dispatch_attempt_id = excluded.dispatch_attempt_id,
          allowed_operations_json = excluded.allowed_operations_json,
          deadline_at = excluded.deadline_at,
          uncertain_termination = 0,
          continuation_id = null,
          continuation_acknowledged_at = null,
          continuation_consumed_at = null,
          termination_receipt_id = null,
          idempotency_key = excluded.idempotency_key,
          claimed_at = null,
          lease_expires_at = null,
          updated_at = excluded.updated_at
      `).run(
        input.workSessionId,
        assignmentId,
        input.participantId,
        claimToken,
        nextGen,
        input.runId ?? null,
        input.dispatchAttemptId ?? null,
        JSON.stringify(allowedOps),
        deadlineAt,
        input.idempotencyKey ?? null,
        now,
        now,
      );

      database.sqlite.prepare("update work_sessions set assigned_participant_id = ?, updated_at = ? where id = ?")
        .run(input.participantId, now, input.workSessionId);

      const row = database.db
        .select()
        .from(participantTaskClaims)
        .where(eq(participantTaskClaims.workSessionId, input.workSessionId))
        .get()!;
      return rowToParticipantTaskClaim(row);
    })();
  }

  /**
   * Reconcile expired participant leases WITHOUT assuming remote execution stopped:
   * expired `claimed`/`executing` assignments transition to `uncertain` (`uncertain_termination = 1`).
   */
  function reconcileExpiredClaims(nowIso = new Date().toISOString()): number {
    const res = database.sqlite.prepare(`
      update participant_task_claims
         set status = 'uncertain',
             uncertain_termination = 1,
             updated_at = ?
       where status in ('claimed', 'executing')
         and lease_expires_at is not null
         and lease_expires_at <= ?
    `).run(nowIso, nowIso);
    return res.changes;
  }

  function claimAssignedTask(input: {
    participantId: string;
    credential?: string;
    trustedTransportAuthenticated?: boolean;
    workSessionId?: string;
    workspaceId?: string;
    leaseMs?: number;
    principalAuthorizedWorkspaceIds?: ReadonlySet<string>;
    nowMs?: number;
  }): {
    claim: ParticipantTaskClaim;
    envelope: ParticipantExecutionEnvelope;
    workSessionId: string;
    workspaceSessionId: string;
  } | undefined {
    if (!input.trustedTransportAuthenticated) {
      verifyPersistedParticipantCredential(database, {
        participantId: input.participantId,
        rawToken: input.credential,
      });
    }
    const participant = directory.get(input.participantId);
    if (!participant) throw new ParticipantError(`Unknown participant: ${input.participantId}`, "not_found", 404);
    if (participant.enrollmentStatus !== "approved") {
      throw new ParticipantError(`Participant ${input.participantId} cannot claim tasks in status=${participant.enrollmentStatus}.`, "not_approved", 403);
    }
    if (!participant.effectiveCapabilities.includes("task:execute")) {
      throw new ParticipantError(`Participant ${input.participantId} lacks effective task:execute capability.`, "forbidden", 403);
    }

    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // Fence any expired active leases into durable `uncertain` BEFORE entering
    // the claim transaction so throwing `execution_uncertain` does not roll back
    // the expired-lease fence!
    reconcileExpiredClaims(nowIso);

    return database.sqlite.transaction(() => {
      const candidate = input.workSessionId
        ? database.sqlite.prepare(`
            select c.work_session_id as workSessionId, c.participant_id as participantId,
                   c.status, c.lease_expires_at as leaseExpiresAt,
                   c.deadline_at as deadlineAt,
                   c.uncertain_termination as uncertainTermination,
                   ws.workspace_session_id as workspaceSessionId,
                   ws.status as workSessionStatus,
                   ws.root_deadline_at as rootDeadlineAt,
                   ws.root_work_session_id as rootWorkSessionId
              from participant_task_claims c
              join work_sessions ws on ws.id = c.work_session_id
             where c.work_session_id = ?
             limit 1
          `).get(input.workSessionId) as Record<string, unknown> | undefined
        : database.sqlite.prepare(`
            select c.work_session_id as workSessionId, c.participant_id as participantId,
                   c.status, c.lease_expires_at as leaseExpiresAt,
                   c.deadline_at as deadlineAt,
                   c.uncertain_termination as uncertainTermination,
                   ws.workspace_session_id as workspaceSessionId,
                   ws.status as workSessionStatus,
                   ws.root_deadline_at as rootDeadlineAt,
                   ws.root_work_session_id as rootWorkSessionId
              from participant_task_claims c
              join work_sessions ws on ws.id = c.work_session_id
             where c.participant_id = ?
               and c.status = 'assigned'
               and c.uncertain_termination = 0
               and ws.status in ('in_progress', 'changes_requested', 'resuming')
             order by c.created_at asc
             limit 1
          `).get(input.participantId) as Record<string, unknown> | undefined;

      if (!candidate) return undefined;
      const wsId = String(candidate.workSessionId);
      const wsSessionId = String(candidate.workspaceSessionId);
      const wsStatus = String(candidate.workSessionStatus);
      const claimStatus = String(candidate.status);

      if (candidate.participantId !== input.participantId) {
        throw new ParticipantError(`Work session ${wsId} is assigned to another participant.`, "forbidden", 403);
      }
      if (input.workspaceId && wsSessionId !== input.workspaceId) {
        throw new ParticipantError(`Work session ${wsId} belongs to workspace ${wsSessionId}, not ${input.workspaceId}.`, "workspace_denied", 403);
      }
      assertParticipantWorkspaceAuthorized({
        participantId: participant.participantId,
        scope: participant.workspaceScope,
        workspaceId: wsSessionId,
        principalAuthorizedWorkspaceIds: input.principalAuthorizedWorkspaceIds,
      });
      if (!ELIGIBLE_SESSION_STATUSES.has(wsStatus)) {
        throw new ParticipantError(`Work session ${wsId} is ${wsStatus} and cannot be claimed.`, "conflict", 409);
      }
      if (Number(candidate.uncertainTermination) === 1 || claimStatus === "uncertain") {
        throw new ParticipantError(
          `Work session ${wsId} has an uncertain prior execution; confirm termination before claiming.`,
          "execution_uncertain",
          409,
        );
      }
      if (claimStatus === "cancelling" || claimStatus === "cancelled" || claimStatus === "completed") {
        throw new ParticipantError(`Work session ${wsId} assignment is ${claimStatus} and cannot be claimed.`, "conflict", 409);
      }

      // F-023: Resolve root deadline and clamp lease strictly within assignment + root bounds.
      let rootDeadlineAt = typeof candidate.rootDeadlineAt === "string" ? candidate.rootDeadlineAt : undefined;
      const rootWsId = typeof candidate.rootWorkSessionId === "string" ? candidate.rootWorkSessionId : undefined;
      if (!rootDeadlineAt && rootWsId && rootWsId !== wsId) {
        const rootRow = database.sqlite.prepare(
          "select root_deadline_at as rootDeadlineAt from work_sessions where id = ? limit 1",
        ).get(rootWsId) as { rootDeadlineAt?: string | null } | undefined;
        rootDeadlineAt = rootRow?.rootDeadlineAt ?? undefined;
      }
      const assignmentDeadlineAt = typeof candidate.deadlineAt === "string" ? candidate.deadlineAt : undefined;

      const existingLease = typeof candidate.leaseExpiresAt === "string" ? candidate.leaseExpiresAt : undefined;
      if ((claimStatus === "claimed" || claimStatus === "executing") && existingLease && existingLease > nowIso) {
        // Still reject replay if the assignment/root deadline has passed!
        clampLeaseDeadlineMs({
          nowMs,
          requestedLeaseMs: input.leaseMs,
          assignmentDeadlineAt,
          rootDeadlineAt,
        });
        const row = database.db.select().from(participantTaskClaims).where(eq(participantTaskClaims.workSessionId, wsId)).get()!;
        const claim = rowToParticipantTaskClaim(row);
        const envelope = buildParticipantExecutionEnvelope(database, claim, participant);
        return { claim, envelope, workSessionId: wsId, workspaceSessionId: wsSessionId };
      }
      if (claimStatus !== "assigned") {
        throw new ParticipantError(`Work session ${wsId} assignment is in state ${claimStatus}; cannot claim.`, "conflict", 409);
      }

      const clamped = clampLeaseDeadlineMs({
        nowMs,
        requestedLeaseMs: input.leaseMs,
        assignmentDeadlineAt,
        rootDeadlineAt,
      });

      database.sqlite.prepare(`
        update participant_task_claims
           set status = 'claimed',
               claimed_at = ?,
               lease_expires_at = ?,
               updated_at = ?
         where work_session_id = ? and participant_id = ? and status = 'assigned'
      `).run(nowIso, clamped.leaseExpiresAt, nowIso, wsId, input.participantId);

      // Update correlated dispatch attempt status to accepted if present.
      const updated = database.db.select().from(participantTaskClaims).where(eq(participantTaskClaims.workSessionId, wsId)).get()!;
      if (updated.dispatchAttemptId) {
        database.sqlite.prepare(
          "update acp_run_dispatch_attempts set status = 'accepted', updated_at = ? where dispatch_idempotency_key = ? and status in ('dispatching', 'unstarted')",
        ).run(nowIso, updated.dispatchAttemptId);
      }

      const claim = rowToParticipantTaskClaim(updated);
      const envelope = buildParticipantExecutionEnvelope(database, claim, participant);
      return { claim, envelope, workSessionId: wsId, workspaceSessionId: wsSessionId };
    })();
  }

  function renewTaskLease(input: {
    participantId: string;
    workSessionId: string;
    assignmentId: string;
    executionGeneration: number;
    leaseMs?: number;
    principalAuthorizedWorkspaceIds?: ReadonlySet<string>;
    nowMs?: number;
  }): ParticipantTaskClaim {
    return renewParticipantTaskLease(database, directory, rowToParticipantTaskClaim, input);
  }

  function markClaimSubmitted(input: {
    workSessionId: string;
    participantId: string;
    assignmentId: string;
    executionGeneration: number;
    continuationId?: string;
  }): void {
    const nowIso = new Date().toISOString();
    database.sqlite.prepare(`
      update participant_task_claims
         set status = 'submitted',
             continuation_consumed_at = case
               when ? is not null and continuation_id = ? then ?
               else continuation_consumed_at
             end,
             updated_at = ?
       where work_session_id = ?
         and participant_id = ?
         and assignment_id = ?
         and execution_generation = ?
    `).run(
      input.continuationId ?? null,
      input.continuationId ?? null,
      nowIso,
      nowIso,
      input.workSessionId,
      input.participantId,
      input.assignmentId,
      input.executionGeneration,
    );
  }

  /**
   * Affirmative termination acknowledgement for a cancelling or uncertain
   * participant assignment. Permits safe cleanup or operator-approved retry.
   */
  function confirmExecutionTerminated(input: {
    workSessionId: string;
    participantId?: string;
    terminalStatus: "cancelled" | "released";
    terminationReceiptId?: string;
  }): ParticipantTaskClaim | undefined {
    const now = new Date().toISOString();
    const existing = database.db
      .select()
      .from(participantTaskClaims)
      .where(eq(participantTaskClaims.workSessionId, input.workSessionId))
      .get();
    if (!existing) return undefined;
    if (input.participantId && existing.participantId !== input.participantId) {
      throw new ParticipantError(`Work session ${input.workSessionId} is not assigned to ${input.participantId}.`, "forbidden", 403);
    }
    database.sqlite.prepare(`
      update participant_task_claims
         set status = ?,
             uncertain_termination = 0,
             termination_receipt_id = coalesce(?, termination_receipt_id),
             lease_expires_at = ?,
             updated_at = ?
       where work_session_id = ?
    `).run(input.terminalStatus, input.terminationReceiptId ?? null, now, now, input.workSessionId);
    const updated = database.db
      .select()
      .from(participantTaskClaims)
      .where(eq(participantTaskClaims.workSessionId, input.workSessionId))
      .get();
    return updated ? rowToParticipantTaskClaim(updated) : undefined;
  }

  function listClaimsForParticipant(participantId: string): ParticipantTaskClaim[] {
    return database.db
      .select()
      .from(participantTaskClaims)
      .where(eq(participantTaskClaims.participantId, participantId))
      .orderBy(desc(participantTaskClaims.createdAt))
      .all()
      .map(rowToParticipantTaskClaim);
  }

  function getClaimForWorkSession(workSessionId: string): ParticipantTaskClaim | undefined {
    const row = database.db
      .select()
      .from(participantTaskClaims)
      .where(eq(participantTaskClaims.workSessionId, workSessionId))
      .get();
    return row ? rowToParticipantTaskClaim(row) : undefined;
  }

  function completeClaimForWorkSession(workSessionId: string, status: "completed" | "cancelled" | "released"): void {
    const now = new Date().toISOString();
    database.sqlite.prepare(
      "update participant_task_claims set status = ?, uncertain_termination = 0, lease_expires_at = ?, updated_at = ? where work_session_id = ?",
    ).run(status, now, now, workSessionId);
  }

  return {
    assignWorkSession,
    reconcileExpiredClaims,
    claimAssignedTask,
    renewTaskLease,
    markClaimSubmitted,
    confirmExecutionTerminated,
    listClaimsForParticipant,
    getClaimForWorkSession,
    completeClaimForWorkSession,
  };
}
