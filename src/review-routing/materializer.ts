/**
 * ReviewRouteMaterializer — THE SOLE public cross-aggregate orchestration entry
 * point for materializing durable `review_routes` + `review_threads` topology.
 * Delegates to `spec.ts`, `defaults.ts`, `effective-route-resolver.ts`,
 * `activation-coordinator.ts`, and `dispatch-validation.ts`.
 */
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewThreads as reviewThreadsTable } from "../db/schema.js";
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
import { createDefaultWebUiProviderRegistry } from "../review-browser/provider-registry.js";
import type { WebUiProviderRegistry } from "../review-browser/provider-driver.js";
import {
  resolveDefaultMaxRounds,
  type VerifiedReviewerContext,
} from "./defaults.js";
import type { ReviewRouteSpec } from "./spec.js";
import { resolveEffectiveReviewRouteSpec } from "./effective-route-resolver.js";
import {
  activatePinnedBrowserRoute,
  type ActivationBrowserControllerPort,
  type PendingRouteActivation,
} from "./activation-coordinator.js";

export {
  validateExistingReviewRouteForDispatch,
  type ValidateExistingRouteInput,
  type ValidateExistingRouteResult,
} from "./dispatch-validation.js";
export {
  classifyActivationCheckpoint,
  recoverPendingPinnedActivation,
  type ActivationCheckpoint,
  type PendingRouteActivation,
} from "./activation-coordinator.js";

export interface ReviewRouteMaterializerDeps {
  database?: DatabaseHandle;
  reviewRoutes: ReviewRouteStore;
  reviewThreads?: ReviewThreadStore;
  reviewBrowserProfiles?: {
    get(profileId: string): { ownerPrincipalId: string } | undefined;
  };
  reviewBrowserController?: ActivationBrowserControllerPort;
  providers?: Pick<WebUiProviderRegistry, "getCapabilities">;
  resolveDefaultReturnPath?: (provider: string) => { authenticatedPrincipalId?: string; connectorIdentity?: string };
  eventStore?: Pick<EventStore, "appendEvent">;
}

export interface MaterializeReviewRouteInput {
  workSessionId: string;
  workspaceSessionId?: string;
  enabled: boolean;
  ownerPrincipalId: string;
  ownerContextId: string;
  reviewerPrincipalId?: string;
  /** Explicit server-issued verified interactive reviewer context. */
  verifiedReviewerContext?: VerifiedReviewerContext;
  resolveVerifiedReviewerContext?: (mode: WebUiConversationMode) => VerifiedReviewerContext | undefined;
  /** Diagnostic/persisted reference only; NEVER sufficient to activate an interactive mcp_app route. */
  reviewerContextId?: string;
  mode?: WebUiConversationMode;
  purpose?: ReviewRoutePurpose;
  deliveryTransport?: ReviewDeliveryTransport;
  settlementMode?: ReviewSettlementMode;
  expectedReturnPathPrincipalId?: string;
  expectedConnectorIdentity?: string;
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
  requireProfileOwnership?: boolean;
  /**
   * When true (default), an active `mcp_app` route requires a server-issued
   * `VerifiedReviewerContext`. When false without a verified context, the route
   * is materialized as `paused` (non-dispatchable) pending explicit activation.
   */
  requireInteractiveReviewerContext?: boolean;
  allowAutoSelectTransport?: boolean;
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

  const { spec: normalizedSpec, materializePausedPendingActivation } = resolveEffectiveReviewRouteSpec({
    database: deps.database,
    reviewBrowserProfiles: deps.reviewBrowserProfiles,
    providers,
    existingRoute,
    workspaceSessionId: input.workspaceSessionId,
    ownerPrincipalId: input.ownerPrincipalId,
    ownerContextId: input.ownerContextId,
    reviewerPrincipalId: input.reviewerPrincipalId,
    verifiedReviewerContext: input.verifiedReviewerContext,
    resolveVerifiedReviewerContext: input.resolveVerifiedReviewerContext,
    reviewerContextId: input.reviewerContextId,
    mode: input.mode,
    purpose,
    deliveryTransport: input.deliveryTransport,
    settlementMode: input.settlementMode,
    browserProfileId: input.browserProfileId,
    webuiProvider: input.webuiProvider,
    webuiProjectBindingId: input.webuiProjectBindingId,
    webuiProjectBindingRevision: input.webuiProjectBindingRevision,
    maxReviewRounds: input.maxReviewRounds,
    pinnedConversationId: input.pinnedConversationId,
    pinnedTargetId: input.pinnedTargetId,
    requireProfileOwnership: input.requireProfileOwnership,
    requireInteractiveReviewerContext: input.requireInteractiveReviewerContext,
    allowAutoSelectTransport: input.allowAutoSelectTransport,
  });

  // Fail closed when activating a non-manual route without its required
  // transaction or thread authorities.
  const requiresActiveThreadAuthority =
    input.attachThread !== false
    && normalizedSpec.transport !== "manual"
    && !materializePausedPendingActivation;
  if (requiresActiveThreadAuthority && (!deps.database || !deps.reviewThreads)) {
    throw new Error(
      `route_materialization_authority_unavailable: Activating a ${normalizedSpec.transport} review route requires both database transaction authority and ReviewThreadStore.`,
    );
  }

  const needsExternalBrowserBinding =
    input.attachThread !== false
    && normalizedSpec.transport === "native_cdp"
    && normalizedSpec.mode === "pinned_conversation"
    && Boolean(normalizedSpec.pinnedTargetId);

  if (needsExternalBrowserBinding && !deps.reviewBrowserController) {
    throw new Error("pinned_conversation_controller_unavailable: ReviewerBrowserController is required to bind pinnedTargetId before worker dispatch.");
  }

  // Resolve effective return-path identity ONCE so route persistence, readiness,
  // browser-turn issuance, and settlement authorization consume the exact same identity.
  const defaultReturnPath =
    normalizedSpec.transport === "native_cdp" && normalizedSpec.settlementMode === "delivery_scoped_client"
      ? deps.resolveDefaultReturnPath?.(normalizedSpec.provider)
      : undefined;
  const effectiveReturnPathPrincipalId =
    input.expectedReturnPathPrincipalId?.trim() || defaultReturnPath?.authenticatedPrincipalId?.trim() || undefined;
  const effectiveConnectorIdentity =
    input.expectedConnectorIdentity?.trim() || defaultReturnPath?.connectorIdentity?.trim() || undefined;

  // Stage 1 (Atomic SQLite transaction): persist route + compatible thread together.
  // If thread materialization throws, SQLite rolls back the route write completely.
  // For pinned browser binding or pending interactive activation, leave the route
  // in `paused` (non-dispatchable) state inside the same transaction.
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
      expectedReturnPathPrincipalId: effectiveReturnPathPrincipalId,
      expectedConnectorIdentity: effectiveConnectorIdentity,
      browserProfileId: normalizedSpec.transport === "native_cdp" ? normalizedSpec.browserProfileId : undefined,
      webuiProvider: normalizedSpec.transport === "native_cdp" ? normalizedSpec.provider : undefined,
      webuiProjectBindingId: normalizedSpec.transport === "native_cdp" ? normalizedSpec.projectBinding?.id : undefined,
      webuiProjectBindingRevision: normalizedSpec.transport === "native_cdp" ? normalizedSpec.projectBinding?.revision : undefined,
      skillId: input.skillId,
      skillVersion: input.skillVersion,
      skillConfigSha256: input.skillConfigSha256,
      expectedRevision: input.expectedRevision,
    });

    let attachedThread: ReviewThread | undefined;
    if (input.attachThread !== false && persistedRoute.status === "active" && !materializePausedPendingActivation) {
      switch (persistedRoute.deliveryTransport) {
        case "mcp_app": {
          if (normalizedSpec.transport === "mcp_app" && deps.reviewThreads) {
            attachedThread = deps.reviewThreads.ensureInteractiveReviewThread({
              routeId: persistedRoute.id,
              routeEpoch: persistedRoute.routeEpoch,
              reviewerPrincipalId: normalizedSpec.reviewerPrincipalId,
              reviewerContextId: normalizedSpec.reviewerContextId,
              hostKind: "mcp_app",
            });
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
          break;
        }
      }
    }

    if ((needsExternalBrowserBinding || materializePausedPendingActivation) && persistedRoute.status === "active") {
      persistedRoute = deps.reviewRoutes.setStatus({
        workSessionId: input.workSessionId,
        status: "paused",
        expectedRevision: persistedRoute.revision,
      });
      if (needsExternalBrowserBinding && attachedThread && deps.database) {
        deps.database.db.update(reviewThreadsTable).set({
          conversationBindingStatus: "binding_pending",
        }).where(eq(reviewThreadsTable.id, attachedThread.id)).run();
      }
      if (attachedThread && deps.reviewThreads) {
        attachedThread = deps.reviewThreads.getById(attachedThread.id) ?? attachedThread;
      }
    }

    return { route: persistedRoute, thread: attachedThread };
  };

  let { route, thread } = deps.database
    ? deps.database.sqlite.transaction(materializeDurable)()
    : materializeDurable();

  // Stage 2 (External browser binding outside SQLite) + Stage 3 (Atomic activation CAS).
  if (
    needsExternalBrowserBinding
    && thread
    && route.browserProfileId
    && normalizedSpec.transport === "native_cdp"
    && normalizedSpec.pinnedTargetId
  ) {
    const pendingActivation: PendingRouteActivation = {
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      routeRevision: route.revision,
      threadId: thread.id,
      threadRevision: thread.revision,
      profileId: route.browserProfileId,
      principalId: route.ownerPrincipalId || "owner",
      provider: normalizedSpec.provider,
      workSessionId: input.workSessionId,
    };
    const activated = await activatePinnedBrowserRoute({
      database: deps.database!,
      reviewRoutes: deps.reviewRoutes,
      reviewThreads: deps.reviewThreads,
      reviewBrowserController: deps.reviewBrowserController!,
      eventStore: deps.eventStore,
      pendingActivation,
      targetId: normalizedSpec.pinnedTargetId,
    });
    route = activated.route;
    thread = activated.thread ?? thread;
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
