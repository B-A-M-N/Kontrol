/**
 * Federated participant enrollment & operator governance MCP tools
 * (R-003, F-003, F-005, F-006, F-019, F-020).
 *
 * Security invariants:
 * - Operator governance mutations (`approve_participant_enrollment`,
 *   `grant_participant_capabilities`, `rotate_participant_credential`,
 *   `revoke_participant`) enforce explicit governance capabilities via
 *   `authorizeParticipantGovernance()` (NEVER ordinary model reviewer authority).
 * - Reusable transport credentials are NEVER returned in MCP tool outputs;
 *   approval and rotation return ONLY a short-lived, single-use
 *   `enrollmentExchangeHandle` redeemed once over `POST /participants/:id/exchange-credential`.
 */
import * as z from "zod/v4";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "../../bridge/context.js";
import { livePrincipalId, workspaceAppModelAndAppMeta } from "../../bridge/shared.js";
import { verifyParticipantCapabilities } from "../capability-verifier.js";
import { authorizeParticipantGovernance } from "../governance-authority.js";
import type { ParticipantStore } from "../store.js";
import {
  DEFAULT_DELEGATION_BUDGET,
  PARTICIPANT_CAPABILITIES,
  PARTICIPANT_GOVERNANCE_CAPABILITIES,
  PARTICIPANT_TRANSPORT_TYPES,
  ParticipantError,
  type ParticipantCapability,
} from "../types.js";
import {
  capabilityEnum,
  participantErrorResponse,
  transportEnum,
  workspaceScopeKindEnum,
} from "./shared.js";

function governanceDenied(reason: string) {
  return {
    content: [{ type: "text" as const, text: reason }],
    structuredContent: { ok: false, errorCode: "forbidden", error: reason },
    isError: true as const,
  };
}

export function registerParticipantEnrollmentTools(
  server: McpServer,
  config: BridgeConfig,
  store: ParticipantStore,
): void {
  const configuredPeers = config.serverConfig?.peer?.allowedPeers ?? [];
  const configuredPeerIds = new Set(configuredPeers.map((p) => p.id));
  const configuredPeerGenerations = new Map(configuredPeers.map((p) => [p.id, p.credentialId]));

  registerAppTool(
    server,
    "get_participation_capabilities",
    {
      title: "Get federation participation capabilities",
      description: "Discover Kontrol's federated MCP/ACP orchestration protocol, supported transport modes, canonical participant capability taxonomy, and enrollment authorization policy.",
      inputSchema: {},
      outputSchema: {
        federationProtocolVersion: z.number(),
        supportedTransports: z.array(transportEnum),
        capabilities: z.array(capabilityEnum),
        operatorGovernanceCapabilities: z.array(z.string()),
        enrollmentPolicy: z.object({
          operatorApprovalRequired: z.boolean(),
          acpVerificationRequiredForSessionResume: z.boolean(),
          selfApprovalForbidden: z.boolean(),
          arbitraryExternalUrlsPermitted: z.boolean(),
          transportHeaderAuthSupported: z.boolean(),
          outOfBandCredentialExchangeRequired: z.boolean(),
          credentialExchangeEndpointTemplate: z.string(),
          leastPrivilegeWorkspaceScopeDefault: z.literal("none"),
          defaultDelegationBudget: z.object({
            maxDepth: z.number(),
            maxSubtasks: z.number(),
            maxConcurrentSubtasks: z.number().optional(),
            maxRuntimeMs: z.number().optional(),
          }),
        }),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () => {
      const payload = {
        federationProtocolVersion: 1,
        supportedTransports: [...PARTICIPANT_TRANSPORT_TYPES],
        capabilities: [...PARTICIPANT_CAPABILITIES],
        operatorGovernanceCapabilities: [...PARTICIPANT_GOVERNANCE_CAPABILITIES],
        enrollmentPolicy: {
          operatorApprovalRequired: true,
          acpVerificationRequiredForSessionResume: true,
          selfApprovalForbidden: true,
          arbitraryExternalUrlsPermitted: false,
          transportHeaderAuthSupported: true,
          outOfBandCredentialExchangeRequired: true,
          credentialExchangeEndpointTemplate: "/participants/:participantId/exchange-credential",
          leastPrivilegeWorkspaceScopeDefault: "none" as const,
          defaultDelegationBudget: DEFAULT_DELEGATION_BUDGET,
        },
      };
      return {
        content: [{ type: "text" as const, text: `Kontrol federation v1 supports transports [${PARTICIPANT_TRANSPORT_TYPES.join(", ")}] and ${PARTICIPANT_CAPABILITIES.length} canonical capabilities. Operator governance approval and out-of-band credential exchange are required.` }],
        structuredContent: payload,
      };
    },
  );

  registerAppTool(
    server,
    "request_participant_enrollment",
    {
      title: "Request participant enrollment",
      description: "Request enrollment as an addressable orchestration participant in Kontrol. Creates a pending enrollment record with workspace scope=none requiring explicit operator approval; idempotent via clientMutationId.",
      inputSchema: {
        displayName: z.string().min(1).max(120),
        transportType: transportEnum,
        principalId: z.string().min(1).max(160).optional().describe("Operator-only: explicit distinct principal identity for an enrolled participant. Non-operators always bind to their own authenticated principal."),
        acpAgentId: z.string().min(1).optional().describe("Registered local loopback ACP agent ID (required for local_acp)."),
        peerId: z.string().min(1).optional().describe("Configured Kontrol peer ID (required for remote_peer)."),
        advertisedCapabilities: z.array(capabilityEnum).min(1),
        requestedWorkspaceIds: z.array(z.string().min(1)).optional(),
        clientMutationId: z.string().min(1).max(128).optional().describe("Optional idempotency key for safe enrollment retry."),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input) => {
      try {
        const callerPrincipalId = livePrincipalId(config) ?? config.principalId ?? "anonymous";
        let principalId = callerPrincipalId;
        if (input.principalId && input.principalId !== callerPrincipalId) {
          const gov = authorizeParticipantGovernance(config, "participant:approve_enrollment");
          if (!gov.allowed) {
            return governanceDenied(gov.reason ?? "Forbidden: foreign principalId requires operator governance authority.");
          }
          principalId = input.principalId;
        }
        const participant = store.requestEnrollment({
          displayName: input.displayName,
          principalId,
          transportType: input.transportType,
          acpAgentId: input.acpAgentId,
          peerId: input.peerId,
          advertisedCapabilities: input.advertisedCapabilities,
          requestedWorkspaceIds: input.requestedWorkspaceIds,
          idempotencyKey: input.clientMutationId,
        });
        config.eventStore.appendEvent({
          type: "participant.enrollment.requested",
          sessionId: participant.participantId,
          payload: {
            participantId: participant.participantId,
            displayName: participant.displayName,
            principalId: participant.principalId,
            transportType: participant.transportType,
            advertisedCapabilities: participant.advertisedCapabilities,
          },
        });
        return {
          content: [{ type: "text" as const, text: `Enrollment requested for ${participant.displayName} (${participant.participantId}); status=pending awaiting operator approval.` }],
          structuredContent: { ok: true, participant },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );

  registerAppTool(
    server,
    "approve_participant_enrollment",
    {
      title: "Approve participant enrollment",
      description: "Operator-governance-only (participant:approve_enrollment): explicitly approve a pending participant enrollment, grant bounded capabilities and explicit workspace scope (default none), run positive transport/ACP verification, and issue a one-time short-lived enrollment exchange handle for out-of-band HTTP credential exchange.",
      inputSchema: {
        participantId: z.string().min(1),
        grantedCapabilities: z.array(capabilityEnum).min(1),
        workspaceScopeKind: workspaceScopeKindEnum.optional().describe("Explicit workspace scope: 'none' (default), 'selected', or 'all_authorized'."),
        allowedWorkspaceIds: z.array(z.string().min(1)).optional(),
        verifyTransport: z.boolean().optional().default(true),
        ttlSeconds: z.number().int().min(15).max(3600).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input) => {
      const govApprove = authorizeParticipantGovernance(config, "participant:approve_enrollment");
      if (!govApprove.allowed) return governanceDenied(govApprove.reason!);
      if (input.workspaceScopeKind !== undefined || (input.allowedWorkspaceIds && input.allowedWorkspaceIds.length > 0)) {
        const govScope = authorizeParticipantGovernance(config, "participant:manage_workspace_scope");
        if (!govScope.allowed) return governanceDenied(govScope.reason!);
      }
      try {
        let verificationNote: string | undefined;
        if (input.verifyTransport !== false) {
          const verified = await verifyParticipantCapabilities({
            participants: store,
            agentRegistry: config.agentRegistry,
            adapterSecret: config.adapterSecret,
            configuredPeerIds,
            configuredPeerGenerations,
          }, input.participantId);
          if (!verified.ok) {
            return participantErrorResponse(new ParticipantError(verified.reason, "verification_failed", 409));
          }
          verificationNote = verified.evidence.note;
        }
        const approved = store.approveEnrollment({
          participantId: input.participantId,
          grantedCapabilities: input.grantedCapabilities as ParticipantCapability[],
          workspaceScopeKind: input.workspaceScopeKind,
          allowedWorkspaceIds: input.allowedWorkspaceIds,
          ttlSeconds: input.ttlSeconds,
        });
        config.eventStore.appendEvent({
          type: "participant.enrollment.approved",
          sessionId: input.participantId,
          payload: {
            participantId: input.participantId,
            grantedCapabilities: approved.participant.grantedCapabilities,
            effectiveCapabilities: approved.participant.effectiveCapabilities,
            workspaceScope: approved.participant.workspaceScope,
            credentialGeneration: approved.participant.credentialGeneration,
            approvedBy: govApprove.operatorPrincipalId ?? "operator",
          },
        });
        return {
          content: [{
            type: "text" as const,
            text: `Approved participant ${approved.participant.displayName} (${approved.participant.participantId}); scope=${approved.participant.workspaceScope.kind}. Redeem the one-time exchange handle via POST ${approved.exchange.exchangeEndpoint} before ${approved.exchange.expiresAt}.${verificationNote ? ` ${verificationNote}.` : ""}`,
          }],
          structuredContent: {
            ok: true,
            participant: approved.participant,
            // F-020: Reusable transport credentials NEVER appear in model-visible MCP outputs.
            // Callers redeem this short-lived single-use handle once via HTTP POST.
            enrollmentExchange: approved.exchange,
          },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );

  registerAppTool(
    server,
    "rotate_participant_credential",
    {
      title: "Rotate participant credential",
      description: "Operator-governance-only (participant:rotate_credentials): immediately invalidate a participant's current credential generation and issue a new one-time short-lived enrollment exchange handle for out-of-band HTTP exchange.",
      inputSchema: {
        participantId: z.string().min(1),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ participantId }) => {
      const gov = authorizeParticipantGovernance(config, "participant:rotate_credentials");
      if (!gov.allowed) return governanceDenied(gov.reason!);
      try {
        const rotated = store.rotateCredential({ participantId });
        config.eventStore.appendEvent({
          type: "participant.credential.rotated",
          sessionId: participantId,
          payload: {
            participantId,
            credentialGeneration: rotated.participant.credentialGeneration,
            rotatedBy: gov.operatorPrincipalId ?? "operator",
          },
        });
        return {
          content: [{
            type: "text" as const,
            text: `Rotated credential for ${participantId} to generation ${rotated.participant.credentialGeneration}. Redeem handle once via POST ${rotated.exchange.exchangeEndpoint}.`,
          }],
          structuredContent: {
            ok: true,
            participant: rotated.participant,
            enrollmentExchange: rotated.exchange,
          },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );

  registerAppTool(
    server,
    "grant_participant_capabilities",
    {
      title: "Update participant capability grants",
      description: "Operator-governance-only (participant:grant_capabilities / participant:manage_workspace_scope): update granted capabilities and explicit workspace scope for an enrolled participant.",
      inputSchema: {
        participantId: z.string().min(1),
        grantedCapabilities: z.array(capabilityEnum),
        workspaceScopeKind: workspaceScopeKindEnum.optional(),
        allowedWorkspaceIds: z.array(z.string().min(1)).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input) => {
      const govGrant = authorizeParticipantGovernance(config, "participant:grant_capabilities");
      if (!govGrant.allowed) return governanceDenied(govGrant.reason!);
      if (input.workspaceScopeKind !== undefined || input.allowedWorkspaceIds !== undefined) {
        const govScope = authorizeParticipantGovernance(config, "participant:manage_workspace_scope");
        if (!govScope.allowed) return governanceDenied(govScope.reason!);
      }
      try {
        const participant = store.grantCapabilities({
          participantId: input.participantId,
          grantedCapabilities: input.grantedCapabilities,
          workspaceScopeKind: input.workspaceScopeKind,
          allowedWorkspaceIds: input.allowedWorkspaceIds,
        });
        config.eventStore.appendEvent({
          type: "participant.capabilities.updated",
          sessionId: input.participantId,
          payload: {
            participantId: input.participantId,
            grantedCapabilities: participant.grantedCapabilities,
            effectiveCapabilities: participant.effectiveCapabilities,
            workspaceScope: participant.workspaceScope,
            updatedBy: govGrant.operatorPrincipalId ?? "operator",
          },
        });
        return {
          content: [{ type: "text" as const, text: `Updated capabilities for ${participant.participantId}: effective=[${participant.effectiveCapabilities.join(", ")}].` }],
          structuredContent: { ok: true, participant },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );

  registerAppTool(
    server,
    "revoke_participant",
    {
      title: "Revoke federated participant",
      description: "Operator-governance-only (participant:revoke): immediately revoke a participant's enrollment, invalidate its credentials, release unclaimed assignments, and fence active executions as uncertain pending termination confirmation.",
      inputSchema: {
        participantId: z.string().min(1),
        reason: z.string().max(300).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ participantId, reason }) => {
      const gov = authorizeParticipantGovernance(config, "participant:revoke");
      if (!gov.allowed) return governanceDenied(gov.reason!);
      try {
        const participant = store.revoke(participantId, reason);
        // K-REV (B1): terminate active transports admitted under this
        // participant's principal immediately after the durable revocation.
        config.onParticipantRevoked?.(participantId);
        config.eventStore.appendEvent({
          type: "participant.revoked",
          sessionId: participantId,
          payload: {
            participantId,
            reason: participant.revokedReason,
            revokedBy: gov.operatorPrincipalId ?? "operator",
          },
        });
        return {
          content: [{ type: "text" as const, text: `Revoked participant ${participantId}.` }],
          structuredContent: { ok: true, participant },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );
}
