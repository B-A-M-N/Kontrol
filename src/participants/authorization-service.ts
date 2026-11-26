/**
 * Single Canonical Participant Authorization Service (F-015, F-016, F-017, F-018).
 *
 * Security invariants:
 * - ALWAYS reloads live participant enrollment status, credential generation,
 *   effective capabilities, and workspace scope from SQLite on every call —
 *   NEVER trusts connection-cached participant grants (F-017).
 * - Enforces `allowedToolsForParticipantCapabilities(live.effectiveCapabilities)`
 *   at the common MCP execution boundary whenever `toolName` is provided (F-015).
 * - Enforces operation-specific rules (F-016): `task:review` NEVER grants
 *   generic work-session mutation, cancellation, delegation, or execution.
 * - Enforces `principalAuthorizedWorkspaceIds ∩ participant.workspaceScope`
 *   (F-018): `all_authorized` NEVER bypasses underlying principal authorization.
 * - Operator governance and human permission approval (`manage_enrollment`,
 *   `approve_permissions`) ALWAYS fail closed for federated participants.
 */
import type { DatabaseHandle } from "../db/client.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import { allowedToolsForParticipantCapabilities } from "./capability-policy.js";
import { createParticipantStore, type ParticipantStore } from "./store.js";
import type {
  ParticipantAuthorizationDecision,
  ParticipantOperation,
} from "./types.js";
import {
  canParticipantAccessWorkspace,
  resolvePrincipalAuthorizedWorkspaces,
  type WorkspaceLookupLike,
} from "./workspace-authority.js";

export interface AuthorizeParticipantOperationInput {
  db: DatabaseHandle;
  participants?: ParticipantStore;
  workspaces?: WorkspaceLookupLike;
  connectionContext?: Pick<
    ConnectionContext,
    "authenticatedParticipant" | "participantAuthError" | "authenticatedRole" | "peerGrantedRoots"
  >;
  operation: ParticipantOperation;
  toolName?: string;
  workSessionId?: string;
  workspaceSessionId?: string;
  assignmentId?: string;
  executionGeneration?: number;
  principalAuthorizedWorkspaceIds?: ReadonlySet<string>;
}

const DRAINING_ALLOWED_OPERATIONS = new Set<ParticipantOperation>([
  "acknowledge_cancellation",
]);
const DRAINING_ALLOWED_TOOLS = new Set<string>([
  "acknowledge_participant_cancellation",
  "leave_participation",
  "inspect_participant",
  "get_participation_capabilities",
]);

function deny(
  code: Extract<ParticipantAuthorizationDecision, { allowed: false }>["code"],
  reason: string,
  httpStatus = code === "not_found" ? 404 : code === "conflict" || code === "stale_execution_generation" || code === "deadline_exceeded" ? 409 : 403,
): ParticipantAuthorizationDecision {
  return { allowed: false, code, reason, httpStatus };
}

function requireExactExecutionIdentity(
  claim: { assignmentId: string; executionGeneration: number },
  input: { assignmentId?: string; executionGeneration?: number },
): ParticipantAuthorizationDecision | undefined {
  if (!input.assignmentId || input.executionGeneration === undefined || !Number.isSafeInteger(input.executionGeneration) || input.executionGeneration < 1) {
    return deny("stale_execution_generation", "Exact participant execution identity (assignmentId and executionGeneration) is required.", 409);
  }
  if (claim.assignmentId !== input.assignmentId) {
    return deny("stale_execution_generation", `Assignment mismatch: expected ${claim.assignmentId}, got ${input.assignmentId}.`, 409);
  }
  if (claim.executionGeneration !== input.executionGeneration) {
    return deny("stale_execution_generation", `Stale execution generation: active generation is ${claim.executionGeneration}, got ${input.executionGeneration}.`, 409);
  }
  return undefined;
}

export function authorizeParticipantOperation(
  input: AuthorizeParticipantOperationInput,
): ParticipantAuthorizationDecision {
  const ctx = input.connectionContext;
  if (ctx?.participantAuthError) {
    const code = ctx.participantAuthError === "revoked"
      ? "revoked"
      : ctx.participantAuthError === "conflicting_auth_headers"
        ? "conflicting_auth_headers"
        : "invalid_credential";
    return deny(code, `Participant transport authentication failed (${ctx.participantAuthError}).`, 403);
  }

  const presented = ctx?.authenticatedParticipant;
  if (!presented) {
    return deny("invalid_credential", "No transport-authenticated federated participant context.", 403);
  }

  // F-019 / F-016: Governance & human permission approval are NEVER available to participants.
  if (input.operation === "approve_permissions" || input.operation === "manage_enrollment") {
    return deny(
      "forbidden",
      `Participant ${presented.participantId} is never authorized for operation '${input.operation}'.`,
      403,
    );
  }

  // F-017: Always reload live participant state from SQLite; never trust connection-cached grants.
  const store = input.participants ?? createParticipantStore(input.db);
  const live = store.get(presented.participantId);
  if (!live) {
    return deny("not_found", `Participant not found: ${presented.participantId}`, 404);
  }
  if (live.enrollmentStatus === "revoked") {
    return deny("revoked", `Participant ${live.participantId} has been revoked.`, 403);
  }
  if (live.credentialGeneration !== presented.credentialGeneration) {
    return deny(
      "invalid_credential",
      `Participant ${live.participantId} credential generation changed; re-authenticate transport.`,
      403,
    );
  }

  const allowDraining =
    live.enrollmentStatus === "draining"
    && (
      DRAINING_ALLOWED_OPERATIONS.has(input.operation)
      || (input.operation === "invoke_tool" && Boolean(input.toolName && DRAINING_ALLOWED_TOOLS.has(input.toolName)))
    );

  if (live.enrollmentStatus !== "approved" && !allowDraining) {
    return deny(
      "not_approved",
      `Participant ${live.participantId} is ${live.enrollmentStatus} and cannot perform '${input.operation}'.`,
      403,
    );
  }

  // F-015: Enforce canonical capability-to-tool surface whenever a tool name is checked.
  if (input.toolName) {
    const allowedTools = allowedToolsForParticipantCapabilities(live.effectiveCapabilities);
    const drainingBypass = allowDraining && DRAINING_ALLOWED_TOOLS.has(input.toolName);
    if (!drainingBypass && !allowedTools.has(input.toolName)) {
      return deny(
        "forbidden",
        `Forbidden: tool '${input.toolName}' is not permitted by participant ${live.participantId}'s live effective capabilities.`,
        403,
      );
    }
  }

  // Resolve target workspace & work session state if applicable.
  let workSessionRow: {
    id: string;
    workspaceSessionId: string;
    status: string;
    assignedParticipantId?: string | null;
    delegatingParticipantId?: string | null;
    principalId?: string | null;
  } | undefined;
  if (input.workSessionId) {
    workSessionRow = input.db.sqlite.prepare(`
      select id,
             workspace_session_id as workspaceSessionId,
             status,
             assigned_participant_id as assignedParticipantId,
             delegating_participant_id as delegatingParticipantId,
             principal_id as principalId
        from work_sessions
       where id = ?
       limit 1
    `).get(input.workSessionId) as typeof workSessionRow;
    if (!workSessionRow) {
      return deny("not_found", `Work session not found: ${input.workSessionId}`, 404);
    }
  }

  if (
    input.workspaceSessionId
    && workSessionRow
    && input.workspaceSessionId !== workSessionRow.workspaceSessionId
  ) {
    return deny(
      "workspace_denied",
      `Workspace and work-session identity mismatch: supplied workspace ${input.workspaceSessionId} does not match work session ${workSessionRow.id}'s workspace ${workSessionRow.workspaceSessionId}.`,
      403,
    );
  }

  const targetWorkspaceId = workSessionRow?.workspaceSessionId ?? input.workspaceSessionId;
  if (targetWorkspaceId) {
    // F-018: Evaluate intersection of participant.workspaceScope AND underlying principal workspace set.
    const resolved = input.principalAuthorizedWorkspaceIds !== undefined
      ? {
          target: { workspaceId: targetWorkspaceId },
          principalAuthorizedWorkspaceIds: input.principalAuthorizedWorkspaceIds,
        }
      : resolvePrincipalAuthorizedWorkspaces(input.workspaces, targetWorkspaceId, ctx);

    if (!canParticipantAccessWorkspace(live.workspaceScope, resolved.target, resolved.principalAuthorizedWorkspaceIds)) {
      return deny(
        "workspace_denied",
        `Participant ${live.participantId} is not authorized for workspace ${targetWorkspaceId} (scope=${live.workspaceScope.kind}).`,
        403,
      );
    }
  }

  const caps = new Set(live.effectiveCapabilities);
  const claim = input.workSessionId ? store.getClaimForWorkSession(input.workSessionId) : undefined;
  const isAssignedParticipant = Boolean(
    workSessionRow
    && (workSessionRow.assignedParticipantId === live.participantId || claim?.participantId === live.participantId),
  );
  const isDelegatingController = Boolean(
    workSessionRow
    && (
      workSessionRow.delegatingParticipantId === live.participantId
      || (workSessionRow.principalId && workSessionRow.principalId === live.principalId)
    ),
  );

  const allow = (grantedVia: string): ParticipantAuthorizationDecision => ({
    allowed: true,
    participant: live,
    provenance: {
      participantId: live.participantId,
      principalId: live.principalId,
      credentialGeneration: live.credentialGeneration,
      operation: input.operation,
      ...(input.toolName ? { toolName: input.toolName } : {}),
      grantedVia,
      workspaceScopeKind: live.workspaceScope.kind,
    },
  });

  switch (input.operation) {
    case "invoke_tool":
      return allow(input.toolName ? `tool:${input.toolName}` : "live_participant");

    case "inspect_submission": {
      if (caps.has("task:review")) return allow("capability:task:review");
      if (caps.has("workspace:inspect") && (isAssignedParticipant || isDelegatingController)) {
        return allow("capability:workspace:inspect+session_participant");
      }
      if (caps.has("task:execute") && isAssignedParticipant) {
        return allow("capability:task:execute+assigned");
      }
      if (caps.has("task:delegate") && isDelegatingController) {
        return allow("capability:task:delegate+controller");
      }
      return deny(
        "forbidden",
        `Participant ${live.participantId} is not authorized to inspect work session ${input.workSessionId ?? "(none)"}.`,
        403,
      );
    }

    case "provide_feedback": {
      if (!caps.has("task:review")) {
        return deny("forbidden", `Participant ${live.participantId} lacks effective task:review capability.`, 403);
      }
      if (isAssignedParticipant) {
        return deny(
          "role_conflict",
          `Participant ${live.participantId} is assigned as the implementing worker on ${input.workSessionId} and cannot review its own work.`,
          409,
        );
      }
      return allow("capability:task:review");
    }

    case "submit_implementation":
    case "resume_execution": {
      if (!caps.has("task:execute")) {
        return deny("forbidden", `Participant ${live.participantId} lacks effective task:execute capability.`, 403);
      }
      if (!input.workSessionId || !claim || claim.participantId !== live.participantId) {
        return deny(
          "forbidden",
          `Participant ${live.participantId} does not hold an active assignment for work session ${input.workSessionId ?? "(none)"}.`,
          403,
        );
      }
      if (claim.uncertainTermination || !["claimed", "executing", "submitted"].includes(claim.status)) {
        return deny(
          "conflict",
          `Assignment ${claim.assignmentId} is in state '${claim.status}' (uncertain=${claim.uncertainTermination}); cannot ${input.operation}.`,
          409,
        );
      }
      const execIdentityErr = requireExactExecutionIdentity(claim, input);
      if (execIdentityErr) return execIdentityErr;
      const nowMs = Date.now();
      if (claim.leaseExpiresAt && Date.parse(claim.leaseExpiresAt) <= nowMs) {
        return deny(
          "deadline_exceeded",
          `Execution lease for assignment ${claim.assignmentId} expired at ${claim.leaseExpiresAt}.`,
          409,
        );
      }
      if (claim.deadlineAt && Date.parse(claim.deadlineAt) <= nowMs) {
        return deny(
          "deadline_exceeded",
          `Assignment deadline for ${claim.assignmentId} expired at ${claim.deadlineAt}.`,
          409,
        );
      }
      return allow(`capability:task:execute+assignment:${claim.assignmentId}:gen:${claim.executionGeneration}`);
    }

    case "delegate_subtask": {
      if (!caps.has("task:delegate")) {
        return deny("forbidden", `Participant ${live.participantId} lacks effective task:delegate capability.`, 403);
      }
      if (input.workSessionId && !isAssignedParticipant && !isDelegatingController) {
        return deny(
          "parent_authority_denied",
          `Participant ${live.participantId} does not hold orchestration authority over parent work session ${input.workSessionId}.`,
          403,
        );
      }
      return allow("capability:task:delegate+parent_controller");
    }

    case "cancel_session": {
      // F-016: task:review NEVER grants cancel authority! Only explicit session controller with task:delegate.
      if (!caps.has("task:delegate") || !isDelegatingController) {
        return deny(
          "forbidden",
          `Participant ${live.participantId} is not authorized to cancel work session ${input.workSessionId ?? "(none)"} (requires task:delegate + explicit session ownership).`,
          403,
        );
      }
      return allow("capability:task:delegate+session_owner");
    }

    case "acknowledge_cancellation": {
      if (!input.workSessionId || !claim || claim.participantId !== live.participantId) {
        return deny("forbidden", `Participant ${live.participantId} does not own an assignment on work session ${input.workSessionId ?? "(none)"}.`, 403);
      }
      const cancelIdentityErr = requireExactExecutionIdentity(claim, input);
      if (cancelIdentityErr) return cancelIdentityErr;
      return allow(`assignment:${claim.assignmentId}:gen:${claim.executionGeneration}:cancel_ack`);
    }

    case "handoff_session": {
      if (!caps.has("task:handoff")) {
        return deny("forbidden", `Participant ${live.participantId} lacks effective task:handoff capability.`, 403);
      }
      if (!input.workSessionId || (!isAssignedParticipant && !isDelegatingController)) {
        return deny(
          "forbidden",
          `Participant ${live.participantId} does not own work session ${input.workSessionId ?? "(none)"} for handoff.`,
          403,
        );
      }
      return allow("capability:task:handoff+session_owner");
    }
  }
}
