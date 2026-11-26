/**
 * Positive Transport & ACP Capability Verification (F-006).
 *
 * Security invariants:
 * - Registration identity, connectivity, capability verification, and operator
 *   grant are strictly distinct.
 * - Never blindly copies `advertisedCapabilities` into `verifiedCapabilities`.
 * - Binds every verification receipt to `(transportIdentity, verificationGeneration, verifiedAt)`.
 * - `local_acp` probes ONLY registered loopback ACP agents (never arbitrary URLs).
 * - `session:resume` is verified ONLY when the probed ACP adapter positively
 *   declares session-resume/loadSession support.
 */
import { isLoopbackAgentUrl, probeAgent, type AgentProbeResult } from "../acp-gateway.js";
import type { AgentRegistryManager } from "../acp-registry.js";
import type { ParticipantStore } from "./store.js";
import type {
  AcpVerificationEvidence,
  ParticipantCapability,
  ParticipantRecord,
} from "./types.js";

export interface ParticipantVerifierDeps {
  participants: ParticipantStore;
  agentRegistry: AgentRegistryManager;
  adapterSecret?: string;
  /** Configured remote peer IDs with their current credential/generation IDs. */
  configuredPeerIds?: ReadonlySet<string>;
  configuredPeerGenerations?: ReadonlyMap<string, string>;
  /** Optional probe override for deterministic unit tests. */
  probeLocalAgent?: (url: string, sharedSecret?: string) => Promise<AgentProbeResult>;
}

const MCP_CONTROL_CAPABILITIES: ReadonlySet<ParticipantCapability> = new Set([
  "task:execute",
  "task:delegate",
  "task:review",
  "task:supervise",
  "task:handoff",
  "message:exchange",
  "workspace:inspect",
  "workspace:mutate",
]);

export async function verifyParticipantCapabilities(
  deps: ParticipantVerifierDeps,
  participantId: string,
): Promise<{ ok: true; participant: ParticipantRecord; evidence: AcpVerificationEvidence } | { ok: false; reason: string }> {
  const participant = deps.participants.get(participantId);
  if (!participant) {
    return { ok: false, reason: `Participant not found: ${participantId}` };
  }
  if (participant.enrollmentStatus === "revoked" || participant.enrollmentStatus === "rejected") {
    return { ok: false, reason: `Participant ${participantId} is ${participant.enrollmentStatus}.` };
  }

  const now = new Date().toISOString();

  if (participant.transportType === "local_acp") {
    if (!participant.acpAgentId) {
      return { ok: false, reason: "local_acp participant has no bound acpAgentId." };
    }
    const registered = deps.agentRegistry.get(participant.acpAgentId);
    if (!registered) {
      return { ok: false, reason: `Bound local ACP agent ${participant.acpAgentId} is not registered.` };
    }
    if (!isLoopbackAgentUrl(registered.url)) {
      return { ok: false, reason: `Refusing to probe non-loopback ACP URL for local_acp participant ${participantId}.` };
    }
    const probeFn = deps.probeLocalAgent ?? probeAgent;
    const probe = await probeFn(registered.url, deps.adapterSecret);
    if (!probe.healthy) {
      return {
        ok: false,
        reason: `Local ACP probe failed (${probe.failureCategory ?? "unhealthy"}): ${probe.error ?? probe.note ?? `HTTP ${probe.status}`}`,
      };
    }

    const adapterMeta = deps.agentRegistry.getAgentAdapterMetadata?.(registered.id);
    const verificationGeneration = adapterMeta?.adapterGeneration
      ?? adapterMeta?.runtimeGeneration
      ?? `acp:${registered.id}:v1`;
    const transportIdentity = `local_acp:${registered.id}:${registered.url}`;

    const execCaps = probe.executionCapabilities ?? {};
    const supportsSessionResume = Boolean(execCaps.sessionResume === true || execCaps.loadSession === true);
    const supportsVerification = Boolean(execCaps.verification === true || execCaps.verificationExecute === true);

    const verifiedCaps: ParticipantCapability[] = participant.advertisedCapabilities.filter((cap) => {
      if (cap === "session:resume") return supportsSessionResume;
      if (cap === "verification:execute") return supportsVerification;
      // Healthy dispatch-lookup probe positively establishes task:execute + MCP control capabilities.
      return MCP_CONTROL_CAPABILITIES.has(cap);
    });

    const evidence: AcpVerificationEvidence = {
      transportType: "local_acp",
      verifiedAt: now,
      verifier: "loopback_acp_probe",
      transportIdentity,
      verificationGeneration,
      acpAgentId: registered.id,
      probeStatus: probe.status,
      verifiedCapabilities: verifiedCaps,
      note: probe.note ?? "Loopback ACP dispatch lookup verified",
    };
    const updated = deps.participants.recordVerification({
      participantId,
      verifiedCapabilities: verifiedCaps,
      evidence,
    });
    return { ok: true, participant: updated, evidence };
  }

  if (participant.transportType === "remote_peer") {
    if (!participant.peerId) {
      return { ok: false, reason: "remote_peer participant has no bound peerId." };
    }
    if (!deps.configuredPeerIds || !deps.configuredPeerIds.has(participant.peerId)) {
      return { ok: false, reason: `Peer ${participant.peerId} is not configured in Kontrol's trusted peer registry.` };
    }
    const verificationGeneration = deps.configuredPeerGenerations?.get(participant.peerId)
      ?? `peer-cred:${participant.peerId}:v1`;
    const transportIdentity = `remote_peer:${participant.peerId}`;
    // Peer registry membership positively verifies pull-transport identity ONLY —
    // NEVER implies ACP session:resume or bounded verification:execute.
    const verifiedCaps: ParticipantCapability[] = participant.advertisedCapabilities.filter(
      (cap) => cap !== "session:resume" && cap !== "verification:execute" && MCP_CONTROL_CAPABILITIES.has(cap),
    );
    const evidence: AcpVerificationEvidence = {
      transportType: "remote_peer",
      verifiedAt: now,
      verifier: "authenticated_peer_registry",
      transportIdentity,
      verificationGeneration,
      peerId: participant.peerId,
      verifiedCapabilities: verifiedCaps,
      note: "Authenticated remote peer pull transport verified against trusted peer registry",
    };
    const updated = deps.participants.recordVerification({
      participantId,
      verifiedCapabilities: verifiedCaps,
      evidence,
    });
    return { ok: true, participant: updated, evidence };
  }

  // mcp_only: verifies ONLY MCP session identity and control-plane capabilities.
  const transportIdentity = `mcp_only:${participant.principalId}`;
  const verificationGeneration = `mcp-gen:${participant.credentialGeneration}`;
  const verifiedCaps: ParticipantCapability[] = participant.advertisedCapabilities.filter(
    (cap) => cap !== "session:resume" && cap !== "verification:execute" && MCP_CONTROL_CAPABILITIES.has(cap),
  );
  const evidence: AcpVerificationEvidence = {
    transportType: "mcp_only",
    verifiedAt: now,
    verifier: "mcp_session_identity",
    transportIdentity,
    verificationGeneration,
    verifiedCapabilities: verifiedCaps,
    note: "MCP-only participant identity verified; ACP endpoint not claimed",
  };
  const updated = deps.participants.recordVerification({
    participantId,
    verifiedCapabilities: verifiedCaps,
    evidence,
  });
  return { ok: true, participant: updated, evidence };
}
