/**
 * Canonical Participant Execution Binding (F-001, F-007, F-022).
 *
 * Bridges federated participant task claims with Kontrol's canonical
 * `work_sessions`, `acp_runs`, and `acp_run_dispatch_attempts` records and
 * assembles the immutable `ParticipantExecutionEnvelope`.
 */
import { createHash } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import type {
  ParticipantContinuityKind,
  ParticipantExecutionEnvelope,
  ParticipantRecord,
  ParticipantTaskClaim,
} from "./types.js";
import { allowedToolsForParticipantCapabilities } from "./capability-policy.js";

export function hashTaskText(task: string): string {
  return createHash("sha256").update(task, "utf8").digest("hex");
}

export function deriveAllowedOperations(participant: ParticipantRecord): string[] {
  return [...allowedToolsForParticipantCapabilities(participant.effectiveCapabilities)].sort();
}

/**
 * Explicitly distinguish native ACP session resume from MCP logical task
 * continuity (F-022). Never claim native session resume for `mcp_only`
 * participants or unverified ACP agents.
 */
export function resolveParticipantContinuityKind(
  participant: Pick<ParticipantRecord, "transportType" | "effectiveCapabilities">,
): ParticipantContinuityKind {
  if (
    participant.transportType === "local_acp"
    && participant.effectiveCapabilities.includes("session:resume")
  ) {
    return "native_acp_session_resume";
  }
  return "mcp_logical_task_continuity";
}

/**
 * Construct an immutable `ParticipantExecutionEnvelope` bound to the exact
 * work session, full persisted task text + digest, baseline snapshot, and
 * execution generation.
 */
export function buildParticipantExecutionEnvelope(
  database: DatabaseHandle,
  claim: ParticipantTaskClaim,
  participant: ParticipantRecord,
): ParticipantExecutionEnvelope {
  const ws = database.sqlite.prepare(`
    select id,
           workspace_session_id as workspaceSessionId,
           parent_work_session_id as parentWorkSessionId,
           root_work_session_id as rootWorkSessionId,
           title,
           task_text as taskText,
           task_sha256 as taskSha256,
           baseline_snapshot_kind as baselineSnapshotKind,
           baseline_snapshot_ref as baselineSnapshotRef
      from work_sessions
     where id = ?
     limit 1
  `).get(claim.workSessionId) as {
    id: string;
    workspaceSessionId: string;
    parentWorkSessionId?: string | null;
    rootWorkSessionId?: string | null;
    title?: string | null;
    taskText?: string | null;
    taskSha256?: string | null;
    baselineSnapshotKind?: string | null;
    baselineSnapshotRef?: string | null;
  } | undefined;

  if (!ws) {
    throw new Error(`Work session ${claim.workSessionId} missing while building execution envelope.`);
  }

  const task = ws.taskText ?? ws.title ?? "";
  const taskSha256 = ws.taskSha256 ?? hashTaskText(task);
  const allowedOperations = claim.allowedOperations.length > 0
    ? claim.allowedOperations
    : deriveAllowedOperations(participant);
  const deadlineAt = claim.deadlineAt ?? claim.leaseExpiresAt ?? new Date(Date.now() + 10 * 60_000).toISOString();

  return {
    assignmentId: claim.assignmentId,
    participantId: claim.participantId,
    workSessionId: claim.workSessionId,
    ...(ws.parentWorkSessionId ? { parentWorkSessionId: ws.parentWorkSessionId } : {}),
    ...(ws.rootWorkSessionId ? { rootWorkSessionId: ws.rootWorkSessionId } : {}),
    workspaceSessionId: ws.workspaceSessionId,
    ...(claim.runId ? { runId: claim.runId } : {}),
    ...(claim.dispatchAttemptId ? { dispatchAttemptId: claim.dispatchAttemptId } : {}),
    task,
    taskSha256,
    ...(ws.baselineSnapshotKind ? { baselineSnapshotKind: ws.baselineSnapshotKind } : {}),
    ...(ws.baselineSnapshotRef ? { baselineSnapshotRef: ws.baselineSnapshotRef } : {}),
    executionGeneration: claim.executionGeneration,
    continuityKind: resolveParticipantContinuityKind(participant),
    ...(claim.continuationId ? { continuationId: claim.continuationId } : {}),
    allowedOperations,
    deadlineAt,
    claimToken: claim.claimToken,
    leaseExpiresAt: claim.leaseExpiresAt ?? deadlineAt,
  };
}
