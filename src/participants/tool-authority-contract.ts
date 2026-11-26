/**
 * Canonical Participant Tool Boundary Evaluator (K-149-001, K-149-002).
 *
 * Consumes the SINGLE discriminated `PARTICIPANT_TOOL_CONTRACTS` registry from
 * `capability-policy.ts` and enforces:
 * - Fail-closed denial on any unmapped tool.
 * - Mandatory resource resolution (workspace_path, workspace, work_session,
 *   process, handoff, activation): a missing required resource is an
 *   authorization failure, NEVER an unscoped operation.
 * - Mandatory `(assignmentId, executionGeneration)` fencing for ALL execution
 *   and workspace mutations (`write`, `edit`, `apply_patch`, `staged_file_write`,
 *   `write_stdin`, `submit_for_review`, `renew_participant_task_lease`,
 *   `acknowledge_participant_continuation`, `acknowledge_participant_cancellation`,
 *   `acknowledge_changes`).
 */
import { resolve } from "node:path";
import type { DatabaseHandle } from "../db/client.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import { authorizeParticipantOperation } from "./authorization-service.js";
import {
  PARTICIPANT_TOOL_CONTRACTS,
  type ParticipantToolContract,
} from "./capability-policy.js";
import type { ParticipantStore } from "./store.js";
import type { ParticipantAuthorizationDecision } from "./types.js";
import type { WorkspaceLookupLike } from "./workspace-authority.js";

export { PARTICIPANT_TOOL_CONTRACTS as PARTICIPANT_TOOL_AUTHORITY_CONTRACTS, type ParticipantToolContract };

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

function resolveWorkspaceIdForPath(
  db: DatabaseHandle,
  rawPath: string,
): string | undefined {
  const canonical = resolve(rawPath);
  try {
    const row = db.sqlite.prepare(
      "select id from workspace_sessions where root = ? order by last_used_at desc limit 1",
    ).get(canonical) as { id?: string } | undefined;
    return row?.id;
  } catch {
    return undefined;
  }
}

export function evaluateParticipantToolBoundary(input: {
  db: DatabaseHandle;
  participants?: ParticipantStore;
  workspaces?: WorkspaceLookupLike;
  connectionContext?: Pick<
    ConnectionContext,
    "authenticatedParticipant" | "participantAuthError" | "authenticatedRole" | "peerGrantedRoots"
  >;
  toolName: string;
  args: unknown;
}): ParticipantAuthorizationDecision {
  const contract = PARTICIPANT_TOOL_CONTRACTS.get(input.toolName);
  if (!contract) {
    return {
      allowed: false,
      code: "forbidden",
      reason: `Forbidden: no participant authority contract is declared for tool '${input.toolName}'.`,
      httpStatus: 403,
    };
  }
  const argObj = (input.args && typeof input.args === "object" && !Array.isArray(input.args))
    ? (input.args as Record<string, unknown>)
    : {};

  let workspaceSessionId = asNonEmptyString(argObj.workspaceId) ?? asNonEmptyString(argObj.workspaceSessionId);
  let workSessionId = asNonEmptyString(argObj.parentWorkSessionId)
    ?? asNonEmptyString(argObj.workSessionId)
    ?? asNonEmptyString(argObj.sessionId);
  const assignmentId = asNonEmptyString(argObj.assignmentId);
  const executionGeneration = asPositiveInt(argObj.executionGeneration);

  // K-149-002: Enforce required resource resolution — a missing required
  // resource is ALWAYS an authorization failure, never an unscoped call.
  const rp = contract.resourcePolicy;
  if (rp.kind === "workspace_path") {
    const targetPath = asNonEmptyString(argObj.path);
    if (rp.required && !targetPath) {
      return {
        allowed: false,
        code: "workspace_denied",
        reason: `Forbidden: '${input.toolName}' requires an explicit workspace path.`,
        httpStatus: 403,
      };
    }
    if (targetPath && !workspaceSessionId) {
      workspaceSessionId = resolveWorkspaceIdForPath(input.db, targetPath);
      if (!workspaceSessionId) {
        return {
          allowed: false,
          code: "workspace_denied",
          reason: `Forbidden: path '${targetPath}' does not map to a workspace authorized for this participant.`,
          httpStatus: 403,
        };
      }
    }
  } else if (rp.kind === "workspace" && rp.required && !workspaceSessionId) {
    return {
      allowed: false,
      code: "workspace_denied",
      reason: `Forbidden: '${input.toolName}' requires an explicit workspaceId.`,
      httpStatus: 403,
    };
  } else if (rp.kind === "work_session" && rp.required && !workSessionId) {
    return {
      allowed: false,
      code: "forbidden",
      reason: `Forbidden: '${input.toolName}' requires an explicit workSessionId / sessionId.`,
      httpStatus: 403,
    };
  } else if (rp.kind === "process") {
    const processId = asNonEmptyString(argObj.processSessionId) ?? asNonEmptyString(argObj.sessionId);
    if (rp.required && !processId) {
      return {
        allowed: false,
        code: "forbidden",
        reason: `Forbidden: '${input.toolName}' requires an explicit process session identifier.`,
        httpStatus: 403,
      };
    }
  } else if (rp.kind === "handoff") {
    const handoffId = asNonEmptyString(argObj.handoffId);
    if (rp.required && !handoffId) {
      return {
        allowed: false,
        code: "forbidden",
        reason: `Forbidden: '${input.toolName}' requires an explicit handoffId.`,
        httpStatus: 403,
      };
    }
    if (handoffId && !workSessionId) {
      try {
        const row = input.db.sqlite
          .prepare("select work_session_id as workSessionId from review_handoffs where id = ? limit 1")
          .get(handoffId) as { workSessionId?: string } | undefined;
        if (row?.workSessionId) workSessionId = row.workSessionId;
      } catch {
        // table may not exist in minimal fixtures
      }
    }
  } else if (rp.kind === "activation") {
    const secret = asNonEmptyString(argObj.activationSecret);
    if (rp.required && !secret) {
      return {
        allowed: false,
        code: "forbidden",
        reason: `Forbidden: '${input.toolName}' requires an explicit activationSecret.`,
        httpStatus: 403,
      };
    }
  }

  // K-149-001: Enforce exact execution identity on all assignment-bound mutations.
  if (
    contract.executionPolicy.kind === "active_assignment_and_generation"
    && (!assignmentId || executionGeneration === undefined)
  ) {
    return {
      allowed: false,
      code: "stale_execution_generation",
      reason: `Exact participant execution identity (assignmentId and executionGeneration) is required for '${input.toolName}'.`,
      httpStatus: 409,
    };
  }

  const effectiveOperation = contract.executionPolicy.kind === "active_assignment_or_verifier"
    && assignmentId && executionGeneration !== undefined && workSessionId
    ? "resume_execution"
    : contract.operation;

  return authorizeParticipantOperation({
    db: input.db,
    participants: input.participants,
    workspaces: input.workspaces,
    connectionContext: input.connectionContext,
    operation: effectiveOperation,
    toolName: input.toolName,
    workspaceSessionId,
    workSessionId,
    assignmentId,
    executionGeneration,
  });
}
