/**
 * Bridge tool registrar composition root: mounts each capability module onto
 * the MCP server with the shared typed BridgeConfig context. Replaces the
 * single 2,966-line registerBridgeTools closure of the original acp-bridge.ts
 * god module (P0 refactor).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "./context.js";
import { assertWebUiAutomationMutationAllowed } from "./app-tool.js";
import { registerSessionTools } from "./session-tools.js";
import { registerReviewProvenanceTools, registerReviewTools } from "./review-tools.js";
import { registerEventTools } from "./event-tools.js";
import { registerContinuationTools } from "./continuation-tools.js";
import { registerMissionTools } from "./mission-tools.js";
import { registerSupervisorAdminTools, registerWebUiSupervisorTools } from "./supervisor-tools.js";
import { registerDelegationTools } from "./delegation-tools.js";
import { registerMessageTools } from "./message-tools.js";
import { registerScheduleTools } from "./schedule-tools.js";
import { registerReplyTools } from "./reply-tools.js";
import { registerHandoffTools } from "./handoff-tools.js";
import { registerQualificationTools } from "./qualification-tools.js";
import { registerAgentTools } from "./agent-tools.js";
import { registerWorkResultTools } from "./work-result-tools.js";
import { registerWebUiProjectTools } from "./webui-project-tools.js";
import { registerParticipantTools } from "../participants/tools.js";
import { registerInvocationReviewerTools } from "./invocation-reviewer-tools.js";
import { registerOriginOperatorTools, registerOriginReturnTools } from "./origin-return-tools.js";

/**
 * Front slice: the ChatGPT-facing workflow (sessions, dispatch, messaging,
 * agent discovery, result intake, events, review). Registration order is the
 * tools/list order and capped hosts (ChatGPT, ~55 tools) keep the first
 * entries, so this slice registers BEFORE the workspace tools in
 * workspace-server.ts — that puts open_workspace (the first workspace tool)
 * and every critical workflow tool within the first 55. Guarded by
 * mcp-tool-surface-contract.test.ts (critical tools within 55).
 */
/**
 * P0: Central default-deny wrapper for every non-read-only bridge tool
 * (including raw `registerAppTool` registrations with `readOnlyHint: false`).
 * Automated WebUI reviewers may invoke ONLY the narrow settlement allowlist.
 */
function withWebUiAutomationGuard(server: McpServer, config: BridgeConfig): McpServer {
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "registerTool") {
        return (name: string, toolConfig: { annotations?: { readOnlyHint?: boolean } } | undefined, handler: (...args: unknown[]) => unknown) => {
          const isReadOnly = toolConfig?.annotations?.readOnlyHint === true;
          const wrappedHandler = isReadOnly
            ? handler
            : async (...args: unknown[]) => {
                const denied = assertWebUiAutomationMutationAllowed(config, name);
                if (denied) return denied;
                return handler(...args);
              };
          return (target.registerTool as (...args: unknown[]) => unknown).call(target, name, toolConfig, wrappedHandler);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function registerBridgeToolsFront(server: McpServer, config: BridgeConfig): void {
  const guarded = withWebUiAutomationGuard(server, config);
  registerSessionTools(guarded, config);
  registerDelegationTools(guarded, config);
  registerMessageTools(guarded, config);
  registerReplyTools(guarded, config);
  registerAgentTools(guarded, config);
  registerWorkResultTools(guarded, config);
  registerEventTools(guarded, config);
  registerReviewTools(guarded, config);
  registerOriginReturnTools(guarded, config);
  registerWebUiSupervisorTools(guarded, config);
}

/**
 * Back slice: continuation, missions, supervisor administration, scheduling, and handoff.
 * Intentionally kept on the full surface (after workspace tools, outside the capped ~55-tool
 * host window). Capped clients cannot inspect, verify, continue, or approve missions and are
 * prevented from admitting a missionContract via submit_to_coding_agent (mission_surface_incomplete).
 */
export function registerBridgeToolsBack(server: McpServer, config: BridgeConfig): void {
  const guarded = withWebUiAutomationGuard(server, config);
  registerContinuationTools(guarded, config);
  registerMissionTools(guarded, config);
  registerSupervisorAdminTools(guarded, config);
  registerScheduleTools(guarded, config);
  registerHandoffTools(guarded, config);
  registerQualificationTools(guarded, config);
  registerWebUiProjectTools(guarded, config);
  registerParticipantTools(guarded, config);
  registerInvocationReviewerTools(guarded, config);
  registerOriginOperatorTools(guarded, config);
  registerReviewProvenanceTools(guarded, config);
}

export function registerBridgeTools(server: McpServer, config: BridgeConfig): void {
  registerBridgeToolsFront(server, config);
  registerBridgeToolsBack(server, config);
}

  // Initial delegation has one model-facing path: discover_agents followed by
  // submit_to_coding_agent/call_acp_agent. Configured URL-specific route tools
  // were intentionally removed because they bypassed health selection and
  // made an unavailable peer look dispatchable. Continuation redelivery and
  // explicit handoff remain separate durable paths.

  // NOTE: the continuation dispatcher is started explicitly by the server
  // (via startContinuationDispatcher) so it can be omitted in tests.
