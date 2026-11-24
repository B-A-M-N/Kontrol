/**
 * ReviewRouteMaterializer — THE SOLE cross-aggregate orchestration authority
 * for creating/updating durable `review_routes` + `review_threads` topology and
 * validating existing routes before worker dispatch.
 *
 * Consumed by:
 *   - `dispatchToRegisteredAgent` (`src/bridge/dispatch/review-route-attacher.ts`)
 *   - `begin_supervised_work` (`src/mission-control/service.ts` / `WebUiReviewBootstrap`)
 *   - `configure_review_loop` MCP tool (`src/bridge/handoff-tools/route-tools.ts`)
 *   - `kontrol review-loop` CLI (`src/cli.ts`)
 *   - WebUI qualification fixture (`src/bridge/qualification-tools.ts`)
 *
 * Invariants:
 *  1. Normalizes & validates the complete `ReviewRouteSpec` BEFORE persisting.
 *  2. Branches on the persisted normalized `route.deliveryTransport`, NEVER on
 *     raw optional request fields (`input.deliveryTransport`).
 *  3. Enforces an actionable authenticated reviewer context for every active
 *     `mcp_app` route (never `"unknown-owner"`).
 *  4. Re-validates existing active routes before dispatch instead of trusting
 *     `route.status === "active"`.
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewBrowserProfiles, reviewBrowserProviderAuth } from "../db/schema.js";
import type { EventStore } from "../event-log.js";
import type {
  ReviewDeliveryTransport,
  ReviewRoute,
  ReviewRoutePurpose,
  ReviewRouteStore,
  ReviewSettlementMode,
} from "../review-handoff/route-store.js";
import type { ReviewThread, ReviewThreadStore } from "../review-thread/thread-store.js";
import type {
  WebUiConversationMode,
  WebUiProjectProvider,
} from "../webui-projects/types.js";
import { validateRouteProjectBinding } from "../webui-projects/validation.js";
import { resolveReviewContextForWorkspace } from "../webui/review-context-resolver.js";
import { createDefaultWebUiProviderRegistry } from "../review-browser/provider-registry.js";
import type { WebUiProviderRegistry } from "../review-browser/provider-driver.js";
import {
  isActionableReviewerContext,
  resolveDefaultConversationMode,
  resolveDefaultMaxRounds,
  type VerifiedReviewerContext,
} from "./defaults.js";
import {
  normalizeAndValidateReviewRouteSpec,
  type ReviewRouteSpec,
  type VerifiedProjectBindingRef,
} from "./spec.js";

export interface ReviewRouteMaterializerDeps {
  database?: DatabaseHandle;
  reviewRoutes: ReviewRouteStore;
  reviewThreads?: ReviewThreadStore;
  reviewBrowserProfiles?: {
    get(profileId: string): { ownerPrincipalId: string } | undefined;
  };
  reviewBrowserController?: Pick<
    import("../review-browser/browser-controller.js").ReviewerBrowserController,
    "bindConversation"
  >;
  providers?: Pick<WebUiProviderRegistry, "getCapabilities">;
  eventStore?: Pick<EventStore, "appendEvent">;
}

export interface MaterializeReviewRouteInput {
  workSessionId: string;
  workspaceSessionId?: string;
  enabled: boolean;
  ownerPrincipalId: string;
  ownerContextId: string;
  reviewerPrincipalId?: string;
  /** Explicit verified interactive reviewer context produced by server auth machinery. */
  verifiedReviewerContext?: VerifiedReviewerContext;
  resolveVerifiedReviewerContext?: (mode: WebUiConversationMode) => VerifiedReviewerContext | undefined;
  /** Explicit interactive reviewer context ID or mode-aware resolver for mcp_app. */
  reviewerContextId?: string;
  resolveReviewerContextId?: (mode: WebUiConversationMode) => string | undefined;
  mode?: WebUiConversationMode;
  purpose?: ReviewRoutePurpose;
  deliveryTransport?: ReviewDeliveryTransport;
  settlementMode?: ReviewSettlementMode;
  browserProfileId?: string;
  webuiProvider?: WebUiProjectProvider;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
  maxReviewRounds?: number;
  pinnedConversationId?: string;
  pinnedTargetId?: string;
  skillId?: string;
  skillVersion?: string;
  skillConfigSha256?: string;
  expectedRevision?: number;
  /** Enforce that the selected native_cdp browser profile is owned by ownerPrincipalId. */
  requireProfileOwnership?: boolean;
  /** Require an authenticated reviewer context when materializing an active mcp_app route. Default true. */
  requireInteractiveReviewerContext?: boolean;
  /** When true and deliveryTransport is omitted, promote bound workspaces to native_cdp. */
  allowAutoSelectTransport?: boolean;
  /** Attach an active interactive/automated review thread immediately when enabled (default true). */
  attachThread?: boolean;
}

export interface MaterializeReviewRouteResult {
  route: ReviewRoute;
  thread?: ReviewThread;
  spec?: ReviewRouteSpec;
}

export async function materializeReviewRoute(
  deps: ReviewRouteMaterializerDeps,
  input: MaterializeReviewRouteInput,
): Promise<MaterializeReviewRouteResult> {
  const providers = deps.providers ?? createDefaultWebUiProviderRegistry();
  const existingRoute = deps.reviewRoutes.getRouteBySession(input.workSessionId);
  const purpose: ReviewRoutePurpose = input.purpose ?? existingRoute?.purpose ?? "review_loop";

  // Disabling a route never requires workspace resolution or thread creation.
  if (!input.enabled) {
    const route = deps.reviewRoutes.configure({
      workSessionId: input.workSessionId,
      ownerPrincipalId: input.ownerPrincipalId,
      ownerContextId: input.ownerContextId,
      enabled: false,
      mode: input.mode ?? existingRoute?.mode ?? "isolated_review",
      purpose,
      maxReviewRounds: input.maxReviewRounds ?? existingRoute?.maxReviewRounds ?? resolveDefaultMaxRounds(purpose),
      pinnedConversationId: input.pinnedConversationId,
      deliveryTransport: input.deliveryTransport,
      settlementMode: input.settlementMode,
      browserProfileId: input.browserProfileId,
      webuiProvider: input.webuiProvider,
      webuiProjectBindingId: input.webuiProjectBindingId,
      webuiProjectBindingRevision: input.webuiProjectBindingRevision,
      skillId: input.skillId,
      skillVersion: input.skillVersion,
      skillConfigSha256: input.skillConfigSha256,
      expectedRevision: input.expectedRevision,
    });
    deps.eventStore?.appendEvent({
      type: "review.route.configured",
      sessionId: input.workSessionId,
      payload: {
        routeId: route.id,
        status: route.status,
        mode: route.mode,
        deliveryTransport: route.deliveryTransport,
        settlementMode: route.settlementMode,
        maxReviewRounds: route.maxReviewRounds,
        skillId: route.skillId,
        skillVersion: route.skillVersion,
        skillConfigSha256: route.skillConfigSha256,
        revision: route.revision,
        routeEpoch: route.routeEpoch,
      },
    });
    return { route };
  }

  let effectiveTransport: ReviewDeliveryTransport | undefined = input.deliveryTransport;
  let effectiveBrowserProfileId = input.browserProfileId;
  let effectiveProvider = input.webuiProvider?.trim()
    ? input.webuiProvider.trim().toLowerCase() as WebUiProjectProvider
    : undefined;
  let effectiveProjectBindingId = input.webuiProjectBindingId;
  let effectiveProjectBindingRevision = input.webuiProjectBindingRevision;
  let effectiveMode = input.mode;
  let effectiveSettlementMode = input.settlementMode;

  const candidateTransport: ReviewDeliveryTransport =
    effectiveTransport ?? existingRoute?.deliveryTransport ?? "mcp_app";

  const shouldResolveWorkspaceProject =
    Boolean(deps.database && input.workspaceSessionId)
    && (
      candidateTransport === "native_cdp"
      || (effectiveTransport === undefined && input.allowAutoSelectTransport === true)
    );

  if (shouldResolveWorkspaceProject && deps.database && input.workspaceSessionId) {
    const resolved = resolveReviewContextForWorkspace({
      database: deps.database,
      workspaceSessionId: input.workspaceSessionId,
      requestedProvider: effectiveProvider,
      requestedTransport: effectiveTransport ?? "native_cdp",
      actingPrincipalId: input.requireProfileOwnership ? input.ownerPrincipalId : undefined,
      requireVerifiedIsolation: true,
      requirePrivateSharing: true,
    });
    if (!resolved.ok) {
      if (resolved.code !== "workspace_session_not_found" && resolved.code !== "workspace_project_missing") {
        throw new Error(`${resolved.code}: ${resolved.message}`);
      }
    } else if (resolved.context.hasExistingVerifiedBinding) {
      // Treat any caller-supplied binding/profile/provider arguments as explicit
      // constraints verified against the resolved authority rather than a reason
      // to bypass canonical resolution.
      if (effectiveProjectBindingId && effectiveProjectBindingId !== resolved.context.webuiProjectBindingId) {
        throw new Error(
          `webui_project_binding_mismatch: requested webuiProjectBindingId "${effectiveProjectBindingId}" does not match canonical workspace binding "${resolved.context.webuiProjectBindingId}".`,
        );
      }
      if (
        effectiveProjectBindingRevision !== undefined
        && resolved.context.webuiProjectBindingRevision !== undefined
        && effectiveProjectBindingRevision !== resolved.context.webuiProjectBindingRevision
      ) {
        throw new Error(
          `webui_project_binding_revision_mismatch: requested webuiProjectBindingRevision ${effectiveProjectBindingRevision} does not match canonical workspace binding revision ${resolved.context.webuiProjectBindingRevision}.`,
        );
      }
      if (effectiveBrowserProfileId && resolved.context.browserProfileId && effectiveBrowserProfileId !== resolved.context.browserProfileId) {
        throw new Error(
          `webui_profile_mismatch: requested browserProfileId "${effectiveBrowserProfileId}" does not match canonical workspace binding profile "${resolved.context.browserProfileId}".`,
        );
      }
      if (effectiveProvider && resolved.context.provider && effectiveProvider !== resolved.context.provider.toLowerCase()) {
        throw new Error(
          `webui_provider_mismatch: requested webuiProvider "${effectiveProvider}" does not match canonical workspace binding provider "${resolved.context.provider}".`,
        );
      }
      effectiveTransport = effectiveTransport ?? "native_cdp";
      effectiveProjectBindingId = resolved.context.webuiProjectBindingId;
      effectiveProjectBindingRevision = resolved.context.webuiProjectBindingRevision;
      effectiveBrowserProfileId = resolved.context.browserProfileId;
      effectiveProvider = resolved.context.provider;
      effectiveMode = effectiveMode ?? resolved.context.recommendedConversationMode;
    }
  }

  // Final normalized transport (accounting for partial-update inheritance and defaults).
  const normalizedTransport: ReviewDeliveryTransport =
    effectiveTransport ?? existingRoute?.deliveryTransport ?? "mcp_app";

  if (normalizedTransport === "native_cdp") {
    const selectedProfileId = effectiveBrowserProfileId ?? existingRoute?.browserProfileId;
    if (input.requireProfileOwnership) {
      const profile = selectedProfileId ? deps.reviewBrowserProfiles?.get(selectedProfileId) : undefined;
      if (!input.ownerPrincipalId || !profile || profile.ownerPrincipalId !== input.ownerPrincipalId) {
        throw new Error("Native CDP review delivery requires a browser profile owned by the authenticated reviewer.");
      }
    }
    effectiveBrowserProfileId = selectedProfileId;
    effectiveProvider = effectiveProvider ?? existingRoute?.webuiProvider ?? "chatgpt";
    if (!effectiveProjectBindingId && existingRoute?.webuiProjectBindingId && existingRoute.deliveryTransport === "native_cdp") {
      // Inherit existing project binding only when provider/profile didn't change away from it.
      if (
        existingRoute.webuiProvider === effectiveProvider
        && existingRoute.browserProfileId === effectiveBrowserProfileId
      ) {
        effectiveProjectBindingId = existingRoute.webuiProjectBindingId;
        effectiveProjectBindingRevision = effectiveProjectBindingRevision ?? existingRoute.webuiProjectBindingRevision;
      }
    }
  }

  // Reject explicit caller-requested illegal combinations BEFORE applying defaults
  // or inheriting fields so incompatible requests are NEVER silently normalized away.
  if (normalizedTransport === "mcp_app") {
    if (input.purpose !== undefined && input.purpose !== "review_loop") {
      throw new Error(`mcp_app_purpose_unsupported: mcp_app transport only supports purpose="review_loop" (got "${input.purpose}").`);
    }
    if (input.settlementMode !== undefined && input.settlementMode !== "reviewer_only") {
      throw new Error(`mcp_app_settlement_mode_unsupported: mcp_app transport only supports settlementMode="reviewer_only" (got "${input.settlementMode}").`);
    }
    if (input.mode === "persistent_project_thread") {
      throw new Error("mcp_app_mode_unsupported: mcp_app transport does not support mode=\"persistent_project_thread\"; use pinned_conversation or isolated_review.");
    }
    if (input.webuiProvider !== undefined) {
      throw new Error(`mcp_app_provider_unsupported: mcp_app transport cannot specify webuiProvider="${input.webuiProvider}".`);
    }
    if (input.webuiProjectBindingId !== undefined) {
      throw new Error("mcp_app_project_binding_unsupported: mcp_app transport cannot bind a WebUI Project.");
    }
  } else if (normalizedTransport === "manual") {
    if (input.purpose !== undefined && input.purpose !== "review_loop") {
      throw new Error(`manual_purpose_unsupported: manual transport only supports purpose="review_loop" (got "${input.purpose}").`);
    }
    if (input.settlementMode !== undefined && input.settlementMode !== "reviewer_only") {
      throw new Error(`manual_settlement_mode_unsupported: manual transport only supports settlementMode="reviewer_only" (got "${input.settlementMode}").`);
    }
    if (input.mode !== undefined && input.mode !== "isolated_review") {
      throw new Error(`manual_mode_unsupported: manual transport only supports mode="isolated_review" (got "${input.mode}").`);
    }
    if (input.webuiProvider !== undefined) {
      throw new Error(`manual_provider_unsupported: manual transport cannot specify webuiProvider="${input.webuiProvider}".`);
    }
    if (input.webuiProjectBindingId !== undefined) {
      throw new Error("manual_project_binding_unsupported: manual transport cannot bind a WebUI Project.");
    }
  }

  const hasProjectBinding = Boolean(effectiveProjectBindingId);
  const resolvedMode: WebUiConversationMode =
    effectiveMode
    ?? (input.deliveryTransport && input.deliveryTransport !== existingRoute?.deliveryTransport
      ? resolveDefaultConversationMode({ transport: normalizedTransport, hasProjectBinding })
      : existingRoute?.mode ?? resolveDefaultConversationMode({ transport: normalizedTransport, hasProjectBinding }));

  const resolvedSettlementMode: ReviewSettlementMode =
    effectiveSettlementMode
    ?? (normalizedTransport === "native_cdp"
      ? (existingRoute?.deliveryTransport === "native_cdp" ? existingRoute.settlementMode : "reviewer_only")
      : "reviewer_only");

  const resolvedMaxRounds =
    input.maxReviewRounds
    ?? existingRoute?.maxReviewRounds
    ?? resolveDefaultMaxRounds(purpose);

  // Build & validate the discriminated ReviewRouteSpec BEFORE any durable mutation.
  let normalizedSpec: ReviewRouteSpec;
  if (normalizedTransport === "mcp_app") {
    const verifiedCtx = input.resolveVerifiedReviewerContext?.(resolvedMode) ?? input.verifiedReviewerContext;
    const rawContextId = verifiedCtx?.contextId ?? input.resolveReviewerContextId?.(resolvedMode) ?? input.reviewerContextId;
    const rawPrincipalId = verifiedCtx?.principalId ?? input.reviewerPrincipalId ?? input.ownerPrincipalId;
    const requireCtx = input.requireInteractiveReviewerContext !== false;
    if (requireCtx && !isActionableReviewerContext(rawContextId)) {
      throw new Error("mcp_app_reviewer_context_required: MCP App interactive review transport requires an authenticated server-issued reviewer context.");
    }
    const reviewerContextId = isActionableReviewerContext(rawContextId)
      ? rawContextId.trim()
      : (isActionableReviewerContext(input.ownerContextId) ? input.ownerContextId.trim() : "");
    // Inherited mode from a previous native_cdp route switching implicitly cannot stay persistent_project_thread;
    // explicit caller `input.mode === "persistent_project_thread"` was already rejected above.
    const mcpMode: "pinned_conversation" | "isolated_review" =
      resolvedMode === "persistent_project_thread" ? "pinned_conversation" : resolvedMode;
    if (requireCtx || reviewerContextId) {
      normalizedSpec = normalizeAndValidateReviewRouteSpec({
        transport: "mcp_app",
        purpose: "review_loop",
        settlementMode: "reviewer_only",
        mode: mcpMode,
        ownerPrincipalId: input.ownerPrincipalId,
        ownerContextId: verifiedCtx?.contextId ?? input.ownerContextId,
        reviewerPrincipalId: rawPrincipalId,
        reviewerContextId,
        maxReviewRounds: resolvedMaxRounds,
        pinnedConversationId: input.pinnedConversationId ?? existingRoute?.pinnedConversationId,
      }, providers);
    } else {
      // Explicit opt-out (`requireInteractiveReviewerContext: false`) for legacy/paused activation flows.
      normalizedSpec = {
        transport: "mcp_app",
        purpose: "review_loop",
        settlementMode: "reviewer_only",
        mode: mcpMode,
        ownerPrincipalId: input.ownerPrincipalId,
        ownerContextId: input.ownerContextId,
        reviewerPrincipalId: rawPrincipalId,
        reviewerContextId: "",
        maxReviewRounds: resolvedMaxRounds,
        pinnedConversationId: input.pinnedConversationId ?? existingRoute?.pinnedConversationId,
      };
    }
  } else if (normalizedTransport === "native_cdp") {
    const projectBinding: VerifiedProjectBindingRef | undefined = effectiveProjectBindingId
      ? {
        id: effectiveProjectBindingId,
        revision: effectiveProjectBindingRevision ?? 0,
        provider: effectiveProvider ?? "chatgpt",
        browserProfileId: effectiveBrowserProfileId ?? "",
      }
      : undefined;
    if (projectBinding && (!Number.isInteger(projectBinding.revision) || projectBinding.revision < 1)) {
      throw new Error("Project-bound review routes require an explicit webuiProjectBindingRevision.");
    }
    normalizedSpec = normalizeAndValidateReviewRouteSpec({
      transport: "native_cdp",
      purpose,
      settlementMode: resolvedSettlementMode,
      provider: effectiveProvider ?? "chatgpt",
      browserProfileId: effectiveBrowserProfileId ?? "",
      mode: resolvedMode,
      ownerPrincipalId: input.ownerPrincipalId,
      ownerContextId: input.ownerContextId,
      maxReviewRounds: resolvedMaxRounds,
      ...(projectBinding ? { projectBinding } : {}),
      ...(input.pinnedTargetId?.trim() ? { pinnedTargetId: input.pinnedTargetId.trim() } : {}),
    }, providers);
  } else {
    normalizedSpec = normalizeAndValidateReviewRouteSpec({
      transport: "manual",
      purpose: "review_loop",
      settlementMode: "reviewer_only",
      mode: "isolated_review",
      ownerPrincipalId: input.ownerPrincipalId,
      ownerContextId: input.ownerContextId,
      maxReviewRounds: resolvedMaxRounds,
    }, providers);
  }

  const needsExternalBrowserBinding =
    input.attachThread !== false
    && normalizedSpec.transport === "native_cdp"
    && normalizedSpec.mode === "pinned_conversation"
    && Boolean(normalizedSpec.pinnedTargetId);

  if (needsExternalBrowserBinding && !deps.reviewBrowserController) {
    throw new Error("pinned_conversation_controller_unavailable: ReviewerBrowserController is required to bind pinnedTargetId before worker dispatch.");
  }

  // Stage 1 (Atomic SQLite transaction): persist route + compatible thread together.
  // If thread materialization throws, SQLite rolls back the route write completely
  // so no active route can ever outlive a failed thread creation.
  // When external browser binding (CDP I/O) is required, materialize the route as
  // `paused` (non-dispatchable) inside the transaction so SQLite is NEVER held open
  // across browser operations, then CAS-activate on `(routeEpoch, revision)` after
  // `bindConversation` succeeds.
  const materializeDurable = (): { route: ReviewRoute; thread?: ReviewThread } => {
    let persistedRoute = deps.reviewRoutes.configure({
      workSessionId: input.workSessionId,
      ownerPrincipalId: normalizedSpec.ownerPrincipalId,
      ownerContextId: normalizedSpec.ownerContextId,
      enabled: true,
      mode: normalizedSpec.mode,
      purpose: normalizedSpec.purpose,
      maxReviewRounds: normalizedSpec.maxReviewRounds,
      pinnedConversationId: normalizedSpec.transport === "mcp_app" ? normalizedSpec.pinnedConversationId : input.pinnedConversationId,
      deliveryTransport: normalizedSpec.transport,
      settlementMode: normalizedSpec.settlementMode,
      browserProfileId: normalizedSpec.transport === "native_cdp" ? normalizedSpec.browserProfileId : undefined,
      webuiProvider: normalizedSpec.transport === "native_cdp" ? normalizedSpec.provider : undefined,
      webuiProjectBindingId: normalizedSpec.transport === "native_cdp" ? normalizedSpec.projectBinding?.id : undefined,
      webuiProjectBindingRevision: normalizedSpec.transport === "native_cdp" ? normalizedSpec.projectBinding?.revision : undefined,
      skillId: input.skillId,
      skillVersion: input.skillVersion,
      skillConfigSha256: input.skillConfigSha256,
      expectedRevision: input.expectedRevision,
    });

    // Branch EXCLUSIVELY on the persisted normalized `route.deliveryTransport` —
    // never on raw `input.deliveryTransport`.
    let attachedThread: ReviewThread | undefined;
    if (input.attachThread !== false && persistedRoute.status === "active") {
      switch (persistedRoute.deliveryTransport) {
        case "mcp_app": {
          if (deps.reviewThreads) {
            const ctxId = normalizedSpec.transport === "mcp_app" ? normalizedSpec.reviewerContextId : "";
            const principalId = normalizedSpec.transport === "mcp_app" ? normalizedSpec.reviewerPrincipalId : persistedRoute.ownerPrincipalId;
            if (isActionableReviewerContext(ctxId)) {
              attachedThread = deps.reviewThreads.ensureInteractiveReviewThread({
                routeId: persistedRoute.id,
                routeEpoch: persistedRoute.routeEpoch,
                reviewerPrincipalId: principalId,
                reviewerContextId: ctxId,
                hostKind: "mcp_app",
              });
            } else if (input.requireInteractiveReviewerContext !== false) {
              throw new Error("mcp_app_reviewer_context_required: MCP App interactive review transport requires an authenticated server-issued reviewer context.");
            }
          }
          break;
        }
        case "native_cdp": {
          if (deps.reviewThreads && persistedRoute.browserProfileId) {
            attachedThread = deps.reviewThreads.ensureAutomatedTransportBinding({
              routeId: persistedRoute.id,
              routeEpoch: persistedRoute.routeEpoch,
              reviewerPrincipalId: "webui-reviewer",
              browserProfileId: persistedRoute.browserProfileId,
            });
          }
          break;
        }
        case "manual": {
          // Explicit manual semantics: no synthetic review_threads row is created.
          break;
        }
      }
    }

    if (needsExternalBrowserBinding && persistedRoute.status === "active") {
      persistedRoute = deps.reviewRoutes.setStatus({
        workSessionId: input.workSessionId,
        status: "paused",
        expectedRevision: persistedRoute.revision,
      });
    }

    return { route: persistedRoute, thread: attachedThread };
  };

  let { route, thread } = deps.database
    ? deps.database.sqlite.transaction(materializeDurable)()
    : materializeDurable();

  // Stage 2 (External browser binding outside SQLite) + Stage 3 (CAS activation).
  if (needsExternalBrowserBinding && thread && route.browserProfileId && normalizedSpec.transport === "native_cdp" && normalizedSpec.pinnedTargetId) {
    try {
      await deps.reviewBrowserController!.bindConversation({
        profileId: route.browserProfileId,
        reviewThreadId: thread.id,
        targetId: normalizedSpec.pinnedTargetId,
        principalId: route.ownerPrincipalId || "owner",
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      deps.eventStore?.appendEvent({
        type: "review.route.activation_failed",
        sessionId: input.workSessionId,
        payload: {
          routeId: route.id,
          routeEpoch: route.routeEpoch,
          revision: route.revision,
          status: route.status,
          reviewThreadId: thread.id,
          reason,
        },
      });
      throw error;
    }

    // CAS-activate strictly on the exact materialized `(routeEpoch, revision)`.
    const liveBeforeActivate = deps.reviewRoutes.getRouteBySession(input.workSessionId);
    if (!liveBeforeActivate || liveBeforeActivate.id !== route.id || liveBeforeActivate.routeEpoch !== route.routeEpoch || liveBeforeActivate.revision !== route.revision) {
      throw new Error(
        `route_activation_conflict: Review route ${route.id} changed concurrently before pinned conversation activation (expected epoch=${route.routeEpoch} rev=${route.revision}).`,
      );
    }
    route = deps.reviewRoutes.setStatus({
      workSessionId: input.workSessionId,
      status: "active",
      expectedRevision: route.revision,
    });
  }

  deps.eventStore?.appendEvent({
    type: "review.route.configured",
    sessionId: input.workSessionId,
    payload: {
      routeId: route.id,
      status: route.status,
      mode: route.mode,
      deliveryTransport: route.deliveryTransport,
      settlementMode: route.settlementMode,
      maxReviewRounds: route.maxReviewRounds,
      skillId: route.skillId,
      skillVersion: route.skillVersion,
      skillConfigSha256: route.skillConfigSha256,
      revision: route.revision,
      routeEpoch: route.routeEpoch,
      ...(route.webuiProvider ? { webuiProvider: route.webuiProvider } : {}),
      ...(route.webuiProjectBindingId ? { webuiProjectBindingId: route.webuiProjectBindingId } : {}),
      ...(route.webuiProjectBindingRevision !== undefined ? { webuiProjectBindingRevision: route.webuiProjectBindingRevision } : {}),
      ...(thread ? { reviewThreadId: thread.id } : {}),
    },
  });

  return { route, thread, spec: normalizedSpec };
}

export interface ValidateExistingRouteInput {
  database?: DatabaseHandle;
  reviewRoutes: ReviewRouteStore;
  reviewThreads?: ReviewThreadStore;
  providers?: Pick<WebUiProviderRegistry, "getCapabilities">;
  route: ReviewRoute;
  expectedInstallationId?: string;
  actingPrincipalId?: string;
  expectedReviewerContextId?: string;
}

export type ValidateExistingRouteResult =
  | { ok: true; route: ReviewRoute; thread?: ReviewThread }
  | { ok: false; code: string; message: string };

/**
 * Canonical pre-dispatch validator for existing active review routes.
 * Replaces blindly trusting `existingRoute.status === "active"` with full
 * authority validation across route, thread, provider, profile, auth, and
 * Project binding state.
 */
export function validateExistingReviewRouteForDispatch(
  input: ValidateExistingRouteInput,
): ValidateExistingRouteResult {
  const { route } = input;
  const providers = input.providers ?? createDefaultWebUiProviderRegistry();

  if (route.status !== "active") {
    return {
      ok: false,
      code: "review_route_not_active",
      message: `Existing review route ${route.id} has status "${route.status}" and cannot accept a new dispatch.`,
    };
  }
  if (input.expectedInstallationId && route.installationId && route.installationId !== input.expectedInstallationId) {
    return {
      ok: false,
      code: "review_route_installation_mismatch",
      message: `Existing review route ${route.id} belongs to installation ${route.installationId}, not ${input.expectedInstallationId}.`,
    };
  }

  if (route.deliveryTransport === "manual") {
    if (route.settlementMode !== "reviewer_only") {
      return {
        ok: false,
        code: "manual_route_invalid_settlement",
        message: `Manual review route ${route.id} has unsupported settlementMode "${route.settlementMode}".`,
      };
    }
    return { ok: true, route };
  }

  const thread = input.reviewThreads?.getForRoute(route.id, route.routeEpoch);
  if (
    !thread
    || thread.status !== "active"
    || thread.routeId !== route.id
    || thread.routeEpoch !== route.routeEpoch
    || thread.workSessionId !== route.workSessionId
  ) {
    return {
      ok: false,
      code: "review_thread_missing_or_inactive",
      message: `Existing active ${route.deliveryTransport} review route ${route.id} (epoch ${route.routeEpoch}) has no active current-epoch reviewer thread.`,
    };
  }

  if (route.deliveryTransport === "mcp_app") {
    if (!thread.reviewerPrincipalId?.trim() || !isActionableReviewerContext(thread.reviewerContextId)) {
      return {
        ok: false,
        code: "mcp_app_reviewer_context_required",
        message: `Existing mcp_app review thread ${thread.id} lacks an actionable authenticated reviewer principal/context.`,
      };
    }
    if (thread.reviewerPrincipalId === "webui-reviewer") {
      return {
        ok: false,
        code: "review_thread_transport_mismatch",
        message: `Existing mcp_app review route ${route.id} is bound to automated principal "webui-reviewer" instead of an interactive reviewer.`,
      };
    }
    if (input.expectedReviewerContextId && isActionableReviewerContext(input.expectedReviewerContextId)) {
      if (route.mode === "pinned_conversation" && thread.reviewerContextId !== input.expectedReviewerContextId) {
        return {
          ok: false,
          code: "mcp_app_reviewer_context_mismatch",
          message: `Existing pinned mcp_app review thread ${thread.id} is bound to a different reviewer context.`,
        };
      }
    }
    return { ok: true, route, thread };
  }

  // native_cdp validation
  const provider = (route.webuiProvider?.trim().toLowerCase() || "chatgpt") as WebUiProjectProvider;
  const capabilities = providers.getCapabilities(provider);
  if (!capabilities?.supportsNativeReviewDelivery) {
    return {
      ok: false,
      code: "provider_native_review_unsupported",
      message: `Existing native_cdp route ${route.id} references provider "${provider}" which does not support native review delivery.`,
    };
  }
  if (route.mode === "pinned_conversation" && !capabilities.supportsPinnedConversationBinding) {
    return {
      ok: false,
      code: "provider_pinned_binding_unsupported",
      message: `Existing native_cdp route ${route.id} requests pinned_conversation, which provider "${provider}" does not support.`,
    };
  }
  if (route.settlementMode === "delivery_scoped_client" && !capabilities.supportsDeliveryScopedClientSettlement) {
    return {
      ok: false,
      code: "provider_delivery_settlement_unsupported",
      message: `Existing native_cdp route ${route.id} uses delivery_scoped_client, which provider "${provider}" does not support.`,
    };
  }
  if (!route.browserProfileId) {
    return {
      ok: false,
      code: "native_cdp_profile_missing",
      message: `Existing native_cdp route ${route.id} has no browserProfileId.`,
    };
  }
  if (thread.reviewerPrincipalId !== "webui-reviewer" || thread.browserProfileId !== route.browserProfileId) {
    return {
      ok: false,
      code: "review_thread_transport_mismatch",
      message: `Existing native_cdp review thread ${thread.id} does not match route browserProfileId "${route.browserProfileId}" or automated reviewer identity.`,
    };
  }

  if (input.database) {
    const profile = input.database.db.select().from(reviewBrowserProfiles)
      .where(eq(reviewBrowserProfiles.id, route.browserProfileId))
      .get();
    if (!profile) {
      return {
        ok: false,
        code: "webui_profile_missing",
        message: `Existing native_cdp route ${route.id} references missing browser profile "${route.browserProfileId}".`,
      };
    }
    if (input.actingPrincipalId?.trim() && profile.ownerPrincipalId !== input.actingPrincipalId.trim()) {
      return {
        ok: false,
        code: "webui_profile_forbidden",
        message: `Browser profile "${route.browserProfileId}" is not owned by principal "${input.actingPrincipalId}".`,
      };
    }
    const providerAuth = input.database.db.select().from(reviewBrowserProviderAuth)
      .where(and(
        eq(reviewBrowserProviderAuth.profileId, route.browserProfileId),
        eq(reviewBrowserProviderAuth.provider, provider),
      ))
      .get();
    const effectiveAuthState = providerAuth?.authState ?? (provider === "chatgpt" ? profile.authState : "unknown");
    if (effectiveAuthState !== "authenticated") {
      return {
        ok: false,
        code: "webui_auth_required",
        message: `Browser profile "${route.browserProfileId}" is not authenticated for provider "${provider}" (state=${effectiveAuthState}).`,
      };
    }
  }

  if (route.mode === "persistent_project_thread" && !route.webuiProjectBindingId) {
    return {
      ok: false,
      code: "webui_project_unbound",
      message: `Existing persistent_project_thread route ${route.id} has no verified WebUI Project binding.`,
    };
  }

  if (route.webuiProjectBindingId) {
    if (!capabilities.supportsProjectPolicy) {
      return {
        ok: false,
        code: "provider_project_policy_unsupported",
        message: `Existing route ${route.id} has a Project binding for provider "${provider}" which does not support Project policy.`,
      };
    }
    if (route.webuiProjectBindingRevision === undefined) {
      return {
        ok: false,
        code: "webui_project_binding_revision_missing",
        message: `Existing project-bound route ${route.id} is missing webuiProjectBindingRevision.`,
      };
    }
    if (input.database) {
      const checked = validateRouteProjectBinding({
        database: input.database,
        bindingId: route.webuiProjectBindingId,
        expectedBindingRevision: route.webuiProjectBindingRevision,
        expectedBrowserProfileId: route.browserProfileId,
        workSessionId: route.workSessionId,
        requireVerifiedIsolation: true,
        requirePrivateSharing: true,
      });
      if (!checked.ok) {
        return {
          ok: false,
          code: checked.code,
          message: `Existing route ${route.id} failed Project binding revalidation (${checked.code}): ${checked.message}`,
        };
      }
      if (checked.binding.provider.toLowerCase() !== provider) {
        return {
          ok: false,
          code: "webui_provider_mismatch",
          message: `Existing route ${route.id} provider "${provider}" does not match binding provider "${checked.binding.provider}".`,
        };
      }
    }
  }

  return { ok: true, route, thread };
}
