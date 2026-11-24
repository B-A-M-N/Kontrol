/**
 * Mutation wrapper around registerAppTool (idempotency receipts)
 *
 * Extracted verbatim from the original acp-bridge.ts god module (P0 refactor):
 * this capability module owns one semantic slice of the reviewer/worker
 * control-plane API and receives the same typed BridgeConfig context.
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
} from "../review-browser/turn-authority.js";
import type { DurableTurnEnvelope } from "../review-browser/turn-authority.js";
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
    const deliveryId = typeof input?.deliveryId === "string" ? input.deliveryId : undefined;
    const authenticatedPrincipalId = config.connectionContext?.authenticatedPrincipalId;
    const deliveryScopedTool =
      name === "provide_review_feedback"
      || name === "resolve_agent_message"
      || name === "submit_supervisor_decision"
      || name === "acknowledge_human_approval_notice";
    const deliveryScopedClient = deliveryScopedTool
      && config.principalRole === "client"
      && typeof input?.settlementCapability === "string"
      && Boolean(deliveryId && authenticatedPrincipalId);
    let deliveryAuthority: { kind: "delivery_scoped_webui"; principalId: string; deliveryId: string; envelope: DurableTurnEnvelope } | undefined;
    if (deliveryScopedClient) {
      let authorization;
      if (name === "provide_review_feedback") {
        if (!config.db || typeof input.sessionId !== "string" || typeof input.submissionId !== "string"
          || typeof input.reviewEpoch !== "number" || typeof input.diffSha256 !== "string"
          || typeof input.handoffId !== "string" || typeof input.routeEpoch !== "number") {
          return {
            content: [{ type: "text" as const, text: "Delivery-scoped feedback requires the exact session, submission, review epoch, diff hash, handoff, route epoch, and settlement capability." }],
            isError: true as const,
          };
        }
        authorization = authorizeWebUiClientDelivery({
          database: config.db,
          deliveryId,
          settlementCapability: input.settlementCapability,
          authenticatedPrincipalId,
          workSessionId: input.sessionId,
          submissionId: input.submissionId,
          reviewEpoch: input.reviewEpoch,
          diffSha256: input.diffSha256,
          handoffId: input.handoffId,
          routeEpoch: input.routeEpoch,
          allowAlreadySettled: true,
        });
      } else if (name === "resolve_agent_message") {
        if (!config.db || typeof input.sessionId !== "string" || typeof input.messageId !== "string") {
          return {
            content: [{ type: "text" as const, text: "Delivery-scoped agent message settlement requires exact sessionId, messageId, deliveryId, and settlementCapability." }],
            isError: true as const,
          };
        }
        authorization = authorizeWebUiClientAgentMessageDelivery({
          database: config.db,
          deliveryId,
          settlementCapability: input.settlementCapability,
          authenticatedPrincipalId,
          workSessionId: input.sessionId,
          messageId: input.messageId,
          routeEpoch: typeof input.routeEpoch === "number" ? input.routeEpoch : undefined,
          allowAlreadySettled: true,
        });
      } else if (name === "acknowledge_human_approval_notice") {
        if (!config.db || typeof input.approvalId !== "string") {
          return {
            content: [{ type: "text" as const, text: "Delivery-scoped approval-notice acknowledgement requires exact approvalId, deliveryId, and settlementCapability." }],
            isError: true as const,
          };
        }
        authorization = authorizeWebUiClientApprovalNoticeDelivery({
          database: config.db,
          deliveryId,
          settlementCapability: input.settlementCapability,
          authenticatedPrincipalId,
          approvalId: input.approvalId,
          allowAlreadySettled: true,
        });
      } else {
        if (!config.db || typeof input.decisionId !== "string") {
          return {
            content: [{ type: "text" as const, text: "Delivery-scoped supervisor settlement requires exact decisionId, deliveryId, and settlementCapability." }],
            isError: true as const,
          };
        }
        const decisionRow = config.modelDecisions?.getById(input.decisionId);
        if (!decisionRow) {
          return {
            content: [{ type: "text" as const, text: `Supervisor decision ${input.decisionId} was not found.` }],
            isError: true as const,
          };
        }
        authorization = authorizeWebUiClientSupervisorDelivery({
          database: config.db,
          deliveryId,
          settlementCapability: input.settlementCapability,
          authenticatedPrincipalId,
          workSessionId: decisionRow.workSessionId,
          decisionId: decisionRow.id,
          routeEpoch: typeof input.routeEpoch === "number" ? input.routeEpoch : undefined,
          allowAlreadySettled: true,
        });
      }
      if (!authorization.ok) {
        return { content: [{ type: "text" as const, text: `Delivery authorization failed (${authorization.code}): ${authorization.message}` }], isError: true as const };
      }
      deliveryAuthority = {
        kind: "delivery_scoped_webui",
        principalId: authenticatedPrincipalId!,
        deliveryId: deliveryId!,
        envelope: authorization.envelope,
      };
    }
    return runWithMutationReceipt({
      store: config.mutationReceipts,
      principalId: deliveryScopedClient
        ? `authenticated-client:${authenticatedPrincipalId}`
        : [mutationPrincipalId(config.principalId, config.principalRole), liveOwnerContextId(config)].filter(Boolean).join("|owner:"),
      operation: name,
      // The same authenticated principal can safely retry a delivery after a
      // connector reconnect; changed verdict/content conflicts at this stable
      // per-delivery receipt key and can never create a second continuation.
      clientMutationId: deliveryScopedClient ? `delivery-settlement:${deliveryId}` : clientMutationId,
      request,
      execute: async () => {
        try {
          return await handler(input, deliveryAuthority);
        } catch (error) {
          // Uncertain exception (possibly after an authoritative commit): NEVER
          // mark retryable and NEVER abandon the durable mutation receipt.
          return {
            content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
            isError: true as const,
          };
        }
      },
    });
  }) as any);
}
