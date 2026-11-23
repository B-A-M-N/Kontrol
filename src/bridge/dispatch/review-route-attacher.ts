/**
 * ReviewRouteAttacher — materializes a `PreparedReviewRoutePlan` onto a
 * work session BEFORE the coding worker is dispatched.
 */
import type { BridgeConfig } from "../context.js";
import type { PreparedReviewRoutePlan } from "./review-route-planner.js";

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
    const route = config.reviewRoutes.configure({
      workSessionId,
      ownerPrincipalId: plan.ownerPrincipalId,
      ownerContextId: plan.ownerContextId,
      enabled: true,
      mode: plan.mode,
      purpose: "review_loop",
      deliveryTransport: "mcp_app",
      settlementMode: "reviewer_only",
      maxReviewRounds: plan.maxRounds,
      ...(plan.pinnedConversationId ? { pinnedConversationId: plan.pinnedConversationId } : {}),
    });
    const thread = config.reviewThreads?.ensureInteractiveReviewThread({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      reviewerPrincipalId: plan.ownerPrincipalId,
      reviewerContextId: plan.reviewerContextId,
      hostKind: "mcp_app",
    });
    config.eventStore.appendEvent({
      type: "review.route.configured",
      sessionId: workSessionId,
      payload: {
        routeId: route.id,
        status: route.status,
        mode: route.mode,
        deliveryTransport: route.deliveryTransport,
        settlementMode: route.settlementMode,
        maxReviewRounds: route.maxReviewRounds,
        revision: route.revision,
        routeEpoch: route.routeEpoch,
        ...(thread ? { reviewThreadId: thread.id } : {}),
      },
    });
    return {
      reviewRouteId: route.id,
      reviewDeliveryTransport: "mcp_app",
      ...(thread ? { reviewThreadId: thread.id } : {}),
    };
  }
  const route = config.reviewRoutes.configure({
    workSessionId,
    ownerPrincipalId: plan.ownerPrincipalId,
    ownerContextId: plan.ownerContextId,
    enabled: true,
    mode: plan.mode,
    purpose: "review_loop",
    deliveryTransport: "manual",
    settlementMode: "reviewer_only",
    maxReviewRounds: plan.maxRounds,
  });
  return {
    reviewRouteId: route.id,
    reviewDeliveryTransport: "manual",
  };
}
