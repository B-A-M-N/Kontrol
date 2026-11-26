/**
 * Read-only participant discovery projection merging enrolled federated
 * participants with live local ACP agents (never leaks credentials).
 */
import type { AgentRegistryManager } from "../acp-registry.js";
import type { ParticipantRecord, ParticipantTransportType } from "./types.js";

export interface LocalAcpAgentProjection {
  agentId: string;
  name: string;
  role: string;
  alive: boolean;
  capabilities: string[];
  enrolledParticipantId?: string;
}

export function projectLocalAcpAgents(input: {
  agentRegistry: AgentRegistryManager;
  enrolledParticipants: readonly ParticipantRecord[];
  transportFilter?: ParticipantTransportType;
  includeLocalAcpAgents?: boolean;
}): LocalAcpAgentProjection[] {
  if (input.includeLocalAcpAgents === false) return [];
  if (input.transportFilter && input.transportFilter !== "local_acp") return [];
  return input.agentRegistry
    .listAlive()
    .filter((a) => a.role === "agent")
    .map((a) => ({
      agentId: a.id,
      name: a.name,
      role: a.role,
      alive: a.alive,
      capabilities: a.capabilities,
      enrolledParticipantId: input.enrolledParticipants.find((p) => p.acpAgentId === a.id)?.participantId,
    }));
}
