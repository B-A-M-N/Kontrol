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
import { createWorkspaceReviewPresetStore } from "../../mcp-origin/workspace-preset-store.js";
import { commitPlannedRouteForSession, resolveStartSessionAdmission } from "../../mcp-origin/admission.js";
import { createMcpOriginStore } from "../../mcp-origin/origin-store.js";
import { resolveReviewContextForWorkspace } from "../../webui/review-context-resolver.js";
import { buildWorkSessionTaskContract, captureMissionBaseline, livePrincipalId, reviewerAuthorityDenial } from "../shared.js";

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

  // P0-1 #2: Owner-only workspace default review preset configuration.
  registerMutationAppTool(
    server,
    "configure_workspace_review_preset",
    {
      title: "Configure workspace review preset",
      description: "Owner/reviewer-only tool to configure a workspace default review preset for enforced reviewed-client work (e.g. reviewTarget='webui' bound to an exact verified private WebUI project binding and revision).",
      inputSchema: {
        workspaceId: z.string().min(1),
        presetName: z.string().trim().min(1).max(120).optional().default("default"),
        reviewTarget: z.enum(["webui", "native_reviewer"]),
        deliveryTransport: z.enum(["native_cdp", "mcp_app", "manual"]).optional(),
        webuiProvider: z.string().trim().min(1).max(60).optional(),
        conversationMode: z.enum(["pinned_conversation", "isolated_review", "persistent_session_thread", "persistent_project_thread"]).optional(),
        settlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).optional(),
        maxReviewRounds: z.number().int().min(1).max(10).optional().default(DEFAULT_REVIEW_LOOP_MAX_ROUNDS),
        status: z.enum(["active", "disabled"]).optional().default("active"),
        expectedRevision: z.number().int().min(1).optional(),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        presetId: z.string(),
        presetName: z.string(),
        reviewTarget: z.string(),
        deliveryTransport: z.string(),
        revision: z.number(),
        status: z.string(),
        webuiProvider: z.string().optional(),
        webuiProjectBindingId: z.string().optional(),
        webuiProjectBindingRevision: z.number().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workspaceId, presetName, reviewTarget, deliveryTransport, webuiProvider, conversationMode, settlementMode, maxReviewRounds, status, expectedRevision }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "configure_workspace_review_preset");
      if (config.connectionContext) {
        const denied = reviewerAuthorityDenial(config);
        if (denied) return denied;
      }
      if (!config.db) return { content: [{ type: "text" as const, text: "Database unavailable for workspace review presets." }], isError: true };
      const ownerPrincipalId = livePrincipalId(config) ?? config.principalId;
      if (!ownerPrincipalId) return forbidden(config.principalRole, "configure_workspace_review_preset");

      let resolvedBindingId: string | undefined;
      let resolvedBindingRevision: number | undefined;
      let resolvedProfileId: string | undefined;
      let resolvedProvider = webuiProvider;
      let resolvedMode = conversationMode;
      const effectiveTransport = deliveryTransport ?? (reviewTarget === "webui" ? "native_cdp" : "mcp_app");

      if (reviewTarget === "webui" && status === "active" && effectiveTransport === "native_cdp") {
        const resolved = resolveReviewContextForWorkspace({
          database: config.db,
          workspaceSessionId: workspaceId,
          ...(webuiProvider ? { requestedProvider: webuiProvider as import("../../webui-projects/types.js").WebUiProjectProvider } : {}),
          actingPrincipalId: ownerPrincipalId,
          requireVerifiedIsolation: true,
          requirePrivateSharing: true,
        });
        if (!resolved.ok) {
          return {
            content: [{ type: "text" as const, text: `Cannot configure active WebUI preset (${resolved.code}): ${resolved.message}` }],
            isError: true,
          };
        }
        if (!resolved.context.hasExistingVerifiedBinding) {
          return {
            content: [{ type: "text" as const, text: "Cannot configure active native_cdp WebUI preset without an existing verified private WebUI project binding." }],
            isError: true,
          };
        }
        resolvedBindingId = resolved.context.webuiProjectBindingId;
        resolvedBindingRevision = resolved.context.webuiProjectBindingRevision;
        resolvedProfileId = resolved.context.browserProfileId;
        resolvedProvider = resolvedProvider ?? resolved.context.provider;
        resolvedMode = resolvedMode ?? (resolved.context.recommendedConversationMode as typeof resolvedMode);
      }

      const store = createWorkspaceReviewPresetStore(config.db);
      const saved = store.upsertPreset({
        workspaceSessionId: workspaceId,
        presetName,
        reviewTarget,
        deliveryTransport: effectiveTransport,
        webuiProvider: resolvedProvider,
        webuiProjectBindingId: resolvedBindingId,
        webuiProjectBindingRevision: resolvedBindingRevision,
        browserProfileId: resolvedProfileId,
        conversationMode: resolvedMode,
        settlementMode,
        maxReviewRounds,
        ownerPrincipalId,
        ownerContextId: reviewOwnerContextId(config),
        status,
        expectedRevision,
      });
      if (!saved.ok) {
        return { content: [{ type: "text" as const, text: `${saved.code}: ${saved.message}` }], isError: true };
      }
      return {
        content: [{ type: "text" as const, text: `Workspace review preset "${saved.preset.presetName}" (${saved.preset.reviewTarget}/${saved.preset.deliveryTransport}) saved at revision ${saved.preset.revision}.` }],
        structuredContent: {
          presetId: saved.preset.id,
          presetName: saved.preset.presetName,
          reviewTarget: saved.preset.reviewTarget,
          deliveryTransport: saved.preset.deliveryTransport,
          revision: saved.preset.revision,
          status: saved.preset.status,
          ...(saved.preset.webuiProvider ? { webuiProvider: saved.preset.webuiProvider } : {}),
          ...(saved.preset.webuiProjectBindingId ? { webuiProjectBindingId: saved.preset.webuiProjectBindingId } : {}),
          ...(saved.preset.webuiProjectBindingRevision !== undefined ? { webuiProjectBindingRevision: saved.preset.webuiProjectBindingRevision } : {}),
        },
      };
    },
  );

  // P0-1 #3 & Corrective Review C: Explicit owner adoption of an older direct
  // session into an enforced review contract, running through the canonical
  // admission planner, refusing to weaken an already-enforced route, establishing
  // a verified origin binding if absent, and capturing a fresh baseline atomically.
  registerMutationAppTool(
    server,
    "adopt_work_session_review_contract",
    {
      title: "Adopt work session review contract",
      description: "Owner/reviewer-only explicit adoption of an older direct work session into an enforced review contract via the canonical admission planner, refusing to weaken already-enforced routes and capturing a fresh baseline when unproven.",
      inputSchema: {
        workSessionId: z.string().min(1),
        task: z.string().trim().min(1),
        reviewTarget: z.enum(["webui", "native_reviewer"]).optional().default("native_reviewer"),
        routePreset: z.string().trim().min(1).max(120).optional(),
        producerPrincipalId: z.string().trim().min(1).max(200).optional().describe("Explicit verified producer principal to pair when adopting a pre-v165 session that lacks an origin binding."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: {
        workSessionId: z.string(),
        completionPolicy: z.string(),
        workflowMode: z.string(),
        requiredReviewTarget: z.string(),
        requiredRouteId: z.string().optional(),
        originId: z.string().optional(),
        freshBaselineCaptured: z.boolean(),
        baselineRef: z.string().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, task, reviewTarget, routePreset, producerPrincipalId }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "adopt_work_session_review_contract");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      const session = config.workSessions.get(workSessionId);
      if (!session) return { content: [{ type: "text" as const, text: `Session ${workSessionId} not found.` }], isError: true };
      if (session.status !== "in_progress") {
        return { content: [{ type: "text" as const, text: `Session ${workSessionId} is ${session.status}; only in_progress sessions can be adopted.` }], isError: true };
      }
      if (session.workflowMode === "kontrol_enforced" && session.requiredReviewTarget === "webui" && reviewTarget !== "webui") {
        return {
          content: [{ type: "text" as const, text: `Session ${workSessionId} already enforces reviewTarget='webui'; adoption cannot downgrade it to '${reviewTarget}'.` }],
          isError: true,
        };
      }

      // Run through the exact same canonical admission/route planner.
      const admission = await resolveStartSessionAdmission(config, {
        workspaceId: session.workspaceSessionId,
        task,
        reviewTarget,
        routePreset,
        completionPolicy: "reviewer_approval_required",
        workflowMode: "kontrol_enforced",
        reportDepth: "full",
      });
      if (!admission.ok) {
        return {
          content: [{ type: "text" as const, text: `${admission.code}: ${admission.message}${admission.ownerAction ? ` Owner action: ${admission.ownerAction}` : ""}` }],
          isError: true,
        };
      }

      let freshBaselineCaptured = false;
      let baselineKind: string | undefined;
      let baselineRef: string | undefined;
      if (config.db) {
        const baselineRow = config.db.sqlite.prepare(
          "select baseline_snapshot_kind as kind, baseline_snapshot_ref as ref from work_sessions where id = ?",
        ).get(workSessionId) as { kind?: string | null; ref?: string | null } | undefined;
        if (!baselineRow?.kind || !baselineRow?.ref) {
          const captured = await captureMissionBaseline(config, session.workspaceSessionId);
          freshBaselineCaptured = true;
          baselineKind = captured.baselineKind;
          baselineRef = captured.baselineRef;
        } else {
          baselineKind = baselineRow.kind;
          baselineRef = baselineRow.ref;
        }
      }

      let routeId = session.requiredRouteId;
      let routeTransport = session.requiredRouteTransport;
      let routeProvider = session.requiredRouteProvider;
      let routeOwnerPrincipalId = session.requiredRouteOwnerPrincipalId;
      if (admission.routePlan && !routeId) {
        const materialized = await commitPlannedRouteForSession(config, {
          workSessionId,
          workspaceSessionId: session.workspaceSessionId,
          plan: admission.routePlan,
          preset: admission.preset,
        });
        routeId = materialized.routeId;
        routeTransport = materialized.deliveryTransport;
        routeProvider = materialized.webuiProvider;
        routeOwnerPrincipalId = materialized.ownerPrincipalId;
      }

      const taskContract = {
        ...buildWorkSessionTaskContract(task, { reportDepth: "full" }),
        requireCompleteReport: true,
        reportDepth: "full" as const,
      };
      let originId = session.activeOriginId ?? session.authorOriginId;
      let issuedResumeToken: string | undefined;

      const commitAdoption = () => {
        const updatedSession = config.workSessions.adoptReviewContract?.(workSessionId, {
          completionPolicy: admission.completionPolicy,
          workflowMode: admission.workflowMode,
          requiredReviewTarget: admission.reviewTarget ?? reviewTarget,
          requiredRouteId: routeId,
          requiredRouteTransport: routeTransport,
          requiredRouteProvider: routeProvider,
          requiredRouteOwnerPrincipalId: routeOwnerPrincipalId,
          requiredRoutePresetId: admission.preset?.id,
          requiredRoutePresetRevision: admission.preset?.revision,
          taskKind: taskContract.taskKind,
          taskContract,
          baselineSnapshotKind: baselineKind,
          baselineSnapshotRef: baselineRef,
        }) ?? session;

        // Establish a verified server-owned origin for pre-v165 sessions lacking one.
        if (config.db && !originId) {
          const originStore = createMcpOriginStore(config.db);
          // Prefer durable session.principalId (never let unverified request string override an authenticated principal).
          const pairedPrincipal = session.principalId || session.submittedBy || producerPrincipalId?.trim();
          const created = originStore.createOrigin({
            workspaceSessionId: session.workspaceSessionId,
            workSessionId,
            authenticatedPrincipalId: pairedPrincipal,
            ownerContextId: session.ownerContextId,
            issueResumeCredential: true,
          });
          originId = created.origin.id;
          issuedResumeToken = created.resumeToken;
          config.workSessions.updateOriginBinding?.(workSessionId, {
            authorOriginId: created.origin.id,
            activeOriginId: created.origin.id,
            activeOriginGeneration: created.origin.bindingGeneration,
          });
        }
        return updatedSession;
      };

      const updated = config.db
        ? config.db.sqlite.transaction(commitAdoption).immediate()
        : commitAdoption();

      config.eventStore.appendEvent({
        type: "work_session.review_contract.adopted",
        sessionId: workSessionId,
        payload: {
          workSessionId,
          reviewTarget: admission.reviewTarget ?? reviewTarget,
          ...(routeId ? { requiredRouteId: routeId } : {}),
          ...(originId ? { originId } : {}),
          freshBaselineCaptured,
          baselineRef,
          adoptedBy: livePrincipalId(config) ?? config.principalId ?? "reviewer",
        },
      });
      return {
        content: [{ type: "text" as const, text: `Adopted work session ${workSessionId} into kontrol_enforced/reviewer_approval_required (${admission.reviewTarget ?? reviewTarget}).${freshBaselineCaptured ? ` Captured fresh baseline ${baselineRef}.` : ""}` }],
        structuredContent: {
          workSessionId: updated.id,
          completionPolicy: updated.completionPolicy,
          workflowMode: updated.workflowMode,
          requiredReviewTarget: admission.reviewTarget ?? reviewTarget,
          ...(routeId ? { requiredRouteId: routeId } : {}),
          ...(originId ? { originId } : {}),
          freshBaselineCaptured,
          ...(baselineRef ? { baselineRef } : {}),
        },
        ...(issuedResumeToken && originId ? {
          _meta: {
            hostOriginCredential: {
              originId,
              bindingGeneration: 1,
              resumeToken: issuedResumeToken,
            },
          },
        } : {}),
      };
    },
  );
}
