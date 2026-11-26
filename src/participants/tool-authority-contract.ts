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
import {
  participantHoldsActiveClaim,
  resolveActivationResource,
  resolveHandoffResource,
  resolveProcessResource,
  resolveWorkspacePathResource,
  type ProcessOwnershipLookup,
  type ResourceResolution,
  type ResolvedScope,
} from "./resource-resolvers.js";

export { PARTICIPANT_TOOL_CONTRACTS as PARTICIPANT_TOOL_AUTHORITY_CONTRACTS, type ParticipantToolContract };

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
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
  processOwnership?: ProcessOwnershipLookup;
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
  const rp = contract.resourcePolicy;
  // For process tools `sessionId` names the PROCESS, never the work session.
  let workSessionId = asNonEmptyString(argObj.parentWorkSessionId)
    ?? asNonEmptyString(argObj.workSessionId)
    ?? (rp.kind === "process" ? undefined : asNonEmptyString(argObj.sessionId));
  const assignmentId = asNonEmptyString(argObj.assignmentId);
  const executionGeneration = asPositiveInt(argObj.executionGeneration);

  const missing = (code: "workspace_denied" | "forbidden", what: string): ParticipantAuthorizationDecision => ({
    allowed: false, code, reason: `Forbidden: '${input.toolName}' requires ${what}.`, httpStatus: 403,
  });
  const denyResolution = (r: Extract<ResourceResolution<ResolvedScope>, { resolved: false }>): ParticipantAuthorizationDecision => ({
    allowed: false, code: r.code, reason: r.reason, httpStatus: r.httpStatus,
  });
  const adopt = (scope: ResolvedScope): void => {
    if (scope.workspaceSessionId) workspaceSessionId = scope.workspaceSessionId;
    if (scope.workSessionId) workSessionId = scope.workSessionId;
  };

  // K-150-003: every resource is RESOLVED to a canonical identity or denied - presence alone is never enough.
  if (rp.kind === "workspace_path") {
    const targetPath = asNonEmptyString(argObj.path);
    if (!targetPath) return rp.required ? missing("workspace_denied", "an explicit workspace path") : { allowed: false, code: "workspace_denied", reason: "Forbidden: path required.", httpStatus: 403 };
    const r = resolveWorkspacePathResource(input.db, targetPath, workspaceSessionId);
    if (!r.resolved) return denyResolution(r);
    adopt(r.resource);
  } else if (rp.kind === "workspace" && rp.required && !workspaceSessionId) {
    return missing("workspace_denied", "an explicit workspaceId");
  } else if (rp.kind === "work_session" && rp.required && !workSessionId) {
    if (contract.executionPolicy.kind === "active_assignment_and_generation") {
      return {
        allowed: false,
        code: "stale_execution_generation",
        reason: `Forbidden: '${input.toolName}' requires exact participant execution identity (workSessionId, assignmentId, executionGeneration).`,
        httpStatus: 409,
      };
    }
    return missing("forbidden", "an explicit workSessionId / sessionId");
  } else if (rp.kind === "process") {
    const processId = asNonEmptyString(argObj.processSessionId) ?? asNonEmptyString(argObj.sessionId);
    if (!processId) return missing("forbidden", "an explicit process session identifier");
    const r = resolveProcessResource({
      processSessionId: processId,
      suppliedWorkspaceId: workspaceSessionId,
      suppliedWorkSessionId: workSessionId,
      expectedAssignmentId: assignmentId,
      expectedExecutionGeneration: executionGeneration,
      lookup: input.processOwnership,
    });
    if (!r.resolved) return denyResolution(r);
    adopt(r.resource);
  } else if (rp.kind === "handoff") {
    const handoffId = asNonEmptyString(argObj.handoffId);
    if (!handoffId) return missing("forbidden", "an explicit handoffId");
    const r = resolveHandoffResource(input.db, handoffId, workSessionId);
    if (!r.resolved) return denyResolution(r);
    adopt(r.resource);
  } else if (rp.kind === "activation") {
    const secret = asNonEmptyString(argObj.activationSecret);
    if (!secret) return missing("forbidden", "an explicit activationSecret");
    const ap = input.connectionContext?.authenticatedParticipant;
    const r = resolveActivationResource(input.db, secret, ap ? [ap.principalId, `participant:${ap.participantId}`] : []);
    if (!r.resolved) return denyResolution(r);
    adopt(r.resource);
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

  // K-150-003: an implementing worker that merely omitted its envelope is NOT an independent verifier.
  const envelopePresent = Boolean(assignmentId && executionGeneration !== undefined && workSessionId);
  if (contract.executionPolicy.kind === "active_assignment_or_verifier" && !envelopePresent) {
    const participantId = input.connectionContext?.authenticatedParticipant?.participantId;
    if (!participantId || participantHoldsActiveClaim(input.db, participantId)) {
      return {
        allowed: false,
        code: "stale_execution_generation",
        reason: `Exact participant execution identity is required for '${input.toolName}' while the participant holds an active assignment.`,
        httpStatus: 409,
      };
    }
  }
  const effectiveOperation = contract.executionPolicy.kind === "active_assignment_or_verifier" && envelopePresent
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
