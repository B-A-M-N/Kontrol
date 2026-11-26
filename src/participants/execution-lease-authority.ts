/**
 * Participant Execution Lease & Deadline Authority (F-023, Section 14).
 *
 * Security & lifecycle invariants:
 * - Every claim lease is strictly clamped to
 *   `min(requestedLeaseDeadline, assignmentDeadline, rootDeadlineAt)`.
 * - Expired assignments and expired root deadlines are rejected fail-closed.
 * - Lease renewal refuses revoked/non-approved participants, cancelling or
 *   terminal work sessions, uncertain executions, mismatched assignment IDs,
 *   and stale execution generations.
 */
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { participantTaskClaims, type ParticipantTaskClaimRow } from "../db/schema.js";
import type { createParticipantDirectory } from "./directory.js";
import { ParticipantError, type ParticipantTaskClaim } from "./types.js";
import { assertParticipantWorkspaceAuthorized } from "./workspace-authority.js";

export const DEFAULT_CLAIM_LEASE_MS = 10 * 60_000;
const MIN_CLAIM_LEASE_MS = 10_000;
const MAX_CLAIM_LEASE_MS = 60 * 60_000;
const TERMINAL_OR_CANCELLING_SESSION_STATUSES = new Set([
  "approved",
  "rejected",
  "cancelled",
  "cancelling",
  "failed",
  "failed_protocol",
]);

export function clampLeaseDeadlineMs(input: {
  nowMs: number;
  requestedLeaseMs?: number;
  assignmentDeadlineAt?: string | null;
  rootDeadlineAt?: string | null;
}): { leaseExpiresAt: string; effectiveDeadlineAt: string } {
  const leaseMs = Math.max(
    MIN_CLAIM_LEASE_MS,
    Math.min(MAX_CLAIM_LEASE_MS, input.requestedLeaseMs ?? DEFAULT_CLAIM_LEASE_MS),
  );
  const requestedEndMs = input.nowMs + leaseMs;

  const assignmentDeadlineMs = input.assignmentDeadlineAt ? Date.parse(input.assignmentDeadlineAt) : NaN;
  const rootDeadlineMs = input.rootDeadlineAt ? Date.parse(input.rootDeadlineAt) : NaN;

  if (Number.isFinite(assignmentDeadlineMs) && assignmentDeadlineMs <= input.nowMs) {
    throw new ParticipantError(
      `Assignment deadline expired at ${input.assignmentDeadlineAt}; execution lease refused.`,
      "deadline_exceeded",
      409,
    );
  }
  if (Number.isFinite(rootDeadlineMs) && rootDeadlineMs <= input.nowMs) {
    throw new ParticipantError(
      `Root delegation deadline expired at ${input.rootDeadlineAt}; execution lease refused.`,
      "deadline_exceeded",
      409,
    );
  }

  let effectiveDeadlineMs = requestedEndMs;
  if (Number.isFinite(assignmentDeadlineMs)) {
    effectiveDeadlineMs = Math.min(effectiveDeadlineMs, assignmentDeadlineMs);
  }
  if (Number.isFinite(rootDeadlineMs)) {
    effectiveDeadlineMs = Math.min(effectiveDeadlineMs, rootDeadlineMs);
  }

  let hardDeadlineMs = Number.isFinite(assignmentDeadlineMs) ? assignmentDeadlineMs : requestedEndMs;
  if (Number.isFinite(rootDeadlineMs)) {
    hardDeadlineMs = Math.min(hardDeadlineMs, rootDeadlineMs);
  }

  return {
    leaseExpiresAt: new Date(effectiveDeadlineMs).toISOString(),
    effectiveDeadlineAt: new Date(hardDeadlineMs).toISOString(),
  };
}

export function renewParticipantTaskLease(
  database: DatabaseHandle,
  directory: ReturnType<typeof createParticipantDirectory>,
  rowMapper: (row: ParticipantTaskClaimRow) => ParticipantTaskClaim,
  input: {
    participantId: string;
    workSessionId: string;
    assignmentId: string;
    executionGeneration: number;
    leaseMs?: number;
    principalAuthorizedWorkspaceIds?: ReadonlySet<string>;
    nowMs?: number;
  },
): ParticipantTaskClaim {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return database.sqlite.transaction(() => {
    const participant = directory.get(input.participantId);
    if (!participant) {
      throw new ParticipantError(`Unknown participant: ${input.participantId}`, "not_found", 404);
    }
    if (participant.enrollmentStatus !== "approved") {
      throw new ParticipantError(
        `Participant ${input.participantId} is ${participant.enrollmentStatus}; lease renewal denied.`,
        participant.enrollmentStatus === "revoked" ? "revoked" : "not_approved",
        403,
      );
    }
    if (!participant.effectiveCapabilities.includes("task:execute")) {
      throw new ParticipantError(
        `Participant ${input.participantId} lacks effective task:execute capability; lease renewal denied.`,
        "forbidden",
        403,
      );
    }

    const wsRow = database.sqlite.prepare(`
      select id,
             workspace_session_id as workspaceSessionId,
             status,
             root_deadline_at as rootDeadlineAt,
             root_work_session_id as rootWorkSessionId
        from work_sessions
       where id = ?
       limit 1
    `).get(input.workSessionId) as {
      id: string;
      workspaceSessionId: string;
      status: string;
      rootDeadlineAt?: string | null;
      rootWorkSessionId?: string | null;
    } | undefined;
    if (!wsRow) {
      throw new ParticipantError(`Work session not found: ${input.workSessionId}`, "not_found", 404);
    }
    if (TERMINAL_OR_CANCELLING_SESSION_STATUSES.has(wsRow.status)) {
      throw new ParticipantError(
        `Work session ${input.workSessionId} is ${wsRow.status}; lease renewal refused.`,
        "conflict",
        409,
      );
    }

    assertParticipantWorkspaceAuthorized({
      participantId: participant.participantId,
      scope: participant.workspaceScope,
      workspaceId: wsRow.workspaceSessionId,
      principalAuthorizedWorkspaceIds: input.principalAuthorizedWorkspaceIds,
    });

    const existing = database.db
      .select()
      .from(participantTaskClaims)
      .where(eq(participantTaskClaims.workSessionId, input.workSessionId))
      .get();
    if (!existing) {
      throw new ParticipantError(`No task claim exists for work session ${input.workSessionId}.`, "not_found", 404);
    }
    if (existing.participantId !== input.participantId) {
      throw new ParticipantError(
        `Work session ${input.workSessionId} is owned by another participant.`,
        "forbidden",
        403,
      );
    }
    if (existing.assignmentId !== input.assignmentId) {
      throw new ParticipantError(
        `Assignment mismatch for ${input.workSessionId}: expected ${existing.assignmentId}, got ${input.assignmentId}.`,
        "stale_execution_generation",
        409,
      );
    }
    if (existing.executionGeneration !== input.executionGeneration) {
      throw new ParticipantError(
        `Stale execution generation for ${input.workSessionId}: active generation is ${existing.executionGeneration}, got ${input.executionGeneration}.`,
        "stale_execution_generation",
        409,
      );
    }
    if (existing.uncertainTermination || !["claimed", "executing", "submitted"].includes(existing.status)) {
      throw new ParticipantError(
        `Cannot renew lease for assignment ${existing.assignmentId} in state '${existing.status}' (uncertain=${Boolean(existing.uncertainTermination)}).`,
        "execution_uncertain",
        409,
      );
    }
    if (existing.leaseExpiresAt && Date.parse(existing.leaseExpiresAt) <= nowMs) {
      throw new ParticipantError(
        `Execution lease for ${existing.assignmentId} already expired at ${existing.leaseExpiresAt}; cannot renew expired lease.`,
        "deadline_exceeded",
        409,
      );
    }

    let rootDeadlineAt = wsRow.rootDeadlineAt ?? undefined;
    if (!rootDeadlineAt && wsRow.rootWorkSessionId && wsRow.rootWorkSessionId !== wsRow.id) {
      const rootRow = database.sqlite.prepare(
        "select root_deadline_at as rootDeadlineAt from work_sessions where id = ? limit 1",
      ).get(wsRow.rootWorkSessionId) as { rootDeadlineAt?: string | null } | undefined;
      rootDeadlineAt = rootRow?.rootDeadlineAt ?? undefined;
    }

    const clamped = clampLeaseDeadlineMs({
      nowMs,
      requestedLeaseMs: input.leaseMs,
      assignmentDeadlineAt: existing.deadlineAt,
      rootDeadlineAt,
    });

    database.sqlite.prepare(`
      update participant_task_claims
         set lease_expires_at = ?,
             updated_at = ?
       where work_session_id = ?
         and assignment_id = ?
         and execution_generation = ?
         and participant_id = ?
         and uncertain_termination = 0
         and status in ('claimed', 'executing', 'submitted')
    `).run(
      clamped.leaseExpiresAt,
      nowIso,
      input.workSessionId,
      input.assignmentId,
      input.executionGeneration,
      input.participantId,
    );

    const updated = database.db
      .select()
      .from(participantTaskClaims)
      .where(eq(participantTaskClaims.workSessionId, input.workSessionId))
      .get()!;
    return rowMapper(updated);
  })();
}
