/**
 * ReviewRouteAttacher — materializes a `PreparedReviewRoutePlan` onto a
 * work session BEFORE the coding worker is dispatched, delegating interactive
 * and manual route/thread activation to `configureAndAttachReviewRoute`.
 */
import type { BridgeConfig } from "../context.js";
import type { PreparedReviewRoutePlan } from "./review-route-planner.js";
import { configureAndAttachReviewRoute } from "./review-route-activator.js";

export interface AttachedReviewRouteSummary {
  reviewRouteId: string;
  reviewDeliveryTransport: "mcp_app" | "native_cdp" | "manual";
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
  if (plan.kind === "existing") {
    return {
      reviewRouteId: plan.routeId,
      reviewDeliveryTransport: plan.deliveryTransport,
      ...(plan.threadId ? { reviewThreadId: plan.threadId } : {}),
      ...(plan.webuiProvider ? { webuiProvider: plan.webuiProvider } : {}),
      ...(plan.webuiProjectBindingId ? { webuiProjectBindingId: plan.webuiProjectBindingId } : {}),
      ...(plan.webuiProjectBindingRevision !== undefined ? { webuiProjectBindingRevision: plan.webuiProjectBindingRevision } : {}),
    };
  }
  if (plan.kind === "native_cdp") {
    if (!config.webuiReviewBootstrap) {
      throw new Error("WebUiReviewBootstrap is unavailable for native_cdp attachment.");
    }
    const attached = await config.webuiReviewBootstrap.attachToWorkSession(workSessionId, plan.bootstrapPlan, {
      purpose: "review_loop",
      maxReviewRounds: plan.maxRounds,
      settlementMode: "delivery_scoped_client",
    });
    return {
      reviewRouteId: attached.routeId,
      reviewDeliveryTransport: "native_cdp",
      reviewThreadId: attached.threadId,
      webuiProvider: attached.provider,
      webuiProjectBindingId: attached.webuiProjectBindingId,
      webuiProjectBindingRevision: attached.webuiProjectBindingRevision,
    };
  }
  if (!config.reviewRoutes) {
    throw new Error("ReviewRouteStore is unavailable for review route attachment.");
  }
  if (plan.kind === "mcp_app") {
    const { route, thread } = configureAndAttachReviewRoute(
      {
        database: config.db,
        reviewRoutes: config.reviewRoutes,
        reviewThreads: config.reviewThreads,
        eventStore: config.eventStore,
      },
      {
        workSessionId,
        enabled: true,
        ownerPrincipalId: plan.ownerPrincipalId,
        ownerContextId: plan.ownerContextId,
        reviewerPrincipalId: plan.ownerPrincipalId,
        reviewerContextId: plan.reviewerContextId,
        mode: plan.mode,
        purpose: "review_loop",
        deliveryTransport: "mcp_app",
        settlementMode: "reviewer_only",
        maxReviewRounds: plan.maxRounds,
        pinnedConversationId: plan.pinnedConversationId,
        requireInteractiveReviewerContext: plan.requireReviewerContext,
        attachThread: true,
      },
    );
    return {
      reviewRouteId: route.id,
      reviewDeliveryTransport: "mcp_app",
      ...(thread ? { reviewThreadId: thread.id } : {}),
    };
  }
  const { route } = configureAndAttachReviewRoute(
    {
      database: config.db,
      reviewRoutes: config.reviewRoutes,
      reviewThreads: config.reviewThreads,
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
