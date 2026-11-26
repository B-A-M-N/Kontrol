/**
 * Participant Continuation Lifecycle Bridge (F-022).
 *
 * Extends Kontrol's EXISTING `ContinuationManager` (NEVER creates a second
 * continuation store):
 *   Feedback committed -> Continuation created -> Participant claims &
 *   acknowledges exact continuationId -> New execution generation + new
 *   `acp_run_dispatch_attempts` row admitted -> Prior generation fenced ->
 *   Corrected submission bound to new attempt & generation.
 *
 * Explicitly distinguishes:
 * - `native_acp_session_resume` (verified `local_acp` with effective `session:resume`)
 * - `mcp_logical_task_continuity` (all other participants, including `mcp_only`)
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { AgentRegistryManager } from "../acp-registry.js";
import type { Continuation, ContinuationManager } from "../continuation.js";
import type { DatabaseHandle } from "../db/client.js";
import { participantTaskClaims } from "../db/schema.js";
import type { EventStore } from "../event-log.js";
import type { WorkSessionManager } from "../work-sessions.js";
import { rowToParticipantTaskClaim } from "./assignment-store.js";
import { createParticipantDirectory } from "./directory.js";
import { buildParticipantExecutionEnvelope, resolveParticipantContinuityKind } from "./execution-binding.js";
import { clampLeaseDeadlineMs } from "./execution-lease-authority.js";
import {
  ParticipantError,
  type ParticipantContinuityKind,
  type ParticipantExecutionEnvelope,
  type ParticipantTaskClaim,
} from "./types.js";
import { assertParticipantWorkspaceAuthorized } from "./workspace-authority.js";

export interface ParticipantContinuationBridgeDeps {
  db: DatabaseHandle;
  continuationManager: ContinuationManager;
  workSessions: WorkSessionManager;
  agentRegistry?: AgentRegistryManager;
  eventStore?: EventStore;
}

export function claimParticipantContinuation(
  deps: ParticipantContinuationBridgeDeps,
  input: {
    participantId: string;
    workSessionId: string;
    continuationId?: string;
    principalAuthorizedWorkspaceIds?: ReadonlySet<string>;
  },
): {
  continuation: Continuation;
  claim: ParticipantTaskClaim;
  continuityKind: ParticipantContinuityKind;
} {
  const directory = createParticipantDirectory(deps.db);
  const participant = directory.get(input.participantId);
  if (!participant) {
    throw new ParticipantError(`Unknown participant: ${input.participantId}`, "not_found", 404);
  }
  if (participant.enrollmentStatus !== "approved") {
    throw new ParticipantError(
      `Participant ${input.participantId} is ${participant.enrollmentStatus}; cannot claim continuation.`,
      participant.enrollmentStatus === "revoked" ? "revoked" : "not_approved",
      403,
    );
  }
  if (!participant.effectiveCapabilities.includes("task:execute")) {
    throw new ParticipantError(
      `Participant ${input.participantId} lacks effective task:execute capability.`,
      "forbidden",
      403,
    );
  }

  const session = deps.workSessions.get(input.workSessionId);
  if (!session) {
    throw new ParticipantError(`Work session not found: ${input.workSessionId}`, "not_found", 404);
  }
  if (["approved", "rejected", "cancelled", "cancelling", "failed", "failed_protocol"].includes(session.status)) {
    throw new ParticipantError(
      `Work session ${input.workSessionId} is ${session.status}; cannot claim continuation.`,
      "conflict",
      409,
    );
  }

  assertParticipantWorkspaceAuthorized({
    participantId: participant.participantId,
    scope: participant.workspaceScope,
    workspaceId: session.workspaceSessionId,
    principalAuthorizedWorkspaceIds: input.principalAuthorizedWorkspaceIds,
  });

  const existingClaim = deps.db.db
    .select()
    .from(participantTaskClaims)
    .where(eq(participantTaskClaims.workSessionId, input.workSessionId))
    .get();
  if (!existingClaim || existingClaim.participantId !== input.participantId) {
    throw new ParticipantError(
      `Participant ${input.participantId} does not hold the assignment for work session ${input.workSessionId}.`,
      "forbidden",
      403,
    );
  }
  if (existingClaim.uncertainTermination || ["cancelling", "cancelled", "completed", "released"].includes(existingClaim.status)) {
    throw new ParticipantError(
      `Assignment ${existingClaim.assignmentId} is in state '${existingClaim.status}'; cannot claim continuation.`,
      "conflict",
      409,
    );
  }

  const claimOwner = `participant:${input.participantId}`;
  const sessionContinuations = deps.continuationManager.listForSession(input.workSessionId);
  const candidate = input.continuationId
    ? sessionContinuations.find((c) => c.id === input.continuationId)
    : sessionContinuations
        .filter((c) => c.status === "pending" || (c.status === "claimed" && c.claimOwner === claimOwner))
        .sort((a, b) => b.reviewEpoch - a.reviewEpoch)[0];

  if (!candidate) {
    throw new ParticipantError(
      input.continuationId
        ? `Continuation ${input.continuationId} not found for work session ${input.workSessionId}.`
        : `No pending continuation available for work session ${input.workSessionId}.`,
      "not_found",
      404,
    );
  }
  if (candidate.status === "completed" || candidate.status === "superseded") {
    throw new ParticipantError(
      `Continuation ${candidate.id} is already ${candidate.status}.`,
      "conflict",
      409,
    );
  }

  const claimed = candidate.status === "claimed" && candidate.claimOwner === claimOwner
    ? candidate
    : deps.continuationManager.claim(claimOwner, { id: candidate.id });
  if (!claimed) {
    throw new ParticipantError(
      `Continuation ${candidate.id} could not be claimed (already claimed by another owner).`,
      "conflict",
      409,
    );
  }

  const nowIso = new Date().toISOString();
  deps.db.sqlite.prepare(`
    update participant_task_claims
       set continuation_id = ?,
           updated_at = ?
     where work_session_id = ? and participant_id = ?
  `).run(claimed.id, nowIso, input.workSessionId, input.participantId);

  const updatedRow = deps.db.db
    .select()
    .from(participantTaskClaims)
    .where(eq(participantTaskClaims.workSessionId, input.workSessionId))
    .get()!;

  return {
    continuation: claimed,
    claim: rowToParticipantTaskClaim(updatedRow),
    continuityKind: resolveParticipantContinuityKind(participant),
  };
}

export function acknowledgeParticipantContinuation(
  deps: ParticipantContinuationBridgeDeps,
  input: {
    participantId: string;
    workSessionId: string;
    assignmentId: string;
    executionGeneration: number;
    continuationId: string;
    leaseMs?: number;
    principalAuthorizedWorkspaceIds?: ReadonlySet<string>;
    nowMs?: number;
  },
): {
  continuation: Continuation;
  claim: ParticipantTaskClaim;
  envelope: ParticipantExecutionEnvelope;
  continuityKind: ParticipantContinuityKind;
  previousExecutionGeneration: number;
  executionGeneration: number;
  dispatchAttemptId?: string;
} {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const directory = createParticipantDirectory(deps.db);

  return deps.db.sqlite.transaction(() => {
    const participant = directory.get(input.participantId);
    if (!participant) {
      throw new ParticipantError(`Unknown participant: ${input.participantId}`, "not_found", 404);
    }
    if (participant.enrollmentStatus !== "approved") {
      throw new ParticipantError(
        `Participant ${input.participantId} is ${participant.enrollmentStatus}; cannot acknowledge continuation.`,
        participant.enrollmentStatus === "revoked" ? "revoked" : "not_approved",
        403,
      );
    }
    if (!participant.effectiveCapabilities.includes("task:execute")) {
      throw new ParticipantError(
        `Participant ${input.participantId} lacks effective task:execute capability.`,
        "forbidden",
        403,
      );
    }

    const wsRow = deps.db.sqlite.prepare(`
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
    if (["approved", "rejected", "cancelled", "cancelling", "failed", "failed_protocol"].includes(wsRow.status)) {
      throw new ParticipantError(
        `Work session ${input.workSessionId} is ${wsRow.status}; cannot acknowledge continuation.`,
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

    const existing = deps.db.db
      .select()
      .from(participantTaskClaims)
      .where(eq(participantTaskClaims.workSessionId, input.workSessionId))
      .get();
    if (!existing || existing.participantId !== input.participantId) {
      throw new ParticipantError(
        `Participant ${input.participantId} does not own work session ${input.workSessionId}.`,
        "forbidden",
        403,
      );
    }
    if (existing.assignmentId !== input.assignmentId) {
      throw new ParticipantError(
        `Assignment mismatch: expected ${existing.assignmentId}, got ${input.assignmentId}.`,
        "stale_execution_generation",
        409,
      );
    }
    if (existing.uncertainTermination || ["cancelling", "cancelled", "completed", "released"].includes(existing.status)) {
      throw new ParticipantError(
        `Assignment ${existing.assignmentId} is in state '${existing.status}' (uncertain=${Boolean(existing.uncertainTermination)}).`,
        "execution_uncertain",
        409,
      );
    }

    // Idempotent replay: if this exact continuation was already acknowledged on
    // the current generation, return the immutable current envelope cleanly.
    if (
      existing.continuationId === input.continuationId
      && existing.continuationAcknowledgedAt
      && existing.executionGeneration === input.executionGeneration
    ) {
      const existingCont = deps.continuationManager.get(input.continuationId);
      if (existingCont) {
        const claim = rowToParticipantTaskClaim(existing);
        const envelope = buildParticipantExecutionEnvelope(deps.db, claim, participant);
        return {
          continuation: existingCont,
          claim,
          envelope,
          continuityKind: envelope.continuityKind,
          previousExecutionGeneration: Math.max(1, claim.executionGeneration - 1),
          executionGeneration: claim.executionGeneration,
          dispatchAttemptId: claim.dispatchAttemptId,
        };
      }
    }

    if (existing.executionGeneration !== input.executionGeneration) {
      throw new ParticipantError(
        `Stale execution generation: active generation is ${existing.executionGeneration}, got ${input.executionGeneration}.`,
        "stale_execution_generation",
        409,
      );
    }

    const claimOwner = `participant:${input.participantId}`;
    const continuation = deps.continuationManager.get(input.continuationId);
    if (!continuation || continuation.sessionId !== input.workSessionId) {
      throw new ParticipantError(
        `Continuation ${input.continuationId} does not exist for work session ${input.workSessionId}.`,
        "not_found",
        404,
      );
    }
    if (continuation.status === "completed" || continuation.status === "superseded") {
      throw new ParticipantError(
        `Continuation ${input.continuationId} is already ${continuation.status}.`,
        "conflict",
        409,
      );
    }
    if (continuation.status === "pending") {
      const claimed = deps.continuationManager.claim(claimOwner, { id: continuation.id });
      if (!claimed) {
        throw new ParticipantError(`Continuation ${continuation.id} was claimed concurrently.`, "conflict", 409);
      }
    } else if (continuation.status === "claimed" && continuation.claimOwner !== claimOwner) {
      throw new ParticipantError(
        `Continuation ${continuation.id} is claimed by ${continuation.claimOwner}, not ${claimOwner}.`,
        "conflict",
        409,
      );
    }

    let rootDeadlineAt = wsRow.rootDeadlineAt ?? undefined;
    if (!rootDeadlineAt && wsRow.rootWorkSessionId && wsRow.rootWorkSessionId !== wsRow.id) {
      const rootRow = deps.db.sqlite.prepare(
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

    const previousGeneration = existing.executionGeneration;
    const nextGeneration = previousGeneration + 1;
    let nextDispatchAttemptId = existing.dispatchAttemptId ?? undefined;
    const correlatedRun = existing.runId
      ? deps.agentRegistry?.getRun(existing.runId)
      : deps.agentRegistry?.getRunByWorkSessionId(input.workSessionId);
    if (correlatedRun && deps.agentRegistry) {
      nextDispatchAttemptId = `pcont_${continuation.id}_g${nextGeneration}_${randomUUID().slice(0, 8)}`;
      deps.agentRegistry.beginDispatchAttempt({
        key: nextDispatchAttemptId,
        runId: correlatedRun.runId,
        agentId: participant.acpAgentId ?? participant.participantId,
        attemptNumber: nextGeneration,
      });
      deps.db.sqlite.prepare(
        "update acp_run_dispatch_attempts set status = 'accepted', updated_at = ? where dispatch_idempotency_key = ?",
      ).run(nowIso, nextDispatchAttemptId);
      deps.agentRegistry.updateRun(correlatedRun.runId, {
        status: "running",
        attemptNumber: nextGeneration,
      });
    }

    // Mark continuation delivered in the canonical ContinuationManager.
    const delivered = deps.continuationManager.markDelivered({
      id: continuation.id,
      expectedStatus: "claimed",
      claimOwner,
      targetRunId: correlatedRun?.runId ?? `participant-gen:${existing.assignmentId}:${nextGeneration}`,
    });
    if (!delivered && continuation.status !== "dispatched") {
      throw new ParticipantError(
        `Failed to mark continuation ${continuation.id} delivered for ${claimOwner}.`,
        "conflict",
        409,
      );
    }

    // Advance execution generation atomically — fencing the prior generation!
    deps.db.sqlite.prepare(`
      update participant_task_claims
         set status = 'executing',
             execution_generation = ?,
             dispatch_attempt_id = ?,
             continuation_id = ?,
             continuation_acknowledged_at = ?,
             continuation_consumed_at = null,
             lease_expires_at = ?,
             updated_at = ?
       where work_session_id = ?
         and assignment_id = ?
         and execution_generation = ?
         and participant_id = ?
    `).run(
      nextGeneration,
      nextDispatchAttemptId ?? null,
      continuation.id,
      nowIso,
      clamped.leaseExpiresAt,
      nowIso,
      input.workSessionId,
      existing.assignmentId,
      previousGeneration,
      input.participantId,
    );

    const updatedRow = deps.db.db
      .select()
      .from(participantTaskClaims)
      .where(eq(participantTaskClaims.workSessionId, input.workSessionId))
      .get()!;
    const updatedClaim = rowToParticipantTaskClaim(updatedRow);
    const updatedCont = deps.continuationManager.get(continuation.id) ?? continuation;
    const envelope = buildParticipantExecutionEnvelope(deps.db, updatedClaim, participant);

    deps.eventStore?.appendEvent({
      type: "participant.continuation.acknowledged",
      sessionId: input.workSessionId,
      payload: {
        participantId: input.participantId,
        workSessionId: input.workSessionId,
        assignmentId: updatedClaim.assignmentId,
        continuationId: continuation.id,
        continuityKind: envelope.continuityKind,
        previousExecutionGeneration: previousGeneration,
        executionGeneration: nextGeneration,
        dispatchAttemptId: nextDispatchAttemptId,
      },
    });

    return {
      continuation: updatedCont,
      claim: updatedClaim,
      envelope,
      continuityKind: envelope.continuityKind,
      previousExecutionGeneration: previousGeneration,
      executionGeneration: nextGeneration,
      dispatchAttemptId: nextDispatchAttemptId,
    };
  })();
}
