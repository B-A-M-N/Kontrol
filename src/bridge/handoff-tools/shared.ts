/**
 * Shared authorization and route-status helpers for the decomposed
 * `src/bridge/handoff-tools/` modules.
 */
import type { BridgeConfig } from "../context.js";
import { forbidden, isReviewer, reviewClaimContextId, requireWorkSessionMutation } from "../shared.js";
import type { ReviewHandoff, ReviewRouteStatus } from "../../review-handoff/route-store.js";

export async function setRouteStatus(
  config: BridgeConfig,
  routes: BridgeConfig["reviewRoutes"],
  workSessionId: string,
  expectedRevision: number | undefined,
  status: ReviewRouteStatus,
  tool: string,
) {
  if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, tool);
  const access = requireWorkSessionMutation(config, workSessionId);
  if (access) return access;
  if (!routes) return { content: [{ type: "text" as const, text: "Review routing is unavailable." }], isError: true };
  try {
    if (status === "active") {
      const currentRoute = routes.getRouteBySession(workSessionId);
      if (currentRoute?.deliveryTransport === "native_cdp" && currentRoute.mode === "pinned_conversation") {
        const currentThread = config.reviewThreads?.getForRoute(currentRoute.id, currentRoute.routeEpoch);
        if (!currentThread || currentThread.conversationBindingStatus !== "bound") {
          throw new Error(
            `route_activation_incomplete: Pinned route ${currentRoute.id} has incomplete binding (${currentThread?.conversationBindingStatus ?? "missing"}); use pinned activation recovery instead of raw resume.`,
          );
        }
      }
    }
    const route = routes.setStatus({ workSessionId, expectedRevision, status });
    config.eventStore.appendEvent({
      type: "review.route.status_changed",
      sessionId: workSessionId,
      payload: { routeId: route.id, status: route.status, revision: route.revision, routeEpoch: route.routeEpoch },
    });
    return {
      content: [{ type: "text" as const, text: `Review loop ${route.status}.` }],
      structuredContent: { routeId: route.id, status: route.status, revision: route.revision, routeEpoch: route.routeEpoch },
    };
  } catch (error) {
    return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
  }
}

export interface HandoffClaimAuth {
  handoffContextId(workSessionId: string): string | undefined;
  hasCurrentHandoffClaim(handoff: ReviewHandoff): boolean;
}

export function createHandoffClaimAuth(config: BridgeConfig): HandoffClaimAuth {
  const routes = config.reviewRoutes;
  const handoffContextId = (workSessionId: string): string | undefined => {
    const route = routes?.getRouteBySession(workSessionId);
    return route ? reviewClaimContextId(config, route.mode) : undefined;
  };
  const hasCurrentHandoffClaim = (handoff: ReviewHandoff): boolean => {
    if (!isReviewer(config.principalRole)) return false;
    const route = routes?.getRouteBySession(handoff.workSessionId);
    if (!route || (route.status !== "active" && route.status !== "paused") || handoff.routeEpoch !== route.routeEpoch
      || handoff.status !== "claimed" || !handoff.claimExpiresAt || Date.parse(handoff.claimExpiresAt) <= Date.now()) return false;
    const contextId = reviewClaimContextId(config, route.mode);
    const principalId = config.principalId ?? `role:${config.principalRole ?? "reviewer"}`;
    if (!contextId || handoff.claimedByOwnerContextId !== contextId || handoff.claimedByPrincipalId !== principalId) return false;
    if (route.mode !== "pinned_conversation") {
      const thread = config.reviewThreads?.getForRoute(route.id, route.routeEpoch);
      return Boolean(thread && (thread.status === "active" || thread.status === "paused")
        && thread.reviewerPrincipalId === principalId && thread.reviewerContextId === contextId);
    }
    return true;
  };
  return { handoffContextId, hasCurrentHandoffClaim };
}
