/**
 * Participant Capability Policy — strictly separates:
 *   - Advertised (self-claimed by participant)
 *   - Verified   (positively proven by Kontrol against transport/adapter generation)
 *   - Granted    (explicitly permitted by operator)
 *   - Effective  (authorized for runtime enforcement on current generation)
 *
 * Also maps effective capabilities to the exact MCP tool families a federated
 * participant may invoke (F-002, F-006, F-015).
 */
import {
  ACP_VERIFICATION_REQUIRED_CAPABILITIES,
  PARTICIPANT_CAPABILITY_SET,
  type AcpVerificationEvidence,
  type ParticipantCapability,
  type ParticipantEnrollmentStatus,
  type ParticipantTransportType,
} from "./types.js";

/** Capabilities that require positive transport verification before taking effect. */
export const TRANSPORT_VERIFICATION_REQUIRED_CAPABILITIES: ReadonlySet<ParticipantCapability> = new Set([
  "task:execute",
  "session:resume",
  "verification:execute",
]);

export function normalizeParticipantCapabilities(raw: readonly string[] | undefined): ParticipantCapability[] {
  if (!raw || !Array.isArray(raw)) return [];
  const unique = new Set<ParticipantCapability>();
  for (const item of raw) {
    const trimmed = String(item ?? "").trim();
    if (PARTICIPANT_CAPABILITY_SET.has(trimmed)) {
      unique.add(trimmed as ParticipantCapability);
    }
  }
  return [...unique].sort();
}

/**
 * Compute effective capabilities for runtime enforcement.
 * Invalidates transport-dependent verified capabilities if `currentTransportGeneration`
 * no longer matches the generation bound in `verificationGeneration`.
 */
export function computeEffectiveParticipantCapabilities(input: {
  enrollmentStatus: ParticipantEnrollmentStatus;
  grantedCapabilities: readonly ParticipantCapability[];
  verifiedCapabilities: readonly ParticipantCapability[];
  transportType: ParticipantTransportType;
  acpVerifiedAt?: string;
  verificationGeneration?: string;
  currentTransportGeneration?: string;
  verificationEvidence?: AcpVerificationEvidence;
}): ParticipantCapability[] {
  if (input.enrollmentStatus !== "approved") return [];
  const generationStale = Boolean(
    input.currentTransportGeneration
    && input.verificationGeneration
    && input.currentTransportGeneration !== input.verificationGeneration,
  );
  const verifiedSet = new Set(generationStale ? [] : input.verifiedCapabilities);

  return input.grantedCapabilities.filter((cap) => {
    if (ACP_VERIFICATION_REQUIRED_CAPABILITIES.has(cap)) {
      return Boolean(input.acpVerifiedAt) && !generationStale && verifiedSet.has(cap);
    }
    if (TRANSPORT_VERIFICATION_REQUIRED_CAPABILITIES.has(cap) && input.transportType !== "mcp_only") {
      return Boolean(input.acpVerifiedAt) && !generationStale && verifiedSet.has(cap);
    }
    return true;
  });
}

/**
 * Derive exact allowed MCP tool names for an authenticated federated participant
 * from its LIVE effective capabilities (F-002, F-015). Operator governance tools
 * and human permission-approval tools are NEVER granted through participant
 * capabilities.
 */
export function allowedToolsForParticipantCapabilities(
  effectiveCapabilities: readonly ParticipantCapability[],
): ReadonlySet<string> {
  const capSet = new Set(effectiveCapabilities);
  const tools = new Set<string>([
    "get_participation_capabilities",
    "inspect_participant",
    "list_participants",
    "participant_heartbeat",
    "acknowledge_participant_cancellation",
    "leave_participation",
  ]);
  if (capSet.has("workspace:inspect")) {
    for (const t of [
      "open_workspace",
      "read",
      "grep",
      "glob",
      "ls",
      "git_status",
      "git_log",
      "git_diff",
      "git_show",
      "show_changes",
    ]) {
      tools.add(t);
    }
  }
  if (capSet.has("workspace:mutate") && capSet.has("task:execute")) {
    for (const t of ["write", "edit", "apply_patch", "staged_file_write"]) {
      tools.add(t);
    }
  }
  if (capSet.has("task:execute")) {
    for (const t of [
      "claim_assigned_task",
      "renew_participant_task_lease",
      "claim_participant_continuation",
      "acknowledge_participant_continuation",
      "submit_for_review",
      "await_review_feedback",
      "acknowledge_changes",
      "check_review_status",
      "get_work_session",
      "get_work_session_result",
      "inspect_work_session",
    ]) {
      tools.add(t);
    }
  }
  if (capSet.has("task:delegate")) {
    for (const t of [
      "delegate_subtask",
      "cancel_work_session",
      "get_work_session",
      "get_work_session_result",
      "inspect_work_session",
    ]) {
      tools.add(t);
    }
  }
  if (capSet.has("task:review")) {
    for (const t of [
      "activate_review_thread",
      "claim_review_handoff",
      "provide_review_feedback",
      "get_review_submission",
      "get_work_session",
      "get_work_session_result",
      "inspect_work_session",
      "check_review_status",
      "list_pending_reviews",
      "show_changes",
    ]) {
      tools.add(t);
    }
  }
  if (capSet.has("task:handoff")) {
    tools.add("handoff_work_session");
  }
  if (capSet.has("verification:execute")) {
    for (const t of ["bash", "exec_command", "write_stdin", "poll_process"]) {
      tools.add(t);
    }
  }
  if (capSet.has("message:exchange")) {
    for (const t of ["post_agent_message", "await_agent_reply", "ack_agent_reply", "resolve_agent_message"]) {
      tools.add(t);
    }
  }
  return tools;
}
