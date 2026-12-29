import { selectHealthyAgent } from "../../acp-gateway.js";
import type { AgentInfo } from "../../acp-registry.js";
import type { BridgeConfig } from "../context.js";

/** Resolve the registered ACP route. Federated participants use their
 * separately authorized assignment API, not an alternate ACP launch path. */
export async function resolveDispatchTarget(
  config: BridgeConfig, input: { agentName?: string },
): Promise<{ ok: true; peer: AgentInfo } | { ok: false; reason: string }> {
  const selection = await selectHealthyAgent(config.agentRegistry.listAlive(), {
    name: input.agentName,
    role: "agent",
    adapterSecret: config.adapterSecret,
    clientPlatformHint: config.connectionContext?.clientPlatformHint,
  });
  if (!selection.agent) {
    const dead = selection.deadUrls.length
      ? ` Dead/ unhealthy endpoints found: ${selection.deadUrls.join("; ")}.`
      : "";
    const requested = input.agentName ? ` named ${input.agentName}` : "";
    return { ok: false, reason: `No healthy dispatchable ACP agent${requested} (role=agent) is registered.${dead}` };
  }
  return { ok: true, peer: selection.agent };
}
