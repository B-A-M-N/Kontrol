/**
 * Mutation wrapper around registerAppTool (registration & orchestration).
 *
 * Delegates durable receipt storage/ownership to `src/mutation-receipts.ts`,
 * immutable settlement provenance & historical replay to
 * `src/review-browser/settlement-provenance.ts`, and protocol-specific crash
 * reconciliation to `src/bridge/settlement-reconciliation.ts`.
 */
import { mutationPrincipalId, runWithMutationReceipt } from "../mutation-receipts.js";
import type { BridgeConfig } from "./context.js";
import { isAutomatedWebUiReviewer } from "./context.js";
import { liveOwnerContextId } from "./shared.js";
import {
  authorizeWebUiClientAgentMessageDelivery,
  authorizeWebUiClientApprovalNoticeDelivery,
  authorizeWebUiClientDelivery,
  authorizeWebUiClientSupervisorDelivery,
  resolveDeliverySettlementAuthority,
} from "../review-browser/turn-authority.js";
import type { DurableTurnEnvelope } from "../review-browser/turn-authority.js";
import {
  authorizeHistoricalSettlementReplay,
  type SettlementOperationName,
} from "../review-browser/settlement-provenance.js";
import { reconcilePendingSettlement } from "./settlement-reconciliation.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";

/**
 * P0-1: Narrow mutation allowlist for automated WebUI reviewer connections.
 * Every other bridge mutation tool (mission control, supervisor admin, dispatch,
 * scheduling, browser admin, handoff, etc.) is fail-closed denied at this
 * central chokepoint.
 */
const WEBUI_AUTOMATION_MUTATION_ALLOWLIST = new Set([
  "submit_supervisor_decision",
  "resolve_agent_message",
  "provide_review_feedback",
  "acknowledge_human_approval_notice",
]);

function isSettlementOperation(name: string): name is SettlementOperationName {
  return WEBUI_AUTOMATION_MUTATION_ALLOWLIST.has(name);
}

/**
 * Central automated-WebUI mutation capability check (P0).
 * Called automatically by `registerMutationAppTool` and explicitly by any
 * raw `readOnlyHint: false` bridge tool registered via `registerAppTool`.
 */
export function assertWebUiAutomationMutationAllowed(
  config: Pick<BridgeConfig, "connectionContext">,
  toolName: string,
) {
  if (isAutomatedWebUiReviewer(config) && !WEBUI_AUTOMATION_MUTATION_ALLOWLIST.has(toolName)) {
    return {
      content: [{
        type: "text" as const,
        text: `Forbidden: automated WebUI reviewer is not authorized to invoke "${toolName}". Use the narrow settlement tool for this delivery.`,
      }],
      isError: true as const,
    };
  }
  return undefined;
}

function expectedReplayResourceId(name: SettlementOperationName, input: Record<string, unknown>): string | undefined {
  if (name === "provide_review_feedback") {
    return typeof input.handoffId === "string" ? input.handoffId : typeof input.submissionId === "string" ? input.submissionId : undefined;
  }
  if (name === "resolve_agent_message") return typeof input.messageId === "string" ? input.messageId : undefined;
  if (name === "submit_supervisor_decision") return typeof input.decisionId === "string" ? input.decisionId : undefined;
  return typeof input.approvalId === "string" ? input.approvalId : undefined;
}

export function registerMutationAppTool(
  server: McpServer,
  name: string,
  definition: unknown,
  config: BridgeConfig,
  handler: (input: any, authority?: { kind: "delivery_scoped_webui"; principalId: string; deliveryId: string; envelope: DurableTurnEnvelope }) => Promise<unknown> | unknown,
): void {
  registerAppTool(server, name as any, definition as any, (async (input: any) => {
    const autoDenied = assertWebUiAutomationMutationAllowed(config, name);
    if (autoDenied) return autoDenied;
    const { clientMutationId, ...request } = input as { clientMutationId?: string } & Record<string, unknown>;
    const deliveryId = typeof input?.deliveryId === "string" ? input.deliveryId.trim() : undefined;
    const authenticatedPrincipalId = config.connectionContext?.authenticatedPrincipalId;
    const authenticatedConnectorIdentity = config.connectionContext?.connectorIdentity;
    const settlementOp = isSettlementOperation(name) ? name : undefined;
    const deliveryRouteAuth = settlementOp && deliveryId && config.db
      ? resolveDeliverySettlementAuthority(config.db, deliveryId)
      : undefined;
    const isRouteDeliveryScoped = deliveryRouteAuth?.found === true
      && deliveryRouteAuth.settlementMode === "delivery_scoped_client";
    // P0.2: Select delivery-scoped settlement strictly from the persisted
    // immutable route settlementMode, NOT from transport role alone. An
    // authenticated reviewer-role connector (e.g. tunnel-reviewer) settling a
    // delivery_scoped_client route MUST satisfy capability + return-path
    // principal/connector checks rather than falling through to webui-reviewer
    // thread-owner validation.
    const deliveryScopedClient = Boolean(settlementOp)
      && Boolean(deliveryId)
      && (
        isRouteDeliveryScoped
        || (config.principalRole === "client" && typeof input?.settlementCapability === "string" && Boolean(authenticatedPrincipalId))
      );

    const effectiveDeliveryPrincipal = authenticatedPrincipalId ?? config.principalId;
    const receiptPrincipalId = deliveryScopedClient
      ? `authenticated-client:${effectiveDeliveryPrincipal ?? "anonymous"}`
      : [mutationPrincipalId(config.principalId, config.principalRole), liveOwnerContextId(config)].filter(Boolean).join("|owner:");
    const effectiveClientMutationId = deliveryScopedClient ? `delivery-settlement:${deliveryId}` : clientMutationId;

    // P0 #2 & P0 #3 (Historical Settlement Replay): separate immutable
    // historical result replay from active-route new-mutation authorization.
    // Capability requirements are derived strictly from persisted settlement
    // provenance inside `authorizeHistoricalSettlementReplay`, NEVER from
    // whether the caller chose to pass `settlementCapability`.
    if (settlementOp && deliveryId && config.db) {
      const effectiveReplayPrincipal =
        authenticatedPrincipalId ?? config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
      const replayCheck = authorizeHistoricalSettlementReplay({
        database: config.db,
        operation: settlementOp,
        deliveryId,
        authenticatedPrincipalId: effectiveReplayPrincipal,
        authenticatedConnectorIdentity,
        settlementCapability: typeof input?.settlementCapability === "string" ? input.settlementCapability : undefined,
        expectedResourceId: expectedReplayResourceId(settlementOp, input),
        expectedWorkSessionId: typeof input?.sessionId === "string" ? input.sessionId : undefined,
        expectedRouteEpoch: typeof input?.routeEpoch === "number" ? input.routeEpoch : undefined,
        requestInput: input,
      });
      if (replayCheck.ok) {
        if (config.mutationReceipts && effectiveClientMutationId) {
          const probe = config.mutationReceipts.begin({
            principalId: receiptPrincipalId,
            operation: name,
            clientMutationId: effectiveClientMutationId,
            request,
          });
          if (probe.kind === "pending" && probe.disposition === "abandoned_owner") {
            config.mutationReceipts.resolvePending({
              principalId: receiptPrincipalId,
              operation: name,
              clientMutationId: effectiveClientMutationId,
              request,
              expectedExecutionId: probe.ownerExecutionId ?? null,
              expectedRuntimeGenerationId: probe.ownerRuntimeGenerationId ?? null,
              outcome: "complete",
              result: replayCheck.commit.result,
            });
          } else if (probe.kind === "new") {
            try {
              config.mutationReceipts.complete({
                principalId: receiptPrincipalId,
                operation: name,
                clientMutationId: effectiveClientMutationId,
                request,
                result: replayCheck.commit.result,
                executionId: probe.ownership.executionId,
              });
            } catch {
              config.mutationReceipts.releaseExecution?.(probe.ownership.executionId);
            }
          }
        }
        return replayCheck.commit.result;
      }
      if (replayCheck.kind === "conflict") {
        return {
          content: [{ type: "text" as const, text: replayCheck.message }],
          isError: true as const,
        };
      }
      if (replayCheck.kind === "forbidden") {
        return {
          content: [{ type: "text" as const, text: `Delivery replay authorization failed (${replayCheck.code}): ${replayCheck.message}` }],
          isError: true as const,
        };
      }
    }

    let deliveryAuthority: { kind: "delivery_scoped_webui"; principalId: string; deliveryId: string; envelope: DurableTurnEnvelope } | undefined;
    if (deliveryScopedClient) {
      let authorization;
      if (name === "provide_review_feedback") {
        if (!config.db || typeof input.sessionId !== "string" || typeof input.submissionId !== "string"
          || typeof input.reviewEpoch !== "number" || typeof input.diffSha256 !== "string"
          || typeof input.handoffId !== "string" || typeof input.routeEpoch !== "number"
          || typeof input.settlementCapability !== "string") {
          return {
            content: [{ type: "text", text: "Delivery-scoped feedback requires the exact session, submission, review epoch, diff hash, handoff, route epoch, and settlement capability." }],
            isError: true as const,
          };
        }
        authorization = authorizeWebUiClientDelivery({
          database: config.db,
          deliveryId,
          settlementCapability: input.settlementCapability,
          authenticatedPrincipalId: effectiveDeliveryPrincipal,
          authenticatedConnectorIdentity,
          workSessionId: input.sessionId,
          submissionId: input.submissionId,
          reviewEpoch: input.reviewEpoch,
          diffSha256: input.diffSha256,
          handoffId: input.handoffId,
          routeEpoch: input.routeEpoch,
          allowAlreadySettled: true,
        });
      } else if (name === "resolve_agent_message") {
        if (!config.db || typeof input.sessionId !== "string" || typeof input.messageId !== "string"
          || typeof input.settlementCapability !== "string") {
          return {
            content: [{ type: "text", text: "Delivery-scoped agent message settlement requires exact sessionId, messageId, deliveryId, and settlementCapability." }],
            isError: true as const,
          };
        }
        authorization = authorizeWebUiClientAgentMessageDelivery({
          database: config.db,
          deliveryId,
          settlementCapability: input.settlementCapability,
          authenticatedPrincipalId: effectiveDeliveryPrincipal,
          authenticatedConnectorIdentity,
          workSessionId: input.sessionId,
          messageId: input.messageId,
          routeEpoch: typeof input.routeEpoch === "number" ? input.routeEpoch : undefined,
          allowAlreadySettled: true,
        });
      } else if (name === "acknowledge_human_approval_notice") {
        if (!config.db || typeof input.approvalId !== "string" || typeof input.settlementCapability !== "string") {
          return {
            content: [{ type: "text", text: "Delivery-scoped approval-notice acknowledgement requires exact approvalId, deliveryId, and settlementCapability." }],
            isError: true as const,
          };
        }
        authorization = authorizeWebUiClientApprovalNoticeDelivery({
          database: config.db,
          deliveryId,
          settlementCapability: input.settlementCapability,
          authenticatedPrincipalId: effectiveDeliveryPrincipal,
          authenticatedConnectorIdentity,
          approvalId: input.approvalId,
          allowAlreadySettled: true,
        });
      } else {
        if (!config.db || typeof input.decisionId !== "string" || typeof input.settlementCapability !== "string") {
          return {
            content: [{ type: "text", text: "Delivery-scoped supervisor settlement requires exact decisionId, deliveryId, and settlementCapability." }],
            isError: true as const,
          };
        }
        const decisionRow = config.modelDecisions?.getById(input.decisionId);
        if (!decisionRow) {
          return {
            content: [{ type: "text", text: `Supervisor decision ${input.decisionId} was not found.` }],
            isError: true as const,
          };
        }
        authorization = authorizeWebUiClientSupervisorDelivery({
          database: config.db,
          deliveryId,
          settlementCapability: input.settlementCapability,
          authenticatedPrincipalId: effectiveDeliveryPrincipal,
          authenticatedConnectorIdentity,
          workSessionId: decisionRow.workSessionId,
          decisionId: decisionRow.id,
          routeEpoch: typeof input.routeEpoch === "number" ? input.routeEpoch : undefined,
          allowAlreadySettled: true,
        });
      }
      if (!authorization.ok) {
        return { content: [{ type: "text", text: `Delivery authorization failed (${authorization.code}): ${authorization.message}` }], isError: true as const };
      }
      deliveryAuthority = {
        kind: "delivery_scoped_webui",
        principalId: effectiveDeliveryPrincipal!,
        deliveryId: deliveryId!,
        envelope: authorization.envelope,
      };
    }

    const effectiveSettlementPrincipal = deliveryScopedClient
      ? authenticatedPrincipalId!
      : (authenticatedPrincipalId ?? config.principalId ?? `role:${config.principalRole ?? "reviewer"}`);

    return runWithMutationReceipt({
      store: config.mutationReceipts,
      principalId: receiptPrincipalId,
      operation: name,
      clientMutationId: effectiveClientMutationId,
      request,
      ...(settlementOp && config.db ? {
        reconcilePending: () => reconcilePendingSettlement(config, settlementOp, input, effectiveSettlementPrincipal),
      } : {}),
      execute: async () => {
        try {
          return await handler(input, deliveryAuthority);
        } catch (error) {
          return {
            content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
            isError: true as const,
          };
        }
      },
    });
  }) as any);
}
