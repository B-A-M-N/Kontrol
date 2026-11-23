/**
 * Review-route configuration & lifecycle tools (`configure_review_loop`,
 * `pause_review_loop`, `resume_review_loop`, `get_review_loop_status`).
 *
 * Consumes the canonical `resolveReviewContextForWorkspace` authority so
 * `configure_review_loop` and `dispatchToRegisteredAgent` share identical
 * workspace -> WebUI Project binding & ambiguity resolution semantics.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import type { BridgeConfig } from "../context.js";
import { registerMutationAppTool } from "../app-tool.js";
import { forbidden, isReviewer, reviewOwnerContextId, requireWorkSessionMutation, requireWorkSessionRead } from "../shared.js";
import { resolveReviewContextForWorkspace } from "../../webui/review-context-resolver.js";
import { setRouteStatus } from "./shared.js";

export function registerRouteTools(server: McpServer, config: BridgeConfig): void {
  const routes = config.reviewRoutes;

  registerMutationAppTool(
    server,
    "configure_review_loop",
    {
      title: "Configure review loop",
      description: "Enable, disable, or pause durable review routing for a work session. Select mcp_app for the current host conversation, native_cdp for the dedicated private Chromium profile, or manual delivery.",
      inputSchema: {
        workSessionId: z.string(),
        enabled: z.boolean(),
        mode: z.enum(["pinned_conversation", "isolated_review", "persistent_project_thread"]).optional(),
        deliveryTransport: z.enum(["mcp_app", "native_cdp", "manual"]).optional(),
        settlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).optional().describe("Whether review-browser feedback requires reviewer authority or may use the exact per-delivery AgentGateway client capability."),
        browserProfileId: z.string().optional(),
        webuiProvider: z.string().optional(),
        webuiProjectBindingId: z.string().optional(),
        webuiProjectBindingRevision: z.number().int().positive().optional(),
        maxReviewRounds: z.number().int().min(1).max(10).default(3),
        pinnedConversationId: z.string().optional(),
        skillId: z.string().optional().describe("Governing review-loop skill identifier. All-or-nothing with skillVersion and skillConfigSha256; omit all three for a reviewer-asserted budget."),
        skillVersion: z.string().optional().describe("Governing skill version."),
        skillConfigSha256: z.string().optional().describe("Lowercase hex SHA-256 of the governing skill configuration."),
        expectedRevision: z.number().int().min(1).optional(),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        routeId: z.string(),
        status: z.string(),
        revision: z.number(),
        routeEpoch: z.number(),
        deliveryTransport: z.string(),
        settlementMode: z.string(),
        webuiProvider: z.string().optional(),
        webuiProjectBindingId: z.string().optional(),
        webuiProjectBindingRevision: z.number().optional(),
        completedReviewRounds: z.number(),
        admittedReviewRounds: z.number(),
        maxReviewRounds: z.number(),
        skillId: z.string().optional(),
        skillVersion: z.string().optional(),
        skillConfigSha256: z.string().optional(),
        warning: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, enabled, mode, deliveryTransport, settlementMode, browserProfileId, webuiProvider, webuiProjectBindingId, webuiProjectBindingRevision, maxReviewRounds, pinnedConversationId, skillId, skillVersion, skillConfigSha256, expectedRevision }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "configure_review_loop");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      if (!routes) return { content: [{ type: "text" as const, text: "Review routing is unavailable." }], isError: true };
      try {
        let effectiveBrowserProfileId = browserProfileId;
        let effectiveProvider = webuiProvider;
        let effectiveProjectBindingId = webuiProjectBindingId;
        let effectiveProjectBindingRevision = webuiProjectBindingRevision;
        let effectiveMode = mode;

        if (deliveryTransport === "native_cdp") {
          const ownerPrincipalId = config.principalId;
          const workSession = config.workSessions.get(workSessionId);
          if (config.db && workSession?.workspaceSessionId && (!effectiveProjectBindingId || !effectiveBrowserProfileId)) {
            const resolved = resolveReviewContextForWorkspace({
              database: config.db,
              workspaceSessionId: workSession.workspaceSessionId,
              requestedProvider: effectiveProvider,
              requestedTransport: "native_cdp",
              actingPrincipalId: ownerPrincipalId,
              requireVerifiedIsolation: true,
              requirePrivateSharing: true,
            });
            if (!resolved.ok) {
              if (resolved.code !== "workspace_session_not_found" && resolved.code !== "workspace_project_missing") {
                throw new Error(`${resolved.code}: ${resolved.message}`);
              }
            } else if (resolved.context.hasExistingVerifiedBinding) {
              effectiveProjectBindingId = effectiveProjectBindingId ?? resolved.context.webuiProjectBindingId;
              effectiveProjectBindingRevision = effectiveProjectBindingRevision ?? resolved.context.webuiProjectBindingRevision;
              effectiveBrowserProfileId = effectiveBrowserProfileId ?? resolved.context.browserProfileId;
              effectiveProvider = effectiveProvider ?? resolved.context.provider;
              effectiveMode = effectiveMode ?? resolved.context.recommendedConversationMode;
            }
          }
          const selectedProfileId = effectiveBrowserProfileId ?? routes.getRouteBySession(workSessionId)?.browserProfileId;
          const profile = selectedProfileId ? config.reviewBrowserController?.profiles.get(selectedProfileId) : undefined;
          if (!ownerPrincipalId || !profile || profile.ownerPrincipalId !== ownerPrincipalId) {
            throw new Error("Native CDP review delivery requires a browser profile owned by the authenticated reviewer.");
          }
          effectiveBrowserProfileId = selectedProfileId;
        }
        let route = routes.configure({
          workSessionId,
          ownerPrincipalId: config.principalId ?? `role:${config.principalRole ?? "reviewer"}`,
          ownerContextId: reviewOwnerContextId(config),
          enabled,
          mode: effectiveMode ?? "isolated_review",
          maxReviewRounds,
          pinnedConversationId,
          deliveryTransport,
          settlementMode,
          browserProfileId: effectiveBrowserProfileId,
          webuiProvider: effectiveProvider,
          webuiProjectBindingId: effectiveProjectBindingId,
          webuiProjectBindingRevision: effectiveProjectBindingRevision,
          skillId,
          skillVersion,
          skillConfigSha256,
          expectedRevision,
        });
        config.eventStore.appendEvent({
          type: "review.route.configured",
          sessionId: workSessionId,
          payload: { routeId: route.id, status: route.status, mode: route.mode, deliveryTransport: route.deliveryTransport, settlementMode: route.settlementMode, maxReviewRounds: route.maxReviewRounds, skillId: route.skillId, skillVersion: route.skillVersion, skillConfigSha256: route.skillConfigSha256, revision: route.revision, routeEpoch: route.routeEpoch },
        });
        const qualifiesForWarning = route.status === "active" && route.mode === "pinned_conversation" && route.maxReviewRounds > 1;
        const warning = qualifiesForWarning && !route.warningAcknowledgedAt
          ? "Extended review sessions: repeated agent/reviewer handoffs increase opportunities for context drift, inaccurate assumptions, and missed regressions. Kontrol preserves the original objective and requires fresh verification, but additional rounds cannot guarantee greater accuracy. You can pause the loop or switch to fresh isolated reviews at any time."
          : undefined;
        if (warning) {
          route = routes.markWarningAcknowledged({ workSessionId, expectedRevision: route.revision });
        }
        return {
          content: [{ type: "text" as const, text: `Review loop ${route.status}; round ${route.completedReviewRounds}/${route.maxReviewRounds}.${warning ? ` ${warning}` : ""}` }],
          structuredContent: {
            routeId: route.id,
            status: route.status,
            revision: route.revision,
            routeEpoch: route.routeEpoch,
            deliveryTransport: route.deliveryTransport,
            settlementMode: route.settlementMode,
            ...(route.webuiProvider ? { webuiProvider: route.webuiProvider } : {}),
            ...(route.webuiProjectBindingId ? { webuiProjectBindingId: route.webuiProjectBindingId } : {}),
            ...(route.webuiProjectBindingRevision !== undefined ? { webuiProjectBindingRevision: route.webuiProjectBindingRevision } : {}),
            completedReviewRounds: route.completedReviewRounds,
            admittedReviewRounds: route.admittedReviewRounds,
            maxReviewRounds: route.maxReviewRounds,
            skillId: route.skillId,
            skillVersion: route.skillVersion,
            skillConfigSha256: route.skillConfigSha256,
            warning,
          },
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  );

  registerMutationAppTool(
    server,
    "pause_review_loop",
    {
      title: "Pause review loop",
      description: "Pause autonomous review routing for a work session. New automation stops; already-committed feedback and pending submissions are preserved.",
      inputSchema: { workSessionId: z.string(), expectedRevision: z.number().int().min(1).optional(), clientMutationId: z.string().min(1).max(200).optional() },
      outputSchema: { routeId: z.string(), status: z.string(), revision: z.number(), routeEpoch: z.number() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, expectedRevision }) => setRouteStatus(config, routes, workSessionId, expectedRevision, "paused", "pause_review_loop"),
  );

  registerMutationAppTool(
    server,
    "resume_review_loop",
    {
      title: "Resume review loop",
      description: "Resume a paused review route, rebuilding the next action from durable state. Does not replay a stale request.",
      inputSchema: { workSessionId: z.string(), expectedRevision: z.number().int().min(1).optional(), clientMutationId: z.string().min(1).max(200).optional() },
      outputSchema: { routeId: z.string(), status: z.string(), revision: z.number(), routeEpoch: z.number() },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, expectedRevision }) => setRouteStatus(config, routes, workSessionId, expectedRevision, "active", "resume_review_loop"),
  );

  registerAppTool(
    server,
    "get_review_loop_status",
    {
      title: "Get review loop status",
      description: "Read the durable review-route status, mode, round budget, and current destination for a work session.",
      inputSchema: { workSessionId: z.string() },
      outputSchema: {
        configured: z.boolean(),
        routeId: z.string().optional(),
        status: z.string().optional(),
        mode: z.string().optional(),
        completedReviewRounds: z.number().optional(),
        admittedReviewRounds: z.number().optional(),
        maxReviewRounds: z.number().optional(),
        reviewThreadId: z.string().optional(),
        reviewThreadStatus: z.string().optional(),
        routeEpoch: z.number().optional(),
        revision: z.number().optional(),
        pinnedConversationId: z.string().optional(),
        deliveryTransport: z.string().optional(),
        settlementMode: z.string().optional(),
        webuiProvider: z.string().optional(),
        browserProfileId: z.string().optional(),
        webuiProjectBindingId: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async ({ workSessionId }: { workSessionId: string }) => {
      const denied = requireWorkSessionRead(config, workSessionId);
      if (denied) return denied;
      if (!routes) return { content: [{ type: "text" as const, text: "Review routing is unavailable." }], isError: true };
      const route = routes.getRouteBySession(workSessionId);
      if (!route) {
        return {
          content: [{ type: "text" as const, text: `No review route is configured for ${workSessionId}.` }],
          structuredContent: { configured: false },
        };
      }
      const thread = config.reviewThreads?.getForRoute(route.id, route.routeEpoch);
      return {
        content: [{ type: "text" as const, text: `Review loop ${route.status}; ${route.admittedReviewRounds}/${route.maxReviewRounds} rounds admitted, ${route.completedReviewRounds} completed${thread ? `; reviewer thread ${thread.status}` : ""}.` }],
        structuredContent: {
          configured: true,
          routeId: route.id,
          status: route.status,
          mode: route.mode,
          completedReviewRounds: route.completedReviewRounds,
          admittedReviewRounds: route.admittedReviewRounds,
          maxReviewRounds: route.maxReviewRounds,
          reviewThreadId: thread?.id,
          reviewThreadStatus: thread?.status,
          routeEpoch: route.routeEpoch,
          revision: route.revision,
          pinnedConversationId: route.pinnedConversationId,
          deliveryTransport: route.deliveryTransport,
          settlementMode: route.settlementMode,
          webuiProvider: route.webuiProvider,
          browserProfileId: route.browserProfileId,
          webuiProjectBindingId: route.webuiProjectBindingId,
        },
      };
    },
  );
}
