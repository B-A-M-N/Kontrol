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
import { buildInvocationOperatorProjections } from "../../reviewer-invocation/recovery.js";
import type { BridgeConfig } from "../context.js";
import { registerMutationAppTool } from "../app-tool.js";
import { forbidden, isReviewer, resolveVerifiedReviewerContext, reviewOwnerContextId, requireWorkSessionMutation, requireWorkSessionRead } from "../shared.js";
import {
  classifyActivationCheckpoint,
  materializeReviewRoute,
  recoverPendingPinnedActivation,
} from "../../review-routing/materializer.js";
import { resolveConfiguredWebUiReturnPath } from "../../config.js";
import { classifyRouteReturnPathState } from "../../webui/return-path-identity.js";
import { DEFAULT_REVIEW_LOOP_MAX_ROUNDS } from "../../review-routing/defaults.js";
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
        mode: z.enum(["pinned_conversation", "isolated_review", "isolated_invocation", "persistent_session_thread", "persistent_project_thread"]).optional(),
        deliveryTransport: z.enum(["mcp_app", "native_cdp", "manual"]).optional(),
        reviewerTransport: z.enum(["mcp_app", "native_cdp", "manual", "scheduled_pull", "mcp_events", "https_webhook", "email_relay"]).optional().describe("Authoritative reviewer transport (use scheduled_pull, mcp_events, https_webhook, or email_relay with enrollmentId for external reviewer invocation)."),
        invocationMode: z.enum(["interactive", "scheduled_pull", "event_push", "manual"]).optional(),
        contextPolicy: z.enum(["persistent_thread", "isolated_invocation"]).optional(),
        enrollmentId: z.string().min(1).optional().describe("ExternalReviewerEnrollment ID required for external reviewer transports."),
        settlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).optional().describe("Whether review-browser feedback requires reviewer authority or may use the exact per-delivery AgentGateway client capability."),
        expectedReturnPathPrincipalId: z.string().optional().describe("Explicit authenticated principal ID bound into a delivery_scoped_client route."),
        expectedConnectorIdentity: z.string().optional().describe("Explicit connector identity bound into a delivery_scoped_client route."),
        browserProfileId: z.string().optional(),
        webuiProvider: z.string().optional(),
        webuiProjectBindingId: z.string().optional(),
        webuiProjectBindingRevision: z.number().int().positive().optional(),
        maxReviewRounds: z.number().int().min(1).max(10).default(DEFAULT_REVIEW_LOOP_MAX_ROUNDS),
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
        mode: z.string(),
        revision: z.number(),
        routeEpoch: z.number(),
        deliveryTransport: z.string(),
        reviewerTransport: z.string().optional(),
        invocationMode: z.string().optional(),
        contextPolicy: z.string().optional(),
        enrollmentId: z.string().optional(),
        settlementMode: z.string(),
        reviewThreadId: z.string().optional(),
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
    async ({ workSessionId, enabled, mode, deliveryTransport, reviewerTransport, invocationMode, contextPolicy, enrollmentId, settlementMode, expectedReturnPathPrincipalId, expectedConnectorIdentity, browserProfileId, webuiProvider, webuiProjectBindingId, webuiProjectBindingRevision, maxReviewRounds, pinnedConversationId, skillId, skillVersion, skillConfigSha256, expectedRevision }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "configure_review_loop");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      if (!routes) return { content: [{ type: "text" as const, text: "Review routing is unavailable." }], isError: true };
      try {
        const workSession = config.workSessions.get(workSessionId);
        const ownerPrincipalId = config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
        const ownerContextId = reviewOwnerContextId(config);
        const activated = await materializeReviewRoute(
          {
            database: config.db,
            reviewRoutes: routes,
            reviewThreads: config.reviewThreads,
            reviewBrowserProfiles: config.reviewBrowserController?.profiles,
            reviewBrowserController: config.reviewBrowserController,
            providers: config.webuiProviders,
            resolveDefaultReturnPath: (prov) =>
              config.serverConfig ? resolveConfiguredWebUiReturnPath(config.serverConfig, prov) : {},
            eventStore: config.eventStore,
          },
          {
            workSessionId,
            workspaceSessionId: workSession?.workspaceSessionId,
            enabled,
            ownerPrincipalId: config.principalId ?? ownerPrincipalId,
            ownerContextId,
            reviewerPrincipalId: ownerPrincipalId,
            resolveVerifiedReviewerContext: (resolvedMode) =>
              resolveVerifiedReviewerContext(config, resolvedMode),
            mode: mode === "isolated_invocation" ? undefined : mode,
            deliveryTransport,
            reviewerTransport,
            invocationMode,
            contextPolicy,
            enrollmentId,
            settlementMode,
            expectedReturnPathPrincipalId,
            expectedConnectorIdentity,
            browserProfileId,
            webuiProvider,
            webuiProjectBindingId,
            webuiProjectBindingRevision,
            maxReviewRounds,
            pinnedConversationId,
            skillId,
            skillVersion,
            skillConfigSha256,
            expectedRevision,
            requireProfileOwnership: true,
            requireInteractiveReviewerContext: true,
            attachThread: enabled,
          },
        );
        let route = activated.route;
        const thread = activated.thread;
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
            mode: route.mode,
            revision: route.revision,
            routeEpoch: route.routeEpoch,
            deliveryTransport: route.deliveryTransport,
            ...(route.reviewerTransport ? { reviewerTransport: route.reviewerTransport } : {}),
            ...(route.invocationMode ? { invocationMode: route.invocationMode } : {}),
            ...(route.contextPolicy ? { contextPolicy: route.contextPolicy } : {}),
            ...(route.enrollmentId ? { enrollmentId: route.enrollmentId } : {}),
            settlementMode: route.settlementMode,
            ...(thread ? { reviewThreadId: thread.id } : {}),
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
      description: "Resume an operator-paused review route, or recover an interrupted pinned native_cdp activation (binding_verified re-verifies exact stored conversation; binding_pending requires explicit targetId). Does not replay a stale request.",
      inputSchema: {
        workSessionId: z.string(),
        expectedRevision: z.number().int().min(1).optional(),
        targetId: z.string().min(1).optional().describe("Explicit browser targetId required only when recovering a binding_pending pinned activation."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        routeId: z.string(),
        status: z.string(),
        revision: z.number(),
        routeEpoch: z.number(),
        recoveredFromCheckpoint: z.enum(["binding_pending", "binding_verified"]).optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, expectedRevision, targetId }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "resume_review_loop");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      if (!routes) return { content: [{ type: "text" as const, text: "Review routing is unavailable." }], isError: true };
      const existingRoute = routes.getRouteBySession(workSessionId);
      const existingThread = existingRoute ? config.reviewThreads?.getForRoute(existingRoute.id, existingRoute.routeEpoch) : undefined;
      const checkpoint = existingRoute ? classifyActivationCheckpoint(existingRoute, existingThread) : "not_applicable";
      if (checkpoint === "binding_pending" || checkpoint === "binding_verified") {
        if (expectedRevision !== undefined && existingRoute && existingRoute.revision !== expectedRevision) {
          return {
            content: [{ type: "text" as const, text: `Review route revision conflict; expected ${expectedRevision}, current ${existingRoute.revision}.` }],
            isError: true,
          };
        }
        if (!config.db || !config.reviewThreads || !config.reviewBrowserController) {
          return {
            content: [{ type: "text" as const, text: "Pinned activation recovery requires database, ReviewThreadStore, and ReviewerBrowserController." }],
            isError: true,
          };
        }
        try {
          const recovered = await recoverPendingPinnedActivation({
            database: config.db,
            reviewRoutes: routes,
            reviewThreads: config.reviewThreads,
            reviewBrowserController: config.reviewBrowserController,
            eventStore: config.eventStore,
            workSessionId,
            actingPrincipalId: config.principalId ?? existingRoute!.ownerPrincipalId,
            ...(checkpoint === "binding_pending" ? { targetId } : {}),
          });
          return {
            content: [{ type: "text" as const, text: `Recovered interrupted pinned activation from ${recovered.recoveredFrom}; review loop is now ${recovered.route.status}.` }],
            structuredContent: {
              routeId: recovered.route.id,
              status: recovered.route.status,
              revision: recovered.route.revision,
              routeEpoch: recovered.route.routeEpoch,
              recoveredFromCheckpoint: recovered.recoveredFrom,
            },
          };
        } catch (error) {
          return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
        }
      }
      return setRouteStatus(config, routes, workSessionId, expectedRevision, "active", "resume_review_loop");
    },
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
        expectedReturnPathPrincipalId: z.string().optional(),
        expectedConnectorIdentity: z.string().optional(),
        returnPathState: z.enum(["bound", "unresolved", "legacy_requires_rebinding"]).optional(),
        activationCheckpoint: z.string().optional(),
        reviewerTransport: z.string().optional(),
        invocationMode: z.string().optional(),
        enrollmentId: z.string().optional(),
        externalInvocations: z.array(z.record(z.string(), z.unknown())).optional(),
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
      const activationCheckpoint = classifyActivationCheckpoint(route, thread);
      const returnPathState = classifyRouteReturnPathState({
        settlementMode: route.settlementMode,
        expectedReturnPathPrincipalId: route.expectedReturnPathPrincipalId,
        expectedConnectorIdentity: route.expectedConnectorIdentity,
        configuredReturnPath: config.serverConfig
          ? resolveConfiguredWebUiReturnPath(config.serverConfig, route.webuiProvider ?? "chatgpt")
          : undefined,
      });
      return {
        content: [{ type: "text" as const, text: `Review loop ${route.status}; ${route.admittedReviewRounds}/${route.maxReviewRounds} rounds admitted, ${route.completedReviewRounds} completed${thread ? `; reviewer thread ${thread.status}` : ""}${activationCheckpoint !== "not_applicable" ? `; activationCheckpoint=${activationCheckpoint}` : ""}.` }],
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
          ...(route.expectedReturnPathPrincipalId ? { expectedReturnPathPrincipalId: route.expectedReturnPathPrincipalId } : {}),
          ...(route.expectedConnectorIdentity ? { expectedConnectorIdentity: route.expectedConnectorIdentity } : {}),
          returnPathState,
          ...(activationCheckpoint !== "not_applicable" ? { activationCheckpoint } : {}),
          ...(route.reviewerTransport ? { reviewerTransport: route.reviewerTransport } : {}),
          ...(route.invocationMode ? { invocationMode: route.invocationMode } : {}),
          ...(route.enrollmentId ? { enrollmentId: route.enrollmentId } : {}),
          ...(config.db && route.enrollmentId
            ? {
                externalInvocations: buildInvocationOperatorProjections(config.db, {
                  workSessionId,
                  operatorPrincipalId: route.ownerPrincipalId,
                }) as unknown as Record<string, unknown>[],
              }
            : {}),
        },
      };
    },
  );
}
