/**
 * Thin registration entrypoint composing the bounded review-handoff tool modules:
 *   - route-tools.ts (configure/pause/resume/status)
 *   - browser-tools.ts (reviewer browser profile/auth/conversation/recovery)
 *   - thread-tools.ts (thread activation/reattach/deliveries)
 *   - handoff-lifecycle-tools.ts (claim/renew/feedback/release/packet/observations)
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "../context.js";
import { registerRouteTools } from "./route-tools.js";
import { registerReviewerBrowserTools } from "./browser-tools.js";
import { registerThreadTools } from "./thread-tools.js";
import { registerHandoffLifecycleTools } from "./handoff-lifecycle-tools.js";

export function registerHandoffTools(server: McpServer, config: BridgeConfig): void {
  registerRouteTools(server, config);
  registerReviewerBrowserTools(server, config);
  registerThreadTools(server, config);
  registerHandoffLifecycleTools(server, config);
}
