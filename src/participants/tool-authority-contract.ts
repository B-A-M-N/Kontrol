/**
 * Per-Tool Participant Authority Contract (K-148-002, K-148-003).
 *
 * Declares an explicit, fail-closed authority contract for every MCP tool a
 * federated participant can invoke at the common MCP execution boundary
 * (`src/mcp/workspace-server.ts`). Missing contract metadata for any tool
 * invoked by a federated participant denies execution fail-closed.
 *
 * NOTE: This boundary enforces live capability admission, workspace/work-session
 * identity conflict rejection, and execution-generation presence/binding before
 * the tool handler runs. Downstream resource handlers continue to enforce
 * operation-specific invariants (reviewer independence, continuation fencing,
 * atomic transactions).
 */
import type { DatabaseHandle } from "../db/client.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import { authorizeParticipantOperation } from "./authorization-service.js";
import type { ParticipantStore } from "./store.js";
import type {
  ParticipantAuthorizationDecision,
  ParticipantCapability,
  ParticipantOperation,
} from "./types.js";
import type { WorkspaceLookupLike } from "./workspace-authority.js";

export interface ParticipantResolvedToolScope {
  workspaceSessionId?: string;
  workSessionId?: string;
  assignmentId?: string;
  executionGeneration?: number;
}

export interface ParticipantToolAuthorityContract {
  readonly toolName: string;
  readonly isMutation: boolean;
  readonly operation: ParticipantOperation;
  readonly requiredCapabilities: readonly ParticipantCapability[];
  readonly requiresExecutionIdentity: boolean;
  readonly resolveScope: (args: Record<string, unknown>) => ParticipantResolvedToolScope;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

const noScope = (): ParticipantResolvedToolScope => ({});

const workspaceScope = (args: Record<string, unknown>): ParticipantResolvedToolScope => ({
  workspaceSessionId: asNonEmptyString(args.workspaceId) ?? asNonEmptyString(args.workspaceSessionId),
  workSessionId: asNonEmptyString(args.workSessionId) ?? asNonEmptyString(args.sessionId),
});

const workSessionScope = (args: Record<string, unknown>): ParticipantResolvedToolScope => ({
  workspaceSessionId: asNonEmptyString(args.workspaceId) ?? asNonEmptyString(args.workspaceSessionId),
  workSessionId: asNonEmptyString(args.workSessionId) ?? asNonEmptyString(args.sessionId),
  assignmentId: asNonEmptyString(args.assignmentId),
  executionGeneration: asPositiveInt(args.executionGeneration),
});

const parentSessionScope = (args: Record<string, unknown>): ParticipantResolvedToolScope => ({
  workspaceSessionId: asNonEmptyString(args.workspaceId) ?? asNonEmptyString(args.workspaceSessionId),
  workSessionId: asNonEmptyString(args.parentWorkSessionId) ?? asNonEmptyString(args.workSessionId) ?? asNonEmptyString(args.sessionId),
});

const CONTRACTS: readonly ParticipantToolAuthorityContract[] = [
  // Universal participant self-service / discovery tools
  { toolName: "get_participation_capabilities", isMutation: false, operation: "invoke_tool", requiredCapabilities: [], requiresExecutionIdentity: false, resolveScope: noScope },
  { toolName: "inspect_participant", isMutation: false, operation: "invoke_tool", requiredCapabilities: [], requiresExecutionIdentity: false, resolveScope: noScope },
  { toolName: "list_participants", isMutation: false, operation: "invoke_tool", requiredCapabilities: [], requiresExecutionIdentity: false, resolveScope: noScope },
  { toolName: "participant_heartbeat", isMutation: true, operation: "invoke_tool", requiredCapabilities: [], requiresExecutionIdentity: false, resolveScope: noScope },
  { toolName: "leave_participation", isMutation: true, operation: "invoke_tool", requiredCapabilities: [], requiresExecutionIdentity: false, resolveScope: noScope },
  { toolName: "acknowledge_participant_cancellation", isMutation: true, operation: "acknowledge_cancellation", requiredCapabilities: [], requiresExecutionIdentity: true, resolveScope: workSessionScope },

  // workspace:inspect
  { toolName: "open_workspace", isMutation: false, operation: "invoke_tool", requiredCapabilities: ["workspace:inspect"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "read", isMutation: false, operation: "invoke_tool", requiredCapabilities: ["workspace:inspect"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "grep", isMutation: false, operation: "invoke_tool", requiredCapabilities: ["workspace:inspect"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "glob", isMutation: false, operation: "invoke_tool", requiredCapabilities: ["workspace:inspect"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "ls", isMutation: false, operation: "invoke_tool", requiredCapabilities: ["workspace:inspect"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "git_status", isMutation: false, operation: "invoke_tool", requiredCapabilities: ["workspace:inspect"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "git_log", isMutation: false, operation: "invoke_tool", requiredCapabilities: ["workspace:inspect"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "git_diff", isMutation: false, operation: "invoke_tool", requiredCapabilities: ["workspace:inspect"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "git_show", isMutation: false, operation: "invoke_tool", requiredCapabilities: ["workspace:inspect"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "show_changes", isMutation: false, operation: "invoke_tool", requiredCapabilities: ["workspace:inspect"], requiresExecutionIdentity: false, resolveScope: workspaceScope },

  // workspace:mutate + task:execute
  { toolName: "write", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["workspace:mutate", "task:execute"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "edit", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["workspace:mutate", "task:execute"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "apply_patch", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["workspace:mutate", "task:execute"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "staged_file_write", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["workspace:mutate", "task:execute"], requiresExecutionIdentity: false, resolveScope: workspaceScope },

  // task:execute
  { toolName: "claim_assigned_task", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["task:execute"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "renew_participant_task_lease", isMutation: true, operation: "resume_execution", requiredCapabilities: ["task:execute"], requiresExecutionIdentity: true, resolveScope: workSessionScope },
  { toolName: "claim_participant_continuation", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["task:execute"], requiresExecutionIdentity: false, resolveScope: workSessionScope },
  { toolName: "acknowledge_participant_continuation", isMutation: true, operation: "resume_execution", requiredCapabilities: ["task:execute"], requiresExecutionIdentity: true, resolveScope: workSessionScope },
  { toolName: "submit_for_review", isMutation: true, operation: "submit_implementation", requiredCapabilities: ["task:execute"], requiresExecutionIdentity: true, resolveScope: workSessionScope },
  { toolName: "await_review_feedback", isMutation: false, operation: "inspect_submission", requiredCapabilities: ["task:execute"], requiresExecutionIdentity: false, resolveScope: workSessionScope },
  { toolName: "acknowledge_changes", isMutation: true, operation: "resume_execution", requiredCapabilities: ["task:execute"], requiresExecutionIdentity: true, resolveScope: workSessionScope },
  { toolName: "check_review_status", isMutation: false, operation: "inspect_submission", requiredCapabilities: ["task:execute"], requiresExecutionIdentity: false, resolveScope: workSessionScope },
  { toolName: "get_work_session", isMutation: false, operation: "inspect_submission", requiredCapabilities: ["task:execute"], requiresExecutionIdentity: false, resolveScope: workSessionScope },
  { toolName: "get_work_session_result", isMutation: false, operation: "inspect_submission", requiredCapabilities: ["task:execute"], requiresExecutionIdentity: false, resolveScope: workSessionScope },
  { toolName: "inspect_work_session", isMutation: false, operation: "inspect_submission", requiredCapabilities: ["task:execute"], requiresExecutionIdentity: false, resolveScope: workSessionScope },

  // task:delegate
  { toolName: "delegate_subtask", isMutation: true, operation: "delegate_subtask", requiredCapabilities: ["task:delegate"], requiresExecutionIdentity: false, resolveScope: parentSessionScope },
  { toolName: "cancel_work_session", isMutation: true, operation: "cancel_session", requiredCapabilities: ["task:delegate"], requiresExecutionIdentity: false, resolveScope: workSessionScope },

  // task:review
  { toolName: "activate_review_thread", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["task:review"], requiresExecutionIdentity: false, resolveScope: noScope },
  { toolName: "claim_review_handoff", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["task:review"], requiresExecutionIdentity: false, resolveScope: noScope },
  { toolName: "provide_review_feedback", isMutation: true, operation: "provide_feedback", requiredCapabilities: ["task:review"], requiresExecutionIdentity: false, resolveScope: workSessionScope },
  { toolName: "get_review_submission", isMutation: false, operation: "inspect_submission", requiredCapabilities: ["task:review"], requiresExecutionIdentity: false, resolveScope: workSessionScope },
  { toolName: "list_pending_reviews", isMutation: false, operation: "invoke_tool", requiredCapabilities: ["task:review"], requiresExecutionIdentity: false, resolveScope: workspaceScope },

  // task:handoff
  { toolName: "handoff_work_session", isMutation: true, operation: "handoff_session", requiredCapabilities: ["task:handoff"], requiresExecutionIdentity: false, resolveScope: workSessionScope },

  // verification:execute
  { toolName: "bash", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["verification:execute"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "exec_command", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["verification:execute"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "write_stdin", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["verification:execute"], requiresExecutionIdentity: false, resolveScope: workspaceScope },
  { toolName: "poll_process", isMutation: false, operation: "invoke_tool", requiredCapabilities: ["verification:execute"], requiresExecutionIdentity: false, resolveScope: workspaceScope },

  // message:exchange
  { toolName: "post_agent_message", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["message:exchange"], requiresExecutionIdentity: false, resolveScope: workSessionScope },
  { toolName: "await_agent_reply", isMutation: false, operation: "invoke_tool", requiredCapabilities: ["message:exchange"], requiresExecutionIdentity: false, resolveScope: workSessionScope },
  { toolName: "ack_agent_reply", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["message:exchange"], requiresExecutionIdentity: false, resolveScope: workSessionScope },
  { toolName: "resolve_agent_message", isMutation: true, operation: "invoke_tool", requiredCapabilities: ["message:exchange"], requiresExecutionIdentity: false, resolveScope: workSessionScope },
];

export const PARTICIPANT_TOOL_AUTHORITY_CONTRACTS: ReadonlyMap<string, ParticipantToolAuthorityContract> = new Map(
  CONTRACTS.map((contract) => [contract.toolName, contract]),
);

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
  const contract = PARTICIPANT_TOOL_AUTHORITY_CONTRACTS.get(input.toolName);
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
  const scope = contract.resolveScope(argObj);
  if (contract.requiresExecutionIdentity && (!scope.assignmentId || scope.executionGeneration === undefined)) {
    return {
      allowed: false,
      code: "stale_execution_generation",
      reason: `Exact participant execution identity (assignmentId and executionGeneration) is required for '${input.toolName}'.`,
      httpStatus: 409,
    };
  }
  return authorizeParticipantOperation({
    db: input.db,
    participants: input.participants,
    workspaces: input.workspaces,
    connectionContext: input.connectionContext,
    operation: contract.operation,
    toolName: input.toolName,
    workspaceSessionId: scope.workspaceSessionId,
    workSessionId: scope.workSessionId,
    assignmentId: scope.assignmentId,
    executionGeneration: scope.executionGeneration,
  });
}
