// K-REV-048: single canonical operational-capability contract shared by both
// runtime qualification (src/qualification/operational-status.ts) and release
// gate validation (scripts/lib/operational-receipt-contract.mjs).
//
// Zero duplication: changing a deployment profile or capability requirement
// here immediately governs both the runtime evaluator and every release gate.

export const ALWAYS_REQUIRED_QUALIFICATION_KINDS = Object.freeze([
  "reviewed_task_real_agent",
  "worker_cancellation",
]);

/**
 * Legacy WebUI/browser-coupled qualification kinds.
 * Never required by canonical native MCP/ACP deployment profiles.
 * Retained only for optional legacy diagnostics and historical receipt reading.
 */
export const LEGACY_OPTIONAL_WEBUI_KINDS = Object.freeze([
  "webui_round_trip",
  "workspace_app_human_control",
]);

/** Canonical native MCP/ACP orchestration qualification kinds (zero WebUI/browser dependencies). */
export const NATIVE_ORCHESTRATION_REQUIRED_KINDS = Object.freeze([
  "reviewed_task_real_agent",
  "worker_cancellation",
  "worker_handoff",
  "agent_message_round_trip",
  "native_surface_round_trip",
  "persistent_review_loop",
  "multi_participant_federation",
]);

export function isLegacyWebUiQualificationKind(kind) {
  return LEGACY_OPTIONAL_WEBUI_KINDS.includes(kind);
}

/** Capability tokens that make an operational qualification kind REQUIRED. */
export const CAPABILITY_TO_QUALIFICATION_KIND = Object.freeze([
  [["persistent-review", "persistent_review_loop"], "persistent_review_loop"],
  [["participant-federation", "multi_participant_federation"], "multi_participant_federation"],
  [["agent-message-round-trip", "agent_message_round_trip"], "agent_message_round_trip"],
  [["worker-handoff", "worker_handoff"], "worker_handoff"],
  [["human-control", "workspace_app_human_control", "workspace-app"], "workspace_app_human_control"],
  [["webui-supervised-execution", "webui_round_trip"], "webui_round_trip"],
  [["native-surface", "native_surface_round_trip"], "native_surface_round_trip"],
  [["external-reviewer", "external_reviewer_round_trip"], "external_reviewer_round_trip"],
  [["mcp-events", "event-driven-review", "event_driven_review"], "external_reviewer_round_trip"],
  [["provider-interchangeability", "cross-provider-continuation", "cross_provider_continuation"], "external_reviewer_round_trip"],
]);

/** @deprecated Legacy opt-in WebUI profile kinds; never used by native MCP/ACP profiles. */
export const WEBUI_SUPERVISED_REQUIRED_KINDS = Object.freeze([
  "webui_round_trip",
  "workspace_app_human_control",
  "native_surface_round_trip",
  "persistent_review_loop",
  "agent_message_round_trip",
]);

export const UNATTENDED_EXTERNAL_PROFILES = Object.freeze([
  "unattended_orchestration",
  "external_reviewer",
  "isolated_qualification",
]);

/**
 * Validate that an explicitly declared operational profile contract does not
 * contradict the mandatory requirements of `native_orchestration` (e.g.,
 * declaring `requireAgentMessageReceipt: false` or
 * `requirePersistentReviewLoop: false` on a native profile).
 */
export function assertConsistentOperationalProfileContract({
  deploymentProfile,
  requireAgentMessageReceipt,
  requirePersistentReviewLoop,
} = {}) {
  if (deploymentProfile === "native_orchestration") {
    const contradictions = [];
    if (requireAgentMessageReceipt === false) {
      contradictions.push("requireAgentMessageReceipt=false");
    }
    if (requirePersistentReviewLoop === false) {
      contradictions.push("requirePersistentReviewLoop=false");
    }
    if (contradictions.length > 0) {
      throw new Error(
        `Contradictory native_orchestration profile contract: ${contradictions.join(", ")} cannot be disabled on native_orchestration`,
      );
    }
  }
}

/**
 * Derive required operational qualification kinds strictly from the declared
 * deployment profile and capability contract — never from runtime health or
 * caller-selected subsets.
 */
export function resolveContractRequiredQualificationKinds({
  deploymentProfile,
  defaultConversationMode,
  requiredCapabilities = [],
  requireAgentMessageReceipt = false,
  requirePersistentReviewLoop = false,
  requireExternalReviewerRoundTrip = false,
  agentDeclaresReplyResume = false,
  strictDeclaration = false,
} = {}) {
  if (strictDeclaration) {
    assertConsistentOperationalProfileContract({
      deploymentProfile,
      requireAgentMessageReceipt,
      requirePersistentReviewLoop,
    });
  }
  const required = new Set(ALWAYS_REQUIRED_QUALIFICATION_KINDS);
  const capList = Array.isArray(requiredCapabilities)
    ? requiredCapabilities.filter((c) => typeof c === "string")
    : [];
  const capSet = new Set(capList.map((c) => c.trim().toLowerCase()).filter(Boolean));

  const webuiSupervised = deploymentProfile === "webui_supervised";
  const nativeProfileDeclared = Boolean(deploymentProfile) && !webuiSupervised;
  const nativeOrchestration = deploymentProfile === "native_orchestration";
  const unattendedExternal = UNATTENDED_EXTERNAL_PROFILES.includes(deploymentProfile);

  for (const [tokens, kind] of CAPABILITY_TO_QUALIFICATION_KIND) {
    if (tokens.some((token) => capSet.has(token))) {
      // K-REV-072: Legacy WebUI capability tokens MUST NOT silently inject
      // mandatory WebUI qualifications into native deployment profiles.
      if (nativeProfileDeclared && isLegacyWebUiQualificationKind(kind)) continue;
      required.add(kind);
    }
  }
  if (requireExternalReviewerRoundTrip === true) {
    required.add("external_reviewer_round_trip");
  }
  if (
    defaultConversationMode === "persistent_project_thread"
    || defaultConversationMode === "persistent_session_thread"
    || requirePersistentReviewLoop === true
  ) {
    required.add("persistent_review_loop");
  }

  if (nativeOrchestration) {
    for (const kind of NATIVE_ORCHESTRATION_REQUIRED_KINDS) {
      required.add(kind);
    }
  }
  if (webuiSupervised) {
    for (const kind of WEBUI_SUPERVISED_REQUIRED_KINDS) {
      required.add(kind);
    }
  }
  if (unattendedExternal) {
    required.add("external_reviewer_round_trip");
  }
  if (
    requireAgentMessageReceipt === true
    || agentDeclaresReplyResume === true
    || capSet.has("native-reply-resume")
  ) {
    required.add("agent_message_round_trip");
  }
  return [...required].sort();
}
