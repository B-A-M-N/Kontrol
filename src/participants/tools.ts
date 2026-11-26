/**
 * Thin facade registering Kontrol's Federated MCP/ACP Participation tools (R-003).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "../bridge/context.js";
import { createParticipantStore, type ParticipantStore } from "./store.js";
import { registerParticipantDelegationTools } from "./tools/delegation.js";
import { registerParticipantDiscoveryTools } from "./tools/discovery.js";
import { registerParticipantEnrollmentTools } from "./tools/enrollment.js";
import { registerParticipantLifecycleTools } from "./tools/lifecycle.js";

export function registerParticipantTools(
  server: McpServer,
  config: BridgeConfig,
  injectedStore?: ParticipantStore,
): void {
  if (!config.db && !injectedStore) return;
  const store = injectedStore ?? createParticipantStore(config.db!, {
    resolveCurrentGeneration(row) {
      if (row.transportType === "local_acp" && row.acpAgentId) {
        const meta = config.agentRegistry.getAgentAdapterMetadata?.(row.acpAgentId);
        return meta?.adapterGeneration ?? meta?.runtimeGeneration ?? `acp:${row.acpAgentId}:v1`;
      }
      if (row.transportType === "remote_peer" && row.peerId) {
        const peer = (config.serverConfig?.peer?.allowedPeers ?? []).find((p) => p.id === row.peerId);
        return peer?.credentialId ?? `peer-cred:${row.peerId}:v1`;
      }
      return undefined;
    },
  });

  registerParticipantEnrollmentTools(server, config, store);
  registerParticipantDiscoveryTools(server, config, store);
  registerParticipantLifecycleTools(server, config, store);
  registerParticipantDelegationTools(server, config, store);
}
