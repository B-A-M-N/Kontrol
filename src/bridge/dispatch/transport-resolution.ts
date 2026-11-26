/**
 * Transport & Participant Target Resolution for Canonical Dispatch (F-001, R-007).
 *
 * Bridges enrolled federated participants (`local_acp`, `remote_peer`, `mcp_only`)
 * into Kontrol's canonical `dispatchToRegisteredAgent` pipeline so all callers
 * share one work-session admission, immutable task persistence, and review lifecycle.
 */
import { selectHealthyAgent } from "../../acp-gateway.js";
import type { AgentInfo } from "../../acp-registry.js";
import { createParticipantStore } from "../../participants/store.js";
import type { ParticipantRecord } from "../../participants/types.js";
import { assertParticipantWorkspaceAuthorized } from "../../participants/workspace-authority.js";
import type { BridgeConfig } from "../context.js";

export type ResolvedDispatchTarget =
  | {
      ok: true;
      mode: "acp_push";
      peer: AgentInfo;
      participant?: ParticipantRecord;
    }
  | {
      ok: true;
      mode: "participant_pull";
      participant: ParticipantRecord;
    }
  | {
      ok: false;
      reason: string;
    };

/**
 * Resolve either a registered healthy ACP agent OR an explicitly targeted
 * enrolled federated participant (checking approval, liveness, effective
 * `task:execute` capability, and explicit least-privilege workspace scope).
 */
export async function resolveDispatchTarget(
  config: BridgeConfig,
  input: {
    workspaceSessionId: string;
    agentName?: string;
    participantId?: string;
  },
): Promise<ResolvedDispatchTarget> {
  if (input.participantId) {
    if (!config.db) {
      return { ok: false, reason: "Participant-targeted dispatch requires a SQLite-backed Kontrol runtime." };
    }
    const store = createParticipantStore(config.db);
    const participant = store.get(input.participantId);
    if (!participant) {
      return { ok: false, reason: `Participant not found: ${input.participantId}` };
    }
    if (participant.enrollmentStatus !== "approved") {
      return { ok: false, reason: `Participant ${participant.participantId} is ${participant.enrollmentStatus}, not approved.` };
    }
    if (!participant.alive) {
      return { ok: false, reason: `Participant ${participant.participantId} heartbeat lease has expired.` };
    }
    if (!participant.effectiveCapabilities.includes("task:execute")) {
      return { ok: false, reason: `Participant ${participant.participantId} lacks effective task:execute capability.` };
    }
    try {
      assertParticipantWorkspaceAuthorized({
        participantId: participant.participantId,
        scope: participant.workspaceScope,
        workspaceId: input.workspaceSessionId,
      });
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }

    if (participant.transportType === "local_acp" && participant.acpAgentId) {
      const boundAgent = config.agentRegistry.get(participant.acpAgentId);
      if (!boundAgent || !boundAgent.alive) {
        return { ok: false, reason: `Bound local ACP agent ${participant.acpAgentId} for participant ${participant.participantId} is unavailable.` };
      }
      const selection = await selectHealthyAgent([boundAgent], {
        role: "agent",
        adapterSecret: config.adapterSecret,
      });
      if (!selection.agent) {
        return { ok: false, reason: `Bound local ACP agent ${boundAgent.name} failed health verification.` };
      }
      return { ok: true, mode: "acp_push", peer: selection.agent, participant };
    }

    return { ok: true, mode: "participant_pull", participant };
  }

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
  return { ok: true, mode: "acp_push", peer: selection.agent };
}
