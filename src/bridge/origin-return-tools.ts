/**
 * MCP submitting-origin return & recovery tools (P0-5, P1, Corrective Review D/F/G).
 *
 * Front-slice client tools (3 tools — keeps open_workspace strictly inside the 55-tool capped host window):
 *  - `resume_review_work`                 (strictly read-only, authenticates exact origin instance)
 *  - `claim_review_work`                  (CAS claim OR discriminated lease renewal; returns transfer context packet)
 *  - `acknowledge_review_work`            (receipt acknowledgement, separate from resolution)
 *
 * Back-slice origin transfer, credential exchange & owner/operator recovery tools:
 *  - `accept_origin_transfer_invitation`  (authenticated destination B accepts owner-issued transfer invitation)
 *  - `redeem_origin_credential`           (authenticated client host redeems one-time rebind credential exchange)
 *  - `create_origin_transfer_invitation`  (owner-only transfer invitation for verified alternate origin B)
 *  - `rebind_client_origin`               (owner-only atomic generation rotation: refresh_credential | replace_instance)
 *  - `redrive_origin_delivery`            (owner-only repair of CURRENT authorized destination only — no retargeting)
 *  - `get_return_inbox_metrics`           (owner-only workspace-scoped observability projection)
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import type { BridgeConfig } from "./context.js";
import { registerMutationAppTool } from "./app-tool.js";
import {
  forbidden,
  isReviewer,
  isWorkerOrClient,
  liveOwnerContextId,
  livePrincipalId,
  requireWorkSessionMutation,
  reviewerAuthorityDenial,
  workspaceScopeSessionKey,
} from "./shared.js";
import { createMcpOriginStore, formatSafeAuthorLabel, supportedResumeModesForOrigin } from "../mcp-origin/origin-store.js";
import {
  createOriginReturnInboxStore,
  DEFAULT_ORIGIN_EDITING_LEASE_MS,
  MAX_ORIGIN_EDITING_LEASE_MS,
} from "../mcp-origin/return-inbox-store.js";
import { resolveLiveConnectorInstanceId } from "../mcp-origin/origin-authority.js";
import {
  listMigrationConflictGroups,
  reconcileMigrationConflictGroup,
} from "../mcp-origin/migration-conflicts.js";
import { currentMcpRequestContext } from "../mcp/request-context.js";
import { retryableMutationValidationResult } from "../mutation-receipts.js";

function presentedOriginIdFromContext(config: BridgeConfig, explicitOriginId?: string): string | undefined {
  return explicitOriginId?.trim()
    || currentMcpRequestContext()?.presentedOriginId?.trim()
    || config.connectionContext?.presentedOriginId?.trim()
    || undefined;
}

function verifyCallerOrigin(
  config: BridgeConfig,
  originId: string,
  originResumeToken?: string,
) {
  if (!config.db) {
    return {
      ok: false as const,
      code: "origin_store_unavailable",
      message: "Origin return store is unavailable on this server.",
    };
  }
  const store = createMcpOriginStore(config.db);
  const principalId = livePrincipalId(config) ?? config.principalId;
  const connectorInstanceId = resolveLiveConnectorInstanceId(config);
  const presentedToken = originResumeToken?.trim()
    || currentMcpRequestContext()?.presentedOriginResumeToken?.trim()
    || config.connectionContext?.presentedOriginResumeToken?.trim()
    || undefined;
  return store.verifyOriginProof(originId, {
    authenticatedPrincipalId: principalId,
    connectorInstanceId,
    originId,
    resumeToken: presentedToken,
  });
}

function findTransferContextPacket(
  config: BridgeConfig,
  workSessionId: string,
  transferId?: string,
): { contextTransferPacket?: Record<string, unknown>; contextTransferSha256?: string } {
  if (!transferId) return {};
  const events = config.eventStore.getEventsForSession(workSessionId);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.type !== "session.handoff") continue;
    const payload = ev.payload as {
      transferId?: unknown;
      contextTransferPacket?: unknown;
      contextTransferSha256?: unknown;
    };
    if (payload.transferId === transferId) {
      return {
        ...(payload.contextTransferPacket && typeof payload.contextTransferPacket === "object"
          ? { contextTransferPacket: payload.contextTransferPacket as Record<string, unknown> }
          : {}),
        ...(typeof payload.contextTransferSha256 === "string"
          ? { contextTransferSha256: payload.contextTransferSha256 }
          : {}),
      };
    }
  }
  return {};
}

export function registerOriginReturnTools(server: McpServer, config: BridgeConfig): void {
  // 1. resume_review_work (STRICTLY READ-ONLY recovery across disconnects/restarts)
  registerAppTool(
    server,
    "resume_review_work",
    {
      title: "Resume review work",
      description: "Read-only recovery: authenticate the submitting MCP agent instance (by unique connector instance or host-held resume credential) and list ONLY its unresolved return deliveries (including already-claimed recoverable work) plus unacknowledged terminal notices, independent of event cursor. Performs zero database writes.",
      inputSchema: {
        originId: z.string().min(1).optional().describe("Server-issued originId returned by start_work_session (or supplied via x-kontrol-origin-id header)."),
        originResumeToken: z.string().min(1).optional().describe("Host-held origin resume credential (prefer x-kontrol-origin-resume-token header when supported)."),
        workSessionId: z.string().min(1).optional().describe("Optional work session filter; must match the authenticated origin's session."),
      },
      outputSchema: {
        originId: z.string(),
        workSessionId: z.string(),
        originGeneration: z.number().int(),
        originStatus: z.string(),
        identityAssurance: z.string(),
        supportedResumeModes: z.array(z.string()),
        deliveries: z.array(z.object({
          deliveryId: z.string(),
          kind: z.enum(["continuation", "terminal_notice"]),
          workSessionId: z.string(),
          continuationId: z.string().optional(),
          feedbackId: z.string().optional(),
          sourceSubmissionId: z.string().optional(),
          reviewEpoch: z.number().int(),
          verdict: z.string(),
          status: z.string(),
          claimGeneration: z.number().int(),
          claimExpiresAt: z.string().optional(),
          allowedNextActions: z.array(z.string()),
          requiredActions: z.array(z.string()),
          snapshotKind: z.string().optional(),
          snapshotRef: z.string().optional(),
          reviewedDiffHash: z.string().optional(),
          summaryText: z.string().optional(),
          transferId: z.string().optional(),
          createdAt: z.string(),
        })),
        count: z.number().int(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ originId, originResumeToken, workSessionId }) => {
      if (config.connectionContext?.participantAuthError) {
        return forbidden(config.principalRole, "resume_review_work");
      }
      if (!isWorkerOrClient(config.principalRole) || config.principalRole === "worker") {
        return forbidden(config.principalRole, "resume_review_work");
      }
      const targetOriginId = presentedOriginIdFromContext(config, originId);
      if (!targetOriginId) {
        return {
          content: [{ type: "text" as const, text: "origin_proof_required: Supply originId (and host-held resume credential or verified connector instance) to resume review work." }],
          structuredContent: { ok: false, code: "origin_proof_required" },
          isError: true,
        };
      }
      const verified = verifyCallerOrigin(config, targetOriginId, originResumeToken);
      if (!verified.ok) {
        return {
          content: [{ type: "text" as const, text: `${verified.code}: ${verified.message}` }],
          structuredContent: { ok: false, code: verified.code, error: verified.message },
          isError: true,
        };
      }
      if (workSessionId && verified.origin.workSessionId !== workSessionId) {
        return {
          content: [{ type: "text" as const, text: `origin_session_mismatch: Origin ${verified.origin.id} belongs to work session ${verified.origin.workSessionId}, not ${workSessionId}.` }],
          structuredContent: { ok: false, code: "origin_session_mismatch" },
          isError: true,
        };
      }
      // Corrective Review D: Strictly read-only — NO global reconciliation writes here.
      const inbox = createOriginReturnInboxStore(config.db!);
      const deliveries = inbox.listRecoverableForOrigin(verified.origin.id, verified.origin.bindingGeneration);
      const modes = supportedResumeModesForOrigin(verified.origin, { hasVerifiedWakeChannel: false });
      const hasContinuation = deliveries.some((d) => d.kind === "continuation");
      const hasTerminalNotice = deliveries.some((d) => d.kind === "terminal_notice");
      const nextHint = hasContinuation
        ? "Call claim_review_work on an available continuation before editing/resubmitting."
        : hasTerminalNotice
          ? "Call acknowledge_review_work to acknowledge the terminal notice."
          : "";
      return {
        content: [{
          type: "text" as const,
          text: deliveries.length === 0
            ? `No unresolved return deliveries for origin ${verified.origin.id} (gen ${verified.origin.bindingGeneration}).`
            : `${deliveries.length} unresolved delivery item(s) for origin ${verified.origin.id} (gen ${verified.origin.bindingGeneration}). ${nextHint}`.trim(),
        }],
        structuredContent: {
          originId: verified.origin.id,
          workSessionId: verified.origin.workSessionId,
          originGeneration: verified.origin.bindingGeneration,
          originStatus: verified.origin.status,
          identityAssurance: verified.origin.identityAssurance,
          supportedResumeModes: modes,
          deliveries: deliveries.map((d) => ({
            deliveryId: d.id,
            kind: d.kind,
            workSessionId: d.workSessionId,
            ...(d.continuationId ? { continuationId: d.continuationId } : {}),
            ...(d.feedbackId ? { feedbackId: d.feedbackId } : {}),
            ...(d.sourceSubmissionId ? { sourceSubmissionId: d.sourceSubmissionId } : {}),
            reviewEpoch: d.reviewEpoch,
            verdict: d.verdict,
            status: d.status,
            claimGeneration: d.claimGeneration,
            ...(d.claimExpiresAt ? { claimExpiresAt: d.claimExpiresAt } : {}),
            allowedNextActions: d.allowedNextActions,
            requiredActions: d.requiredActions,
            ...(d.snapshotKind ? { snapshotKind: d.snapshotKind } : {}),
            ...(d.snapshotRef ? { snapshotRef: d.snapshotRef } : {}),
            ...(d.reviewedDiffHash ? { reviewedDiffHash: d.reviewedDiffHash } : {}),
            ...(d.summaryText ? { summaryText: d.summaryText } : {}),
            ...(d.transferId ? { transferId: d.transferId } : {}),
            createdAt: d.createdAt,
          })),
          count: deliveries.length,
        },
      };
    },
  );

  // 2. claim_review_work (CAS claim OR discriminated lease renewal; delivers transfer context packet)
  registerMutationAppTool(
    server,
    "claim_review_work",
    {
      title: "Claim review work",
      description: "Compare-and-swap claim one eligible return delivery for the authenticated submitting MCP origin, or explicitly renew an active unexpired editing lease (action='renew' or renew=true with mandatory expectedClaimGeneration). Renewals never advance claimGeneration or fall through to fresh acquisition. Losing claimants receive a conflict and no executable instructions.",
      inputSchema: {
        deliveryId: z.string().min(1),
        originId: z.string().min(1).optional(),
        originResumeToken: z.string().min(1).optional(),
        action: z.enum(["claim", "renew"]).optional().describe("Explicit discriminated operation: 'claim' (default) or 'renew' (requires expectedClaimGeneration)."),
        renew: z.boolean().optional().default(false).describe("Compatibility flag equivalent to action='renew'; requires expectedClaimGeneration."),
        expectedClaimGeneration: z.number().int().min(1).optional().describe("Required when renewing an active editing lease."),
        leaseMs: z.number().int().min(5_000).max(MAX_ORIGIN_EDITING_LEASE_MS).optional().default(DEFAULT_ORIGIN_EDITING_LEASE_MS),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        deliveryId: z.string(),
        workSessionId: z.string(),
        continuationId: z.string().optional(),
        status: z.string(),
        claimGeneration: z.number().int(),
        claimExpiresAt: z.string().optional(),
        replayed: z.boolean(),
        verdict: z.string(),
        reviewEpoch: z.number().int(),
        allowedNextActions: z.array(z.string()),
        requiredActions: z.array(z.string()),
        promptText: z.string().optional(),
        transferId: z.string().optional(),
        contextTransferPacket: z.record(z.string(), z.unknown()).optional(),
        contextTransferSha256: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ deliveryId, originId, originResumeToken, action, renew, expectedClaimGeneration, leaseMs }) => {
      if (config.connectionContext?.participantAuthError) {
        return forbidden(config.principalRole, "claim_review_work");
      }
      if (!isWorkerOrClient(config.principalRole) || config.principalRole === "worker") {
        return forbidden(config.principalRole, "claim_review_work");
      }
      const isRenew = action === "renew" || renew === true;
      if (action === "claim" && renew === true) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: "invalid_claim_mode: Cannot combine action='claim' with renew=true." }],
          structuredContent: { ok: false, code: "invalid_claim_mode" },
          isError: true,
        });
      }
      if (isRenew && expectedClaimGeneration === undefined) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: "expected_claim_generation_required: Lease renewal requires an exact expectedClaimGeneration." }],
          structuredContent: { ok: false, code: "expected_claim_generation_required" },
          isError: true,
        });
      }
      const targetOriginId = presentedOriginIdFromContext(config, originId);
      if (!targetOriginId) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: "origin_proof_required: Supply originId and instance proof to claim review work." }],
          structuredContent: { ok: false, code: "origin_proof_required" },
          isError: true,
        });
      }
      const verified = verifyCallerOrigin(config, targetOriginId, originResumeToken);
      if (!verified.ok) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `${verified.code}: ${verified.message}` }],
          structuredContent: { ok: false, code: verified.code, error: verified.message },
          isError: true,
        });
      }
      const inbox = createOriginReturnInboxStore(config.db!);
      const claimed = isRenew
        ? inbox.renewDeliveryClaim({
            deliveryId,
            originId: verified.origin.id,
            originGeneration: verified.origin.bindingGeneration,
            expectedClaimGeneration: expectedClaimGeneration!,
            leaseMs,
          })
        : inbox.claimDelivery({
            deliveryId,
            originId: verified.origin.id,
            originGeneration: verified.origin.bindingGeneration,
            leaseMs,
            renew: false,
            expectedClaimGeneration,
          });
      if (!claimed.ok) {
        // Losing claimants get a conflict and NEVER receive executable instructions.
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `${claimed.code}: ${claimed.message}` }],
          structuredContent: { ok: false, code: claimed.code, error: claimed.message },
          isError: true,
        });
      }
      const scopeKey = workspaceScopeSessionKey(config);
      if (scopeKey || !config.connectionContext) {
        try {
          config.workspaces?.setActiveSession(claimed.delivery.workspaceSessionId, claimed.delivery.workSessionId, scopeKey);
        } catch { /* workspace may be opened on a separate transport */ }
      }
      const cont = claimed.delivery.continuationId
        ? config.continuationManager.get(claimed.delivery.continuationId)
        : undefined;
      const transferPacket = findTransferContextPacket(config, claimed.delivery.workSessionId, claimed.delivery.transferId);
      return {
        content: [{
          type: "text" as const,
          text: `${claimed.replayed ? "Existing claim returned" : isRenew ? "Renewed claim" : "Claimed"} delivery ${claimed.delivery.id} (claimGeneration=${claimed.delivery.claimGeneration}, expires=${claimed.delivery.claimExpiresAt ?? "none"}).`,
        }],
        structuredContent: {
          deliveryId: claimed.delivery.id,
          workSessionId: claimed.delivery.workSessionId,
          ...(claimed.delivery.continuationId ? { continuationId: claimed.delivery.continuationId } : {}),
          status: claimed.delivery.status,
          claimGeneration: claimed.delivery.claimGeneration,
          ...(claimed.delivery.claimExpiresAt ? { claimExpiresAt: claimed.delivery.claimExpiresAt } : {}),
          replayed: claimed.replayed,
          verdict: claimed.delivery.verdict,
          reviewEpoch: claimed.delivery.reviewEpoch,
          allowedNextActions: claimed.delivery.allowedNextActions,
          requiredActions: claimed.delivery.requiredActions,
          ...(cont?.promptText ? { promptText: cont.promptText } : {}),
          ...(claimed.delivery.transferId ? { transferId: claimed.delivery.transferId } : {}),
          ...transferPacket,
        },
      };
    },
  );

  // 3. acknowledge_review_work (receipt acknowledgement, distinct from resolution)
  registerMutationAppTool(
    server,
    "acknowledge_review_work",
    {
      title: "Acknowledge review work",
      description: "Bind receipt acknowledgement to an exact (deliveryId, originId, claimGeneration). For continuations, acknowledgement records receipt only — resolution still requires a committed replacement submission via submit_for_review. For terminal notices (approve/reject/cancelled), acknowledgement marks the notice resolved.",
      inputSchema: {
        deliveryId: z.string().min(1),
        originId: z.string().min(1).optional(),
        originResumeToken: z.string().min(1).optional(),
        claimGeneration: z.number().int().min(1).optional(),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        deliveryId: z.string(),
        workSessionId: z.string(),
        kind: z.enum(["continuation", "terminal_notice"]),
        status: z.string(),
        claimGeneration: z.number().int(),
        alreadyAcknowledged: z.boolean(),
        acknowledgedAt: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ deliveryId, originId, originResumeToken, claimGeneration }) => {
      if (config.connectionContext?.participantAuthError) {
        return forbidden(config.principalRole, "acknowledge_review_work");
      }
      if (!isWorkerOrClient(config.principalRole) || config.principalRole === "worker") {
        return forbidden(config.principalRole, "acknowledge_review_work");
      }
      const targetOriginId = presentedOriginIdFromContext(config, originId);
      if (!targetOriginId) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: "origin_proof_required: Supply originId and instance proof to acknowledge review work." }],
          structuredContent: { ok: false, code: "origin_proof_required" },
          isError: true,
        });
      }
      const verified = verifyCallerOrigin(config, targetOriginId, originResumeToken);
      if (!verified.ok) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `${verified.code}: ${verified.message}` }],
          structuredContent: { ok: false, code: verified.code, error: verified.message },
          isError: true,
        });
      }
      const inbox = createOriginReturnInboxStore(config.db!);
      const ack = inbox.acknowledgeDelivery({
        deliveryId,
        originId: verified.origin.id,
        originGeneration: verified.origin.bindingGeneration,
        claimGeneration,
      });
      if (!ack.ok) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `${ack.code}: ${ack.message}` }],
          structuredContent: { ok: false, code: ack.code, error: ack.message },
          isError: true,
        });
      }
      return {
        content: [{
          type: "text" as const,
          text: `Acknowledged ${ack.delivery.kind} ${ack.delivery.id} (status=${ack.delivery.status}, claimGeneration=${ack.delivery.claimGeneration}).`,
        }],
        structuredContent: {
          deliveryId: ack.delivery.id,
          workSessionId: ack.delivery.workSessionId,
          kind: ack.delivery.kind,
          status: ack.delivery.status,
          claimGeneration: ack.delivery.claimGeneration,
          alreadyAcknowledged: ack.alreadyAcknowledged,
          ...(ack.delivery.acknowledgedAt ? { acknowledgedAt: ack.delivery.acknowledgedAt } : {}),
        },
      };
    },
  );

  // Back-slice origin transfer acceptance & credential exchange (kept after workspace tools
  // so `open_workspace` stays strictly within the 55-tool capped host window).
}

/**
 * Full-surface origin transfer, credential exchange, and owner/reviewer recovery tools (back slice).
 */
export function registerOriginOperatorTools(server: McpServer, config: BridgeConfig): void {
  // 4. accept_origin_transfer_invitation (destination client B accepts an owner-issued transfer invitation)
  registerMutationAppTool(
    server,
    "accept_origin_transfer_invitation",
    {
      title: "Accept origin transfer invitation",
      description: "Authenticated destination MCP client accepts an owner-issued transfer invitation for a work session, establishing a verified destination origin bound to this client instance without transferring session authority until the reviewer commits the handoff.",
      inputSchema: {
        invitationId: z.string().min(1),
        invitationToken: z.string().min(1).describe("One-time transfer invitation secret issued by the session owner/reviewer."),
        workerIdentity: z.object({
          harness: z.string().trim().min(1).max(120),
          provider: z.string().trim().min(1).max(120).optional(),
          model: z.string().trim().min(1).max(200),
          agentId: z.string().trim().min(1).max(160).optional(),
        }).optional(),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        invitationId: z.string(),
        workSessionId: z.string(),
        workspaceSessionId: z.string(),
        originId: z.string(),
        originGeneration: z.number().int(),
        identityAssurance: z.string(),
        authorLabel: z.string(),
        status: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ invitationId, invitationToken, workerIdentity }) => {
      if (config.connectionContext?.participantAuthError) {
        return forbidden(config.principalRole, "accept_origin_transfer_invitation");
      }
      if (!isWorkerOrClient(config.principalRole) || config.principalRole === "worker") {
        return forbidden(config.principalRole, "accept_origin_transfer_invitation");
      }
      if (!config.db) {
        return { content: [{ type: "text" as const, text: "Origin store unavailable." }], isError: true };
      }
      const principalId = livePrincipalId(config) ?? config.principalId;
      if (!principalId) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: "principal_required: Authenticated principal is required to accept a transfer invitation." }],
          structuredContent: { ok: false, code: "principal_required" },
          isError: true,
        });
      }
      const originStore = createMcpOriginStore(config.db);
      const accepted = originStore.acceptTransferInvitation({
        invitationId,
        invitationToken,
        authenticatedPrincipalId: principalId,
        ownerContextId: liveOwnerContextId(config),
        connectorInstanceId: resolveLiveConnectorInstanceId(config),
        declaredIdentity: workerIdentity,
      });
      if (!accepted.ok) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `${accepted.code}: ${accepted.message}` }],
          structuredContent: { ok: false, code: accepted.code, error: accepted.message },
          isError: true,
        });
      }
      config.eventStore.appendEvent({
        type: "origin.transfer_invitation.accepted",
        sessionId: accepted.invitation.workSessionId,
        payload: {
          invitationId: accepted.invitation.id,
          originId: accepted.origin.id,
          originGeneration: accepted.origin.bindingGeneration,
          acceptedPrincipalId: principalId,
        },
      });
      return {
        content: [{
          type: "text" as const,
          text: `Accepted transfer invitation ${accepted.invitation.id} for work session ${accepted.invitation.workSessionId}. Verified destination origin ${accepted.origin.id} (gen ${accepted.origin.bindingGeneration}) is ready for reviewer handoff commit.`,
        }],
        structuredContent: {
          invitationId: accepted.invitation.id,
          workSessionId: accepted.invitation.workSessionId,
          workspaceSessionId: accepted.invitation.workspaceSessionId,
          originId: accepted.origin.id,
          originGeneration: accepted.origin.bindingGeneration,
          identityAssurance: accepted.origin.identityAssurance,
          authorLabel: formatSafeAuthorLabel(accepted.origin),
          status: accepted.invitation.status,
        },
        ...(accepted.resumeToken ? {
          _meta: {
            hostOriginCredential: {
              originId: accepted.origin.id,
              bindingGeneration: accepted.origin.bindingGeneration,
              resumeToken: accepted.resumeToken,
            },
          },
        } : {}),
      };
    },
  );

  // 5. redeem_origin_credential (authenticated client host redeems one-time rebind exchange handle)
  registerMutationAppTool(
    server,
    "redeem_origin_credential",
    {
      title: "Redeem origin credential exchange",
      description: "Authenticated MCP client host redeems a one-time owner-issued credential exchange handle produced by rebind_client_origin, obtaining a fresh host-held resume credential directly on its own channel and (for replace_instance) binding this transport's connector instance.",
      inputSchema: {
        exchangeId: z.string().min(1),
        exchangeToken: z.string().min(1),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        exchangeId: z.string(),
        originId: z.string(),
        workSessionId: z.string(),
        bindingGeneration: z.number().int(),
        identityAssurance: z.string(),
        status: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ exchangeId, exchangeToken }) => {
      if (config.connectionContext?.participantAuthError) {
        return forbidden(config.principalRole, "redeem_origin_credential");
      }
      if (!isWorkerOrClient(config.principalRole) || config.principalRole === "worker") {
        return forbidden(config.principalRole, "redeem_origin_credential");
      }
      if (!config.db) {
        return { content: [{ type: "text" as const, text: "Origin store unavailable." }], isError: true };
      }
      const principalId = livePrincipalId(config) ?? config.principalId;
      if (!principalId) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: "principal_required: Authenticated principal is required to redeem a credential exchange." }],
          structuredContent: { ok: false, code: "principal_required" },
          isError: true,
        });
      }
      const originStore = createMcpOriginStore(config.db);
      const redeemed = originStore.redeemCredentialExchange({
        exchangeId,
        exchangeToken,
        authenticatedPrincipalId: principalId,
        connectorInstanceId: resolveLiveConnectorInstanceId(config),
      });
      if (!redeemed.ok) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `${redeemed.code}: ${redeemed.message}` }],
          structuredContent: { ok: false, code: redeemed.code, error: redeemed.message },
          isError: true,
        });
      }
      config.eventStore.appendEvent({
        type: "origin.credential_exchange.redeemed",
        sessionId: redeemed.origin.workSessionId,
        payload: {
          exchangeId: redeemed.exchange.id,
          originId: redeemed.origin.id,
          bindingGeneration: redeemed.origin.bindingGeneration,
        },
      });
      return {
        content: [{
          type: "text" as const,
          text: `Redeemed credential exchange ${redeemed.exchange.id} for origin ${redeemed.origin.id} (gen ${redeemed.origin.bindingGeneration}).`,
        }],
        structuredContent: {
          exchangeId: redeemed.exchange.id,
          originId: redeemed.origin.id,
          workSessionId: redeemed.origin.workSessionId,
          bindingGeneration: redeemed.origin.bindingGeneration,
          identityAssurance: redeemed.origin.identityAssurance,
          status: redeemed.exchange.status,
        },
        _meta: {
          hostOriginCredential: {
            originId: redeemed.origin.id,
            bindingGeneration: redeemed.origin.bindingGeneration,
            resumeToken: redeemed.resumeToken,
          },
        },
      };
    },
  );

  // Owner-only: issue a one-time transfer invitation for a verified alternate MCP client B.
  registerMutationAppTool(
    server,
    "create_origin_transfer_invitation",
    {
      title: "Create origin transfer invitation",
      description: "Owner/reviewer-only transfer preparation: issue a time-bounded, one-time transfer invitation bound to the current active origin and generation so an authenticated alternate MCP client can accept and register a verified destination origin before provide_review_feedback commits the handoff.",
      inputSchema: {
        workSessionId: z.string().min(1),
        expectedSourceGeneration: z.number().int().min(1),
        reason: z.string().trim().min(1).max(500).optional(),
        ttlMs: z.number().int().min(30_000).max(3_600_000).optional(),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        invitationId: z.string(),
        workSessionId: z.string(),
        fromOriginId: z.string(),
        fromOriginGeneration: z.number().int(),
        expiresAt: z.string(),
        status: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, expectedSourceGeneration, reason, ttlMs }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "create_origin_transfer_invitation");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      if (!config.db) return { content: [{ type: "text" as const, text: "Database unavailable." }], isError: true };
      const session = config.workSessions.get(workSessionId);
      if (!session) return { content: [{ type: "text" as const, text: `Session ${workSessionId} not found.` }], isError: true };
      const originStore = createMcpOriginStore(config.db);
      const sourceOriginId = session.activeOriginId ?? session.authorOriginId;
      const sourceOrigin = sourceOriginId ? originStore.getOrigin(sourceOriginId) : undefined;
      if (!sourceOrigin || sourceOrigin.status !== "active") {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `origin_unavailable: Work session ${workSessionId} has no active MCP origin to transfer from.` }],
          isError: true,
        });
      }
      if (sourceOrigin.bindingGeneration !== expectedSourceGeneration) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `generation_conflict: Expected source generation ${expectedSourceGeneration}, current is ${sourceOrigin.bindingGeneration}.` }],
          isError: true,
        });
      }
      const actor = livePrincipalId(config) ?? config.principalId ?? "reviewer";
      const created = originStore.createTransferInvitation({
        workSessionId,
        workspaceSessionId: session.workspaceSessionId,
        fromOriginId: sourceOrigin.id,
        fromOriginGeneration: sourceOrigin.bindingGeneration,
        createdByPrincipalId: actor,
        reason,
        ttlMs,
      });
      config.eventStore.appendEvent({
        type: "origin.transfer_invitation.created",
        sessionId: workSessionId,
        payload: {
          invitationId: created.invitation.id,
          fromOriginId: sourceOrigin.id,
          fromOriginGeneration: sourceOrigin.bindingGeneration,
          expiresAt: created.invitation.expiresAt,
          reason,
          actorPrincipalId: actor,
        },
      });
      return {
        content: [{
          type: "text" as const,
          text: `Created transfer invitation ${created.invitation.id} for session ${workSessionId} (expires ${created.invitation.expiresAt}). Deliver the one-time invitation token to the destination client via host channel.`,
        }],
        structuredContent: {
          invitationId: created.invitation.id,
          workSessionId,
          fromOriginId: sourceOrigin.id,
          fromOriginGeneration: sourceOrigin.bindingGeneration,
          expiresAt: created.invitation.expiresAt,
          status: created.invitation.status,
        },
        _meta: {
          hostTransferInvitation: {
            invitationId: created.invitation.id,
            invitationToken: created.invitationToken,
            expiresAt: created.invitation.expiresAt,
          },
        },
      };
    },
  );

  registerMutationAppTool(
    server,
    "rebind_client_origin",
    {
      title: "Rebind client origin",
      description: "Owner/reviewer-only atomic recovery action: rotate an MCP client origin's binding generation (mode='refresh_credential' keeps connector binding while rotating tokens; mode='replace_instance' invalidates the old connector instance too), atomically retargeting session/continuations/inbox and issuing a one-time credential exchange handle for the client host.",
      inputSchema: {
        workSessionId: z.string().min(1),
        originId: z.string().min(1),
        expectedGeneration: z.number().int().min(1),
        mode: z.enum(["refresh_credential", "replace_instance"]).optional().default("refresh_credential"),
        reason: z.string().trim().min(1).max(500),
        newConnectorInstanceId: z.string().trim().min(1).max(200).optional(),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        originId: z.string(),
        workSessionId: z.string(),
        bindingGeneration: z.number().int(),
        mode: z.enum(["refresh_credential", "replace_instance"]),
        status: z.string(),
        authorLabel: z.string(),
        exchangeId: z.string(),
        exchangeExpiresAt: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, originId, expectedGeneration, mode, reason, newConnectorInstanceId }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "rebind_client_origin");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      if (!config.db) return { content: [{ type: "text" as const, text: "Database unavailable." }], isError: true };
      const originStore = createMcpOriginStore(config.db);
      const existing = originStore.getOrigin(originId);
      if (!existing || existing.workSessionId !== workSessionId) {
        return { content: [{ type: "text" as const, text: `Origin ${originId} not found on work session ${workSessionId}.` }], isError: true };
      }
      const actor = livePrincipalId(config) ?? config.principalId ?? "reviewer";
      const rebound = originStore.rebindOrigin({
        originId,
        expectedGeneration,
        mode,
        newConnectorInstanceId,
        reason,
        createdByPrincipalId: actor,
      });
      if (!rebound.ok) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `${rebound.code}: ${rebound.message}` }],
          isError: true,
        });
      }
      config.eventStore.appendEvent({
        type: "origin.rebound",
        sessionId: workSessionId,
        payload: {
          originId: rebound.origin.id,
          previousGeneration: expectedGeneration,
          bindingGeneration: rebound.origin.bindingGeneration,
          mode: rebound.mode,
          exchangeId: rebound.exchangeId,
          reason,
          actorPrincipalId: actor,
        },
      });
      return {
        content: [{
          type: "text" as const,
          text: `Rebound origin ${rebound.origin.id} (${rebound.mode}) to generation ${rebound.origin.bindingGeneration}. One-time credential exchange ${rebound.exchangeId} expires ${rebound.exchangeExpiresAt}.`,
        }],
        structuredContent: {
          originId: rebound.origin.id,
          workSessionId: rebound.origin.workSessionId,
          bindingGeneration: rebound.origin.bindingGeneration,
          mode: rebound.mode,
          status: rebound.origin.status,
          authorLabel: formatSafeAuthorLabel(rebound.origin),
          exchangeId: rebound.exchangeId,
          exchangeExpiresAt: rebound.exchangeExpiresAt,
        },
        _meta: {
          // Corrective Review 95884e88 Item 5: For `replace_instance`, return
          // ONLY the short-lived one-time redemption exchange handle (never a
          // duplicate live resume credential alongside the exchange). Only
          // `redeem_origin_credential` delivers the final resumeToken to the
          // redeeming instance. For `refresh_credential`, return the rotated
          // credential plus the exchange handle.
          ...(rebound.mode === "replace_instance"
            ? {
                hostCredentialExchange: {
                  originId: rebound.origin.id,
                  bindingGeneration: rebound.origin.bindingGeneration,
                  exchangeId: rebound.exchangeId,
                  exchangeToken: rebound.exchangeToken,
                  exchangeExpiresAt: rebound.exchangeExpiresAt,
                },
                hostOriginCredential: {
                  originId: rebound.origin.id,
                  bindingGeneration: rebound.origin.bindingGeneration,
                  exchangeId: rebound.exchangeId,
                  exchangeToken: rebound.exchangeToken,
                  exchangeExpiresAt: rebound.exchangeExpiresAt,
                },
              }
            : {
                hostOriginCredential: {
                  originId: rebound.origin.id,
                  bindingGeneration: rebound.origin.bindingGeneration,
                  resumeToken: rebound.resumeToken,
                  exchangeId: rebound.exchangeId,
                  exchangeToken: rebound.exchangeToken,
                  exchangeExpiresAt: rebound.exchangeExpiresAt,
                },
              }),
        },
      };
    },
  );

  // Corrective Review D: Redrive repairs ONLY the current authorized destination
  // for an exact continuation & expected origin generation. Destination changes
  // MUST go through the explicit transfer invitation + feedback handoff workflow.
  registerMutationAppTool(
    server,
    "redrive_origin_delivery",
    {
      title: "Redrive origin delivery",
      description: "Owner/reviewer-only repair action: reconcile or redrive a missing MCP origin return delivery for the CURRENT authorized destination of one exact continuation. Never changes destination origin (use create_origin_transfer_invitation + provide_review_feedback handoff for reassignment).",
      inputSchema: {
        workSessionId: z.string().min(1),
        continuationId: z.string().min(1).describe("Exact pending/claimed mcp_origin continuation ID to repair."),
        expectedOriginGeneration: z.number().int().min(1).describe("Expected current binding generation of the authorized destination origin."),
        reason: z.string().trim().min(1).max(500),
        clientMutationId: z.string().min(1).max(200).describe("Required idempotency key for operator repair."),
      },
      outputSchema: {
        workSessionId: z.string(),
        continuationId: z.string(),
        destinationOriginId: z.string(),
        destinationGeneration: z.number().int(),
        repaired: z.number().int(),
        redrivenDeliveryIds: z.array(z.string()),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, continuationId, expectedOriginGeneration, reason }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "redrive_origin_delivery");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      if (!config.db) return { content: [{ type: "text" as const, text: "Database unavailable." }], isError: true };
      const inbox = createOriginReturnInboxStore(config.db);
      const originStore = createMcpOriginStore(config.db);
      const session = config.workSessions.get(workSessionId);
      if (!session) return { content: [{ type: "text" as const, text: `Session ${workSessionId} not found.` }], isError: true };

      if (inbox.hasUnresolvedMigrationConflict(workSessionId)) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `migration_conflict_blocked: Work session ${workSessionId} has unresolved duplicate-continuation migration conflicts; reconcile them before redriving.` }],
          isError: true,
        });
      }

      const cont = config.continuationManager.get(continuationId);
      if (!cont || cont.sessionId !== workSessionId) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `continuation_not_found: Continuation ${continuationId} does not belong to work session ${workSessionId}.` }],
          isError: true,
        });
      }
      if (cont.targetKind !== "mcp_origin") {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `invalid_redrive_target: Continuation ${continuationId} has targetKind=${cont.targetKind ?? "unknown"}; redrive_origin_delivery repairs mcp_origin deliveries only.` }],
          isError: true,
        });
      }
      if (cont.status !== "pending" && cont.status !== "claimed") {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `continuation_not_actionable: Continuation ${continuationId} is ${cont.status}.` }],
          isError: true,
        });
      }

      const destOriginId = cont.targetOriginId ?? session.activeOriginId ?? session.authorOriginId;
      const destOrigin = destOriginId ? originStore.getOrigin(destOriginId) : undefined;
      if (!destOrigin || destOrigin.status !== "active") {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `destination_origin_unavailable: Current authorized destination origin ${destOriginId ?? "none"} is missing or not active.` }],
          isError: true,
        });
      }
      if (destOrigin.bindingGeneration !== expectedOriginGeneration) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `generation_conflict: Expected destination origin generation ${expectedOriginGeneration}, current is ${destOrigin.bindingGeneration}.` }],
          isError: true,
        });
      }

      // Scoped reconciliation strictly for this single workSessionId!
      const rec = inbox.reconcileActionableContinuations({ workSessionId });
      const activeDelivery = inbox.getActiveForContinuation(continuationId);
      const redrivenDeliveryIds = activeDelivery ? [activeDelivery.id] : [];

      config.eventStore.appendEvent({
        type: "origin.delivery.redriven",
        sessionId: workSessionId,
        payload: {
          workSessionId,
          continuationId,
          destinationOriginId: destOrigin.id,
          destinationGeneration: destOrigin.bindingGeneration,
          reason,
          repaired: rec.repaired,
          redrivenDeliveryIds,
          actorPrincipalId: livePrincipalId(config) ?? config.principalId ?? "reviewer",
        },
      });
      return {
        content: [{ type: "text" as const, text: `Repaired origin delivery for continuation ${continuationId} on current destination ${destOrigin.id} (gen ${destOrigin.bindingGeneration}): ${redrivenDeliveryIds.length} active delivery item(s).` }],
        structuredContent: {
          workSessionId,
          continuationId,
          destinationOriginId: destOrigin.id,
          destinationGeneration: destOrigin.bindingGeneration,
          repaired: rec.repaired,
          redrivenDeliveryIds,
        },
      };
    },
  );

  // Corrective Review G #3: Scope return inbox metrics to the caller's authorized
  // workspaces unless explicit globalRecoveryCapability is granted.
  registerAppTool(
    server,
    "get_return_inbox_metrics",
    {
      title: "Get return inbox metrics",
      description: "Owner/reviewer-only observability projection scoped to the caller's authorized workspaces (or global when globalRecoveryCapability is authorized). Tracks unclaimed correction age, expired claims, unavailable origins, delivery retries, unexpected ACP fallbacks, terminal work with live obligations, and pending work without a delivery.",
      inputSchema: {
        workspaceId: z.string().min(1).optional().describe("Optional workspace filter; must be authorized for this reviewer."),
      },
      outputSchema: {
        oldestUnclaimedCorrectionAgeMs: z.number().nullable(),
        unclaimedCorrectionCount: z.number().int(),
        expiredClaimCount: z.number().int(),
        unavailableOriginCount: z.number().int(),
        deliveryRetryCount: z.number().int(),
        unexpectedAcpFallbackCount: z.number().int(),
        terminalWithLiveObligationCount: z.number().int(),
        pendingWithoutDeliveryCount: z.number().int(),
        quarantinedCount: z.number().int(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "get_return_inbox_metrics");
      if (config.connectionContext) {
        const denied = reviewerAuthorityDenial(config);
        if (denied) return denied;
      }
      if (!config.db) return { content: [{ type: "text" as const, text: "Database unavailable." }], isError: true };

      const hasGlobalRecovery = config.connectionContext?.globalRecoveryCapability === true;
      let scopedWorkspaceIds: string[] | undefined;
      if (hasGlobalRecovery) {
        scopedWorkspaceIds = workspaceId ? [workspaceId] : undefined;
      } else {
        const owner = liveOwnerContextId(config);
        const principal = livePrincipalId(config);
        if (config.connectionContext && !owner && !principal) {
          return forbidden(config.principalRole, "get_return_inbox_metrics");
        }
        // Derive the exact set of workspaces this reviewer owns/is authorized for.
        const surface = config.workSessions.getWorkspaceSessionSurface(workspaceId, 500, "all", undefined, owner, principal);
        scopedWorkspaceIds = [...new Set(surface.map((s) => s.workspaceSessionId))];
        if (workspaceId && !scopedWorkspaceIds.includes(workspaceId)) {
          // Caller requested a specific workspace they have no authorized sessions on;
          // return scoped empty metrics instead of leaking global counts.
          scopedWorkspaceIds = [];
        }
      }

      const metrics = createOriginReturnInboxStore(config.db).getMetrics({
        ...(scopedWorkspaceIds !== undefined ? { workspaceSessionIds: scopedWorkspaceIds } : {}),
      });
      return {
        content: [{
          type: "text" as const,
          text: `Return inbox: ${metrics.unclaimedCorrectionCount} unclaimed, ${metrics.expiredClaimCount} expired claims, ${metrics.unavailableOriginCount} unavailable origins, ${metrics.unexpectedAcpFallbackCount} unexpected ACP fallbacks, ${metrics.pendingWithoutDeliveryCount} pending without delivery.`,
        }],
        structuredContent: metrics as unknown as Record<string, unknown>,
      };
    },
  );

  // Corrective Review 95884e88 Item 2: Owner-only inspection of quarantined
  // duplicate-continuation migration conflicts.
  registerAppTool(
    server,
    "list_migration_conflicts",
    {
      title: "List migration conflicts",
      description: "Owner/reviewer-only inspection of quarantined duplicate-continuation migration conflict groups, including every preserved continuation ID, status, outbox/attempt reference, and expected groupFingerprint required by owner_reconcile_migration_conflict.",
      inputSchema: {
        workSessionId: z.string().min(1).optional(),
        reviewId: z.string().min(1).optional(),
        includeResolved: z.boolean().optional().default(false),
      },
      outputSchema: {
        groups: z.array(z.object({
          workSessionId: z.string(),
          reviewId: z.string(),
          groupFingerprint: z.string(),
          unresolvedCount: z.number().int(),
          rows: z.array(z.object({
            id: z.string(),
            reviewId: z.string(),
            continuationId: z.string(),
            sessionId: z.string(),
            originalStatus: z.string(),
            resultingSubmissionId: z.string().optional(),
            hasOutboxRef: z.boolean(),
            hasDispatchAttemptRef: z.boolean(),
            conflictReason: z.string(),
            disposition: z.string(),
            createdAt: z.string(),
            resolvedAt: z.string().optional(),
            resolvedBy: z.string().optional(),
          })),
        })),
        count: z.number().int(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ workSessionId, reviewId, includeResolved }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "list_migration_conflicts");
      if (config.connectionContext) {
        const denied = reviewerAuthorityDenial(config);
        if (denied) return denied;
      }
      if (workSessionId) {
        const access = requireWorkSessionMutation(config, workSessionId);
        if (access) return access;
      } else if (config.connectionContext && !config.connectionContext.globalRecoveryCapability) {
        return {
          content: [{ type: "text" as const, text: "Forbidden: listing migration conflicts across all workspaces requires global recovery authority; specify workSessionId." }],
          isError: true,
        };
      }
      if (!config.db) return { content: [{ type: "text" as const, text: "Database unavailable." }], isError: true };
      const groups = listMigrationConflictGroups(config.db, { workSessionId, reviewId, includeResolved });
      return {
        content: [{
          type: "text" as const,
          text: groups.length === 0
            ? "No migration conflict groups found."
            : `${groups.length} migration conflict group(s) found. Call owner_reconcile_migration_conflict with expectedGroupFingerprint and evidenceRefs to resolve.`,
        }],
        structuredContent: { groups, count: groups.length },
      };
    },
  );

  // Corrective Review 95884e88 Item 2: Owner-only atomic disposition for
  // quarantined duplicate-continuation migration conflicts (matches the exact
  // `owner_reconcile_migration_conflict` action advertised in get_work_result).
  registerMutationAppTool(
    server,
    "owner_reconcile_migration_conflict",
    {
      title: "Reconcile migration conflict",
      description: "Owner/reviewer-only atomic disposition for a quarantined duplicate-continuation migration conflict group. Requires expectedGroupFingerprint (from list_migration_conflicts), explicit disposition (keep_one | linked_replacement_verified | authorized_closure), evidenceRefs, reason, and clientMutationId. Preserves all historical continuation IDs, restores only the verified winner delivery/outbox, and settles losing obligations atomically.",
      inputSchema: {
        workSessionId: z.string().min(1),
        reviewId: z.string().min(1),
        expectedGroupFingerprint: z.string().min(1),
        disposition: z.enum(["keep_one", "linked_replacement_verified", "authorized_closure"]),
        winnerContinuationId: z.string().min(1).optional(),
        verifiedSubmissionId: z.string().min(1).optional(),
        evidenceRefs: z.array(z.string().min(1)).min(1),
        reason: z.string().trim().min(1).max(500),
        clientMutationId: z.string().min(1).max(200),
      },
      outputSchema: {
        workSessionId: z.string(),
        reviewId: z.string(),
        disposition: z.enum(["keep_one", "linked_replacement_verified", "authorized_closure"]),
        preservedContinuationIds: z.array(z.string()),
        winnerContinuationId: z.string().optional(),
        settledContinuationIds: z.array(z.string()),
        restoredDeliveryId: z.string().optional(),
        restoredOutboxCount: z.number().int(),
        settledOutboxCount: z.number().int(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, reviewId, expectedGroupFingerprint, disposition, winnerContinuationId, verifiedSubmissionId, evidenceRefs, reason }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "owner_reconcile_migration_conflict");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      if (!config.db) return { content: [{ type: "text" as const, text: "Database unavailable." }], isError: true };
      const actor = livePrincipalId(config) ?? config.principalId ?? "reviewer";
      const res = reconcileMigrationConflictGroup(config.db, {
        workSessionId,
        reviewId,
        expectedGroupFingerprint,
        disposition,
        winnerContinuationId,
        verifiedSubmissionId,
        evidenceRefs,
        reason,
        actorPrincipalId: actor,
      });
      if (!res.ok) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `${res.code}: ${res.message}` }],
          structuredContent: { ok: false, code: res.code, error: res.message },
          isError: true,
        });
      }
      config.eventStore.appendEvent({
        type: "migration.conflict.reconciled",
        sessionId: workSessionId,
        payload: {
          workSessionId,
          reviewId,
          disposition,
          preservedContinuationIds: res.preservedContinuationIds,
          ...(res.winnerContinuationId ? { winnerContinuationId: res.winnerContinuationId } : {}),
          settledContinuationIds: res.settledContinuationIds,
          ...(res.restoredDeliveryId ? { restoredDeliveryId: res.restoredDeliveryId } : {}),
          evidenceRefs,
          reason,
          actorPrincipalId: actor,
        },
      });
      return {
        content: [{
          type: "text" as const,
          text: `Reconciled migration conflict group "${reviewId}" on ${workSessionId} (${disposition}); preserved ${res.preservedContinuationIds.length} historical ID(s).`,
        }],
        structuredContent: {
          workSessionId: res.workSessionId,
          reviewId: res.reviewId,
          disposition: res.disposition,
          preservedContinuationIds: res.preservedContinuationIds,
          ...(res.winnerContinuationId ? { winnerContinuationId: res.winnerContinuationId } : {}),
          settledContinuationIds: res.settledContinuationIds,
          ...(res.restoredDeliveryId ? { restoredDeliveryId: res.restoredDeliveryId } : {}),
          restoredOutboxCount: res.restoredOutboxCount,
          settledOutboxCount: res.settledOutboxCount,
        },
      };
    },
  );

  // Corrective Review 95884e88 Item 4: Explicit abort for a parked
  // `quiescing_source` transfer intent ONLY before destination activation.
  registerMutationAppTool(
    server,
    "abort_origin_transfer_intent",
    {
      title: "Abort parked origin transfer intent",
      description: "Owner/reviewer-only action: explicitly abort a parked `quiescing_source` MCP origin transfer intent BEFORE destination activation, unfreezing the source origin if it has not been transferred.",
      inputSchema: {
        workSessionId: z.string().min(1),
        transferId: z.string().min(1),
        reason: z.string().trim().min(1).max(500),
        clientMutationId: z.string().min(1).max(200),
      },
      outputSchema: {
        transferId: z.string(),
        workSessionId: z.string(),
        state: z.literal("aborted"),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, transferId, reason }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "abort_origin_transfer_intent");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      if (!config.db) return { content: [{ type: "text" as const, text: "Database unavailable." }], isError: true };
      const nowIso = new Date().toISOString();
      const updated = config.db.sqlite.prepare(`
        update origin_transfer_intents
           set state = 'aborted', updated_at = ?
         where id = ? and work_session_id = ? and state = 'quiescing_source'
      `).run(nowIso, transferId, workSessionId);
      if (updated.changes !== 1) {
        return retryableMutationValidationResult({
          content: [{ type: "text" as const, text: `transfer_intent_not_abortable: Transfer intent ${transferId} is not in quiescing_source state on session ${workSessionId}.` }],
          structuredContent: { ok: false, code: "transfer_intent_not_abortable" },
          isError: true,
        });
      }
      config.eventStore.appendEvent({
        type: "session.handoff.state",
        sessionId: workSessionId,
        payload: {
          transferId,
          state: "aborted",
          detail: `Transfer intent aborted by reviewer before destination activation; source origin unfrozen: ${reason}`,
        },
      });
      return {
        content: [{ type: "text" as const, text: `Aborted parked transfer intent ${transferId} on session ${workSessionId}.` }],
        structuredContent: { transferId, workSessionId, state: "aborted" as const },
      };
    },
  );
}
