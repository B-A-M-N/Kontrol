/**
 * Single Canonical Participant Tool Contract Registry (K-149-001, K-149-002).
 *
 * Consumed by tool discovery (`allowedToolsForParticipantCapabilities`),
 * MCP execution admission (`evaluateParticipantToolBoundary`), and
 * operation-specific authorization (`authorizeParticipantOperation`).
 */
import type { ParticipantCapability, ParticipantOperation } from "./types.js";

export type CapabilityExpression =
  | { readonly kind: "none" }
  | { readonly kind: "all"; readonly capabilities: readonly ParticipantCapability[] }
  | { readonly kind: "any"; readonly capabilities: readonly ParticipantCapability[] };

export type ResourcePolicy =
  | { readonly kind: "none" }
  | { readonly kind: "workspace_path"; readonly required: boolean }
  | { readonly kind: "workspace"; readonly required: boolean }
  | { readonly kind: "work_session"; readonly required: boolean }
  | { readonly kind: "process"; readonly required: boolean }
  | { readonly kind: "handoff"; readonly required: boolean }
  | { readonly kind: "activation"; readonly required: boolean };

export type ExecutionPolicy =
  | { readonly kind: "none" }
  | { readonly kind: "active_assignment_and_generation" }
  | { readonly kind: "active_assignment_or_verifier" };

export type MutationPolicy =
  | { readonly kind: "read_only" }
  | { readonly kind: "participant_lifecycle" }
  | { readonly kind: "workspace_mutation" }
  | { readonly kind: "execution_mutation" }
  | { readonly kind: "review_mutation" }
  | { readonly kind: "delegation_mutation" };

export interface ParticipantToolContract {
  readonly toolName: string;
  readonly operation: ParticipantOperation;
  readonly capabilityPolicy: CapabilityExpression;
  readonly resourcePolicy: ResourcePolicy;
  readonly executionPolicy: ExecutionPolicy;
  readonly mutationPolicy: MutationPolicy;
}

const NONE_CAP: CapabilityExpression = { kind: "none" };
const allCap = (...capabilities: ParticipantCapability[]): CapabilityExpression => ({ kind: "all", capabilities });
const anyCap = (...capabilities: ParticipantCapability[]): CapabilityExpression => ({ kind: "any", capabilities });
const c = (
  toolName: string,
  operation: ParticipantOperation,
  capabilityPolicy: CapabilityExpression,
  resourcePolicy: ResourcePolicy,
  executionPolicy: ExecutionPolicy,
  mutationPolicy: MutationPolicy,
): ParticipantToolContract => ({ toolName, operation, capabilityPolicy, resourcePolicy, executionPolicy, mutationPolicy });

const NO_RES: ResourcePolicy = { kind: "none" };
const WS_REQ: ResourcePolicy = { kind: "workspace", required: true };
const WS_OPT: ResourcePolicy = { kind: "workspace", required: false };
const SES_REQ: ResourcePolicy = { kind: "work_session", required: true };
const PROC_REQ: ResourcePolicy = { kind: "process", required: true };
const NO_EXEC: ExecutionPolicy = { kind: "none" };
const ACT_GEN: ExecutionPolicy = { kind: "active_assignment_and_generation" };
const ACT_OR_V: ExecutionPolicy = { kind: "active_assignment_or_verifier" };
const RO: MutationPolicy = { kind: "read_only" };
const EX: MutationPolicy = { kind: "execution_mutation" };
const WM: MutationPolicy = { kind: "workspace_mutation" };
const RV: MutationPolicy = { kind: "review_mutation" };
const DL: MutationPolicy = { kind: "delegation_mutation" };
const PL: MutationPolicy = { kind: "participant_lifecycle" };

export const ALL_PARTICIPANT_TOOL_CONTRACTS: readonly ParticipantToolContract[] = [
  c("get_participation_capabilities", "invoke_tool", NONE_CAP, NO_RES, NO_EXEC, RO),
  c("inspect_participant", "invoke_tool", NONE_CAP, NO_RES, NO_EXEC, RO),
  c("list_participants", "invoke_tool", NONE_CAP, NO_RES, NO_EXEC, RO),
  c("participant_heartbeat", "invoke_tool", NONE_CAP, NO_RES, NO_EXEC, PL),
  c("leave_participation", "invoke_tool", NONE_CAP, NO_RES, NO_EXEC, PL),
  c("acknowledge_participant_cancellation", "acknowledge_cancellation", NONE_CAP, SES_REQ, ACT_GEN, EX),
  c("open_workspace", "invoke_tool", allCap("workspace:inspect"), { kind: "workspace_path", required: true }, NO_EXEC, RO),
  c("read", "invoke_tool", allCap("workspace:inspect"), WS_REQ, NO_EXEC, RO),
  c("grep", "invoke_tool", allCap("workspace:inspect"), WS_REQ, NO_EXEC, RO),
  c("glob", "invoke_tool", allCap("workspace:inspect"), WS_REQ, NO_EXEC, RO),
  c("ls", "invoke_tool", allCap("workspace:inspect"), WS_REQ, NO_EXEC, RO),
  c("git_status", "invoke_tool", allCap("workspace:inspect"), WS_REQ, NO_EXEC, RO),
  c("git_log", "invoke_tool", allCap("workspace:inspect"), WS_REQ, NO_EXEC, RO),
  c("git_diff", "invoke_tool", allCap("workspace:inspect"), WS_REQ, NO_EXEC, RO),
  c("git_show", "invoke_tool", allCap("workspace:inspect"), WS_REQ, NO_EXEC, RO),
  c("show_changes", "invoke_tool", anyCap("workspace:inspect", "task:review"), WS_REQ, NO_EXEC, RO),
  // workspace:mutate + task:execute (K-149-001: assignment-and-generation bound!)
  c("write", "resume_execution", allCap("workspace:mutate", "task:execute"), SES_REQ, ACT_GEN, WM),
  c("edit", "resume_execution", allCap("workspace:mutate", "task:execute"), SES_REQ, ACT_GEN, WM),
  c("apply_patch", "resume_execution", allCap("workspace:mutate", "task:execute"), SES_REQ, ACT_GEN, WM),
  c("staged_file_write", "resume_execution", allCap("workspace:mutate", "task:execute"), SES_REQ, ACT_GEN, WM),
  // task:execute
  c("claim_assigned_task", "invoke_tool", allCap("task:execute"), WS_OPT, NO_EXEC, EX),
  c("renew_participant_task_lease", "resume_execution", allCap("task:execute"), SES_REQ, ACT_GEN, EX),
  c("claim_participant_continuation", "invoke_tool", allCap("task:execute"), SES_REQ, NO_EXEC, EX),
  c("acknowledge_participant_continuation", "resume_execution", allCap("task:execute"), SES_REQ, ACT_GEN, EX),
  c("submit_for_review", "submit_implementation", allCap("task:execute"), SES_REQ, ACT_GEN, EX),
  c("await_review_feedback", "inspect_submission", allCap("task:execute"), SES_REQ, NO_EXEC, RO),
  c("acknowledge_changes", "resume_execution", allCap("task:execute"), SES_REQ, ACT_GEN, EX),
  c("check_review_status", "inspect_submission", anyCap("task:execute", "task:review"), SES_REQ, NO_EXEC, RO),
  c("get_work_session", "inspect_submission", anyCap("task:execute", "task:delegate", "task:review"), SES_REQ, NO_EXEC, RO),
  c("get_work_session_result", "inspect_submission", anyCap("task:execute", "task:delegate", "task:review"), SES_REQ, NO_EXEC, RO),
  c("inspect_work_session", "inspect_submission", anyCap("task:execute", "task:delegate", "task:review"), SES_REQ, NO_EXEC, RO),
  // task:delegate, task:review, task:handoff
  c("delegate_subtask", "delegate_subtask", allCap("task:delegate"), SES_REQ, NO_EXEC, DL),
  c("cancel_work_session", "cancel_session", allCap("task:delegate"), SES_REQ, NO_EXEC, DL),
  c("activate_review_thread", "invoke_tool", allCap("task:review"), { kind: "activation", required: true }, NO_EXEC, RV),
  c("claim_review_handoff", "invoke_tool", allCap("task:review"), { kind: "handoff", required: true }, NO_EXEC, RV),
  c("provide_review_feedback", "provide_feedback", allCap("task:review"), SES_REQ, NO_EXEC, RV),
  c("get_review_submission", "inspect_submission", allCap("task:review"), SES_REQ, NO_EXEC, RO),
  c("list_pending_reviews", "invoke_tool", allCap("task:review"), WS_OPT, NO_EXEC, RO),
  c("handoff_work_session", "handoff_session", allCap("task:handoff"), SES_REQ, NO_EXEC, DL),
  // verification:execute & message:exchange
  c("bash", "invoke_tool", allCap("verification:execute"), WS_REQ, ACT_OR_V, EX),
  c("exec_command", "invoke_tool", allCap("verification:execute"), WS_REQ, ACT_OR_V, EX),
  c("write_stdin", "resume_execution", allCap("verification:execute"), PROC_REQ, ACT_GEN, EX),
  c("poll_process", "invoke_tool", allCap("verification:execute"), PROC_REQ, NO_EXEC, RO),
  c("post_agent_message", "invoke_tool", allCap("message:exchange"), SES_REQ, NO_EXEC, EX),
  c("await_agent_reply", "invoke_tool", allCap("message:exchange"), SES_REQ, NO_EXEC, RO),
  c("ack_agent_reply", "invoke_tool", allCap("message:exchange"), SES_REQ, NO_EXEC, EX),
  c("resolve_agent_message", "invoke_tool", allCap("message:exchange"), SES_REQ, NO_EXEC, RV),
];

export const PARTICIPANT_TOOL_CONTRACTS: ReadonlyMap<string, ParticipantToolContract> = new Map(
  ALL_PARTICIPANT_TOOL_CONTRACTS.map((contract) => [contract.toolName, contract]),
);

export function matchesCapabilityExpression(
  expr: CapabilityExpression,
  effectiveCapabilities: ReadonlySet<ParticipantCapability>,
): boolean {
  if (expr.kind === "none") return true;
  if (expr.kind === "all") return expr.capabilities.every((cap) => effectiveCapabilities.has(cap));
  return expr.capabilities.some((cap) => effectiveCapabilities.has(cap));
}
