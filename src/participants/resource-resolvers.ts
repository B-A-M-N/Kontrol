/**
 * Authoritative resource resolvers for the participant tool boundary (K-150-003).
 *
 * Each resolver returns either a verified canonical resource identity or an
 * explicit denial. A failed lookup is NEVER swallowed into an unscoped
 * operation, and a caller-supplied identifier that conflicts with the durable
 * record is always a denial.
 */
import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { isPathInsideRoot } from "../roots.js";
import type { DatabaseHandle } from "../db/client.js";
import type { ParticipantError } from "./types.js";

export type ResourceDenialCode = ParticipantError["code"];

export type ResourceResolution<T> =
  | { resolved: true; resource: T }
  | { resolved: false; code: ResourceDenialCode; reason: string; httpStatus: number };

export interface ResolvedScope {
  workspaceSessionId?: string;
  workSessionId?: string;
}

/** Durable-or-live ownership of a process session, supplied by the process manager. */
export type ProcessOwnershipLookup = (processSessionId: string) =>
  | { workspaceId: string; workSessionId?: string; ownerId?: string; principalId?: string; assignmentId?: string; executionGeneration?: number }
  | undefined;

const deny = (code: ResourceDenialCode, reason: string, httpStatus = 403): ResourceResolution<never> =>
  ({ resolved: false, code, reason: `Forbidden: ${reason}`, httpStatus });

const ACTIVE_CLAIM_STATUSES = ["assigned", "claimed", "executing", "submitted", "cancelling", "uncertain"] as const;

export function resolveWorkspacePathResource(
  db: DatabaseHandle,
  rawPath: string,
  suppliedWorkspaceId: string | undefined,
): ResourceResolution<ResolvedScope> {
  let candidates: Array<{ id: string; root: string }>;
  try {
    if (suppliedWorkspaceId) {
      // A supplied workspace identity is authoritative: resolve THAT workspace and
      // verify the path is contained by it. Presence of an ID never skips resolution.
      const row = db.sqlite
        .prepare("select id, root from workspace_sessions where id = ? limit 1")
        .get(suppliedWorkspaceId) as { id?: string; root?: string } | undefined;
      if (!row?.id || !row.root) {
        return deny("workspace_denied", "Supplied workspace identity is not an open workspace.");
      }
      candidates = [{ id: row.id, root: row.root }];
    } else {
      candidates = db.sqlite
        .prepare("select id, root from workspace_sessions order by length(root) desc, last_used_at desc")
        .all() as Array<{ id: string; root: string }>;
    }
  } catch {
    return deny("workspace_denied", "Workspace path could not be resolved to an authorized workspace.");
  }
  for (const candidate of candidates) {
    const resolvedPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(candidate.root, rawPath);
    if (!isPathInsideRoot(resolvedPath, candidate.root)) continue;
    return { resolved: true, resource: { workspaceSessionId: candidate.id } };
  }
  return deny("workspace_denied", `Path '${rawPath}' does not map to a workspace authorized for this participant.`);
}

export function resolveProcessResource(input: {
  processSessionId: string;
  suppliedWorkspaceId?: string;
  suppliedWorkSessionId?: string;
  expectedAssignmentId?: string;
  expectedExecutionGeneration?: number;
  lookup?: ProcessOwnershipLookup;
}): ResourceResolution<ResolvedScope> {
  if (!input.lookup) return deny("forbidden", "Process ownership cannot be resolved; refusing an unscoped process operation.");
  const owner = input.lookup(input.processSessionId);
  if (!owner) return deny("forbidden", "Process session is unknown or not owned by a resolvable work session.");
  if (!owner.workSessionId) return deny("forbidden", "Process session is not bound to a work session; participants may not control unscoped processes.");
  if (input.suppliedWorkspaceId && input.suppliedWorkspaceId !== owner.workspaceId) {
    return deny("workspace_denied", "Supplied workspace identity conflicts with the process owner's workspace.");
  }
  if (input.suppliedWorkSessionId && input.suppliedWorkSessionId !== owner.workSessionId) {
    return deny("forbidden", "Supplied work session conflicts with the process owner's work session.");
  }
  // K-151-006: a current-generation worker does not inherit control over a
  // process launched by a prior assignment/generation.
  if (input.expectedAssignmentId || input.expectedExecutionGeneration !== undefined) {
    if (!owner.assignmentId || owner.executionGeneration === undefined) {
      return deny("forbidden", "Process execution ownership cannot be proven; refusing generation-crossing control.");
    }
    if (input.expectedAssignmentId && input.expectedAssignmentId !== owner.assignmentId) {
      return deny("forbidden", "Process was launched under a different assignment.");
    }
    if (input.expectedExecutionGeneration !== undefined && input.expectedExecutionGeneration !== owner.executionGeneration) {
      return deny("stale_execution_generation", "Process execution generation differs from the caller's generation.");
    }
  }
  return { resolved: true, resource: { workspaceSessionId: owner.workspaceId, workSessionId: owner.workSessionId } };
}

export function resolveHandoffResource(
  db: DatabaseHandle,
  handoffId: string,
  suppliedWorkSessionId: string | undefined,
): ResourceResolution<ResolvedScope> {
  let workSessionId: string | undefined;
  try {
    const row = db.sqlite
      .prepare("select work_session_id as workSessionId from review_handoffs where id = ? limit 1")
      .get(handoffId) as { workSessionId?: string } | undefined;
    workSessionId = row?.workSessionId;
  } catch {
    return deny("forbidden", "Handoff could not be resolved; refusing an unscoped handoff operation.");
  }
  if (!workSessionId) return deny("forbidden", "Handoff is not available to this participant.");
  if (suppliedWorkSessionId && suppliedWorkSessionId !== workSessionId) {
    return deny("forbidden", "Supplied work session conflicts with the handoff's work session.");
  }
  return { resolved: true, resource: { workSessionId } };
}

export function resolveActivationResource(
  db: DatabaseHandle,
  activationSecret: string,
  acceptablePrincipals: readonly string[],
): ResourceResolution<ResolvedScope> {
  if (acceptablePrincipals.length === 0) return deny("forbidden", "Activation requires an authenticated participant principal.");
  const hash = createHash("sha256").update(activationSecret).digest("hex");
  const now = new Date().toISOString();
  try {
    const row = db.sqlite
      .prepare(
        `select a.principal_id as principalId, r.work_session_id as workSessionId
           from review_thread_activations a join review_routes r on r.id = a.route_id
          where a.activation_secret_sha256 = ? and a.consumed_at is null and a.revoked_at is null and a.expires_at > ?
          limit 1`,
      )
      .get(hash, now) as { principalId?: string; workSessionId?: string } | undefined;
    if (!row?.workSessionId) return deny("forbidden", "Activation grant is invalid, expired, consumed or revoked.");
    if (!row.principalId || !acceptablePrincipals.includes(row.principalId)) {
      return deny("forbidden", "Activation grant was issued to a different principal.");
    }
    return { resolved: true, resource: { workSessionId: row.workSessionId } };
  } catch {
    return deny("forbidden", "Activation grant could not be resolved.");
  }
}

/** True when the participant currently holds an active implementing claim (so it cannot masquerade as an independent verifier). */
export function participantHoldsActiveClaim(db: DatabaseHandle, participantId: string): boolean {
  try {
    const placeholders = ACTIVE_CLAIM_STATUSES.map(() => "?").join(",");
    const row = db.sqlite
      .prepare(`select 1 as held from participant_task_claims where participant_id = ? and status in (${placeholders}) limit 1`)
      .get(participantId, ...ACTIVE_CLAIM_STATUSES);
    return Boolean(row);
  } catch {
    // Unknown claim state: treat as an implementing worker (fail closed).
    return true;
  }
}
