/**
 * ReviewRouteAttacher — materializes ANY `PreparedReviewRoutePlan` (`native_cdp`,
 * `mcp_app`, or `manual`) onto a work session BEFORE the coding worker is
 * dispatched, delegating ALL route + thread mutations exclusively to the single
 * `ReviewRouteMaterializer` (`src/review-routing/materializer.ts`).
 */
import type { BridgeConfig } from "../context.js";
import { resolveConfiguredWebUiReturnPath } from "../../config.js";
import { livePrincipalId, reviewClaimContextId, reviewOwnerContextId } from "../shared.js";
import type { PreparedReviewRoutePlan } from "./review-route-planner.js";
import {
  materializeReviewRoute,
  validateExistingReviewRouteForDispatch,
} from "../../review-routing/materializer.js";

export interface AttachedReviewRouteSummary {
  reviewRouteId: string;
  reviewDeliveryTransport: "mcp_app" | "native_cdp" | "manual";
  reviewerTransport?: string;
  reviewInvocationMode?: string;
  reviewEnrollmentId?: string;
  reviewSettlementMode?: "reviewer_only" | "delivery_scoped_client";
  reviewReturnPathPrincipalId?: string;
  reviewConnectorIdentity?: string;
  reviewThreadId?: string;
  webuiProvider?: string;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
}

export async function attachReviewRoute(
  config: BridgeConfig,
  workSessionId: string,
  plan: PreparedReviewRoutePlan | undefined,
): Promise<AttachedReviewRouteSummary | undefined> {
  if (!plan) return undefined;
  if (!config.reviewRoutes) {
    throw new Error("ReviewRouteStore is unavailable for review route attachment.");
  }
  if (plan.kind === "existing") {
    // Revalidate immediately before worker dispatch: a validated plan is not
    // permanent permission to dispatch if routeEpoch, revision, thread, or
    // Project binding changed in the intervening window.
    const liveRoute = config.reviewRoutes.getRouteBySession(workSessionId);
    if (
      !liveRoute
      || liveRoute.id !== plan.routeId
      || liveRoute.routeEpoch !== plan.routeEpoch
      || liveRoute.revision !== plan.revision
    ) {
      throw new Error(
        `existing_route_fenced: Planned review route ${plan.routeId} (epoch=${plan.routeEpoch}, rev=${plan.revision}) changed before worker dispatch.`,
      );
    }
    const rechecked = validateExistingReviewRouteForDispatch({
      database: config.db,
      reviewRoutes: config.reviewRoutes,
      reviewThreads: config.reviewThreads,
      providers: config.webuiProviders,
      route: liveRoute,
      actingPrincipalId: livePrincipalId(config) ?? config.principalId,
      expectedReviewerContextId: reviewClaimContextId(config, liveRoute.mode) ?? reviewOwnerContextId(config),
      configuredReturnPath: config.serverConfig
        ? resolveConfiguredWebUiReturnPath(config.serverConfig, liveRoute.webuiProvider ?? "chatgpt")
        : undefined,
    });
    if (!rechecked.ok) {
      throw new Error(`existing_route_fenced (${rechecked.code}): ${rechecked.message}`);
    }
    return {
      reviewRouteId: liveRoute.id,
      reviewDeliveryTransport: liveRoute.deliveryTransport,
      reviewerTransport: liveRoute.reviewerTransport,
      reviewInvocationMode: liveRoute.invocationMode,
      reviewEnrollmentId: liveRoute.enrollmentId,
      reviewSettlementMode: liveRoute.settlementMode,
      ...(liveRoute.expectedReturnPathPrincipalId ? { reviewReturnPathPrincipalId: liveRoute.expectedReturnPathPrincipalId } : {}),
      ...(liveRoute.expectedConnectorIdentity ? { reviewConnectorIdentity: liveRoute.expectedConnectorIdentity } : {}),
      ...(rechecked.thread ? { reviewThreadId: rechecked.thread.id } : plan.threadId ? { reviewThreadId: plan.threadId } : {}),
      ...(liveRoute.webuiProvider ? { webuiProvider: liveRoute.webuiProvider } : {}),
      ...(liveRoute.webuiProjectBindingId ? { webuiProjectBindingId: liveRoute.webuiProjectBindingId } : {}),
      ...(liveRoute.webuiProjectBindingRevision !== undefined ? { webuiProjectBindingRevision: liveRoute.webuiProjectBindingRevision } : {}),
    };
  }

  if (plan.kind === "native_cdp") {
    const bp = plan.bootstrapPlan;
    const effectiveSettlementMode = bp.settlementMode
      ?? (bp.returnPath?.authenticatedPrincipalId && bp.returnPath?.connectorIdentity
        ? "delivery_scoped_client"
        : config.serverConfig?.webuiSettlementMode ?? "delivery_scoped_client");
    const { route, thread } = await materializeReviewRoute(
      {
        database: config.db,
        reviewRoutes: config.reviewRoutes,
        reviewThreads: config.reviewThreads,
        reviewBrowserController: config.reviewBrowserController,
        providers: config.webuiProviders,
        resolveDefaultReturnPath: (prov) =>
          config.serverConfig ? resolveConfiguredWebUiReturnPath(config.serverConfig, prov) : {},
        eventStore: config.eventStore,
      },
      {
        workSessionId,
        enabled: true,
        ownerPrincipalId: bp.operatorPrincipalId || "owner",
        ownerContextId: bp.ownerContextId || bp.operatorPrincipalId || "owner",
        mode: bp.conversationMode,
        purpose: "review_loop",
        deliveryTransport: "native_cdp",
        settlementMode: effectiveSettlementMode,
        ...(effectiveSettlementMode === "delivery_scoped_client" && bp.returnPath?.authenticatedPrincipalId
          ? { expectedReturnPathPrincipalId: bp.returnPath.authenticatedPrincipalId }
          : {}),
        ...(effectiveSettlementMode === "delivery_scoped_client" && bp.returnPath?.connectorIdentity
          ? { expectedConnectorIdentity: bp.returnPath.connectorIdentity }
          : {}),
        browserProfileId: bp.browserProfileId,
        webuiProvider: bp.provider,
        webuiProjectBindingId: bp.webuiProjectBindingId,
        webuiProjectBindingRevision: bp.webuiProjectBindingRevision,
        pinnedTargetId: bp.pinnedTargetId,
        maxReviewRounds: plan.maxRounds,
        requireProfileOwnership: false,
        attachThread: true,
      },
    );
    return {
      reviewRouteId: route.id,
      reviewDeliveryTransport: "native_cdp",
      reviewSettlementMode: route.settlementMode,
      ...(route.expectedReturnPathPrincipalId ? { reviewReturnPathPrincipalId: route.expectedReturnPathPrincipalId } : {}),
      ...(route.expectedConnectorIdentity ? { reviewConnectorIdentity: route.expectedConnectorIdentity } : {}),
      ...(thread ? { reviewThreadId: thread.id } : {}),
      webuiProvider: route.webuiProvider ?? bp.provider,
      ...(route.webuiProjectBindingId ? { webuiProjectBindingId: route.webuiProjectBindingId } : {}),
      ...(route.webuiProjectBindingRevision !== undefined ? { webuiProjectBindingRevision: route.webuiProjectBindingRevision } : {}),
    };
  }

  if (plan.kind === "mcp_app") {
    const { route, thread } = await materializeReviewRoute(
      {
        database: config.db,
        reviewRoutes: config.reviewRoutes,
        reviewThreads: config.reviewThreads,
        providers: config.webuiProviders,
        eventStore: config.eventStore,
      },
      {
        workSessionId,
        enabled: true,
        ownerPrincipalId: plan.ownerPrincipalId,
        ownerContextId: plan.ownerContextId,
        reviewerPrincipalId: plan.ownerPrincipalId,
        reviewerContextId: plan.reviewerContextId,
        verifiedReviewerContext: plan.verifiedReviewerContext,
        mode: plan.mode,
        purpose: "review_loop",
        deliveryTransport: "mcp_app",
        settlementMode: "reviewer_only",
        maxReviewRounds: plan.maxRounds,
        pinnedConversationId: plan.pinnedConversationId,
        requireInteractiveReviewerContext: true,
        attachThread: true,
      },
    );
    return {
      reviewRouteId: route.id,
      reviewDeliveryTransport: "mcp_app",
      reviewSettlementMode: route.settlementMode,
      ...(thread ? { reviewThreadId: thread.id } : {}),
    };
  }

  if (plan.kind === "external") {
    const workSession = config.workSessions?.get(workSessionId);
    const { route } = await materializeReviewRoute(
      {
        database: config.db,
        reviewRoutes: config.reviewRoutes,
        reviewThreads: config.reviewThreads,
        providers: config.webuiProviders,
        eventStore: config.eventStore,
      },
      {
        workSessionId,
        workspaceSessionId: workSession?.workspaceSessionId,
        enabled: true,
        ownerPrincipalId: plan.ownerPrincipalId,
        ownerContextId: plan.ownerContextId,
        purpose: "review_loop",
        reviewerTransport: plan.reviewerTransport,
        invocationMode: plan.invocationMode,
        contextPolicy: "isolated_invocation",
        enrollmentId: plan.enrollmentId,
        settlementMode: "reviewer_only",
        maxReviewRounds: plan.maxRounds,
        attachThread: false,
      },
    );
    return {
      reviewRouteId: route.id,
      reviewDeliveryTransport: route.deliveryTransport,
      reviewerTransport: route.reviewerTransport ?? plan.reviewerTransport,
      reviewInvocationMode: route.invocationMode ?? plan.invocationMode,
      reviewEnrollmentId: route.enrollmentId ?? plan.enrollmentId,
      reviewSettlementMode: route.settlementMode,
    };
  }

  const { route } = await materializeReviewRoute(
    {
      database: config.db,
      reviewRoutes: config.reviewRoutes,
      reviewThreads: config.reviewThreads,
      providers: config.webuiProviders,
      eventStore: config.eventStore,
    },
    {
      workSessionId,
      enabled: true,
      ownerPrincipalId: plan.ownerPrincipalId,
      ownerContextId: plan.ownerContextId,
      mode: plan.mode,
      purpose: "review_loop",
      deliveryTransport: "manual",
      settlementMode: "reviewer_only",
      maxReviewRounds: plan.maxRounds,
      attachThread: false,
    },
  );
  return {
    reviewRouteId: route.id,
    reviewDeliveryTransport: "manual",
  };
}
