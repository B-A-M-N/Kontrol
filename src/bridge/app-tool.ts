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
  handler: (input: any) => Promise<unknown> | unknown,
): void {
  registerAppTool(server, name as any, definition as any, (async (input: any) => {
    const autoDenied = assertWebUiAutomationMutationAllowed(config, name);
    if (autoDenied) return autoDenied;
    const { clientMutationId, ...request } = input as { clientMutationId?: string } & Record<string, unknown>;
    return runWithMutationReceipt({
      store: config.mutationReceipts,
      principalId: [mutationPrincipalId(config.principalId, config.principalRole), liveOwnerContextId(config)].filter(Boolean).join("|owner:"),
      operation: name,
      clientMutationId,
      request,
      execute: async () => {
        try {
          return await handler(input);
        } catch (error) {
          return {
            content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
            isError: true as const,
          };
        }
      },
    });
  }) as any);
}
