/**
 * Participant Capability Policy (F-002, F-006, F-015, K-149-001, K-149-002).
 *
 * Strictly separates:
 *   - Advertised (self-claimed by participant)
 *   - Verified   (positively proven by Kontrol against transport/adapter generation)
 *   - Granted    (explicitly permitted by operator)
 *   - Effective  (authorized for runtime enforcement on current generation)
 */
import {
  ACP_VERIFICATION_REQUIRED_CAPABILITIES,
  PARTICIPANT_CAPABILITY_SET,
  type AcpVerificationEvidence,
  type ParticipantCapability,
  type ParticipantEnrollmentStatus,
  type ParticipantTransportType,
} from "./types.js";
import {
  ALL_PARTICIPANT_TOOL_CONTRACTS,
  PARTICIPANT_TOOL_CONTRACTS,
  matchesCapabilityExpression,
  type CapabilityExpression,
  type ExecutionPolicy,
  type MutationPolicy,
  type ParticipantToolContract,
  type ResourcePolicy,
} from "./tool-contracts.js";

export {
  ALL_PARTICIPANT_TOOL_CONTRACTS,
  PARTICIPANT_TOOL_CONTRACTS,
  matchesCapabilityExpression,
  type CapabilityExpression,
  type ExecutionPolicy,
  type MutationPolicy,
  type ParticipantToolContract,
  type ResourcePolicy,
};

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
 * directly from the SINGLE `PARTICIPANT_TOOL_CONTRACTS` registry (K-149-002).
 * Operator governance and human permission-approval tools are NEVER included.
 */
export function allowedToolsForParticipantCapabilities(
  effectiveCapabilities: readonly ParticipantCapability[],
): ReadonlySet<string> {
  const capSet = new Set(effectiveCapabilities);
  const tools = new Set<string>();
  for (const contract of ALL_PARTICIPANT_TOOL_CONTRACTS) {
    if (matchesCapabilityExpression(contract.capabilityPolicy, capSet)) {
      tools.add(contract.toolName);
    }
  }
  return tools;
}
