/**
 * Read-only participant inspection and discovery MCP tools (R-003).
 */
import * as z from "zod/v4";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "../../bridge/context.js";
import { workspaceAppModelAndAppMeta } from "../../bridge/shared.js";
import { listPendingCancellationIntentsForParticipant } from "../../review-workflow/cancellation-quiescence.js";
import { projectLocalAcpAgents } from "../discovery-projection.js";
import type { ParticipantStore } from "../store.js";
import { ParticipantError } from "../types.js";
import {
  capabilityEnum,
  enrollmentStatusEnum,
  participantErrorResponse,
  transportEnum,
} from "./shared.js";

export function registerParticipantDiscoveryTools(
  server: McpServer,
  config: BridgeConfig,
  store: ParticipantStore,
): void {
  registerAppTool(
    server,
    "inspect_participant",
    {
      title: "Inspect participant",
      description: "Inspect a federated participant's durable identity, enrollment status, advertised vs verified vs granted vs effective capabilities, workspace scope, verification evidence, liveness, and assignments.",
      inputSchema: {
        participantId: z.string().min(1),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ participantId }) => {
      try {
        const participant = store.get(participantId);
        if (!participant) {
          return participantErrorResponse(new ParticipantError(`Participant not found: ${participantId}`, "not_found", 404));
        }
        const assignments = store.listClaimsForParticipant(participantId);
        const pendingCancellationIntents = config.db
          ? listPendingCancellationIntentsForParticipant(config.db, participantId)
          : [];
        return {
          content: [{
            type: "text" as const,
            text: `Participant ${participant.displayName} (${participant.participantId}): status=${participant.enrollmentStatus}, transport=${participant.transportType}, scope=${participant.workspaceScope.kind}, alive=${participant.alive}, effective=[${participant.effectiveCapabilities.join(", ")}].`,
          }],
          structuredContent: { ok: true, participant, assignments, pendingCancellationIntents },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );

  registerAppTool(
    server,
    "list_participants",
    {
      title: "List orchestration participants",
      description: "Discover federated participants (and optionally projected local ACP agents) filtered by enrollment status, transport type, effective capability, workspace authorization, or liveness.",
      inputSchema: {
        enrollmentStatus: enrollmentStatusEnum.optional(),
        transportType: transportEnum.optional(),
        capability: capabilityEnum.optional(),
        workspaceId: z.string().min(1).optional(),
        onlyAlive: z.boolean().optional(),
        includeLocalAcpAgents: z.boolean().optional().default(true),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (input) => {
      const enrolled = store.list({
        enrollmentStatus: input.enrollmentStatus,
        transportType: input.transportType,
        capability: input.capability,
        workspaceId: input.workspaceId,
        onlyAlive: input.onlyAlive,
      });
      const localAcpAgents = projectLocalAcpAgents({
        agentRegistry: config.agentRegistry,
        enrolledParticipants: enrolled,
        transportFilter: input.transportType,
        includeLocalAcpAgents: input.includeLocalAcpAgents,
      });
      return {
        content: [{ type: "text" as const, text: `${enrolled.length} enrolled participant(s), ${localAcpAgents.length} local ACP agent(s).` }],
        structuredContent: { ok: true, participants: enrolled, localAcpAgents },
      };
    },
  );
}
