/**
 * ActivationCheckpoint classification & interrupted pinned-activation recovery.
 *
 * Keeps interrupted initial pinned activation (`binding_pending` / `binding_verified`)
 * structurally distinct from an intentional operator pause (`bound`) so recovery
 * never hijacks an operator-paused route.
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewThreads } from "../db/schema.js";
import type { EventStore } from "../event-log.js";
import type { ReviewRoute, ReviewRouteStore } from "../review-handoff/route-store.js";
import type { ReviewThread, ReviewThreadStore } from "../review-thread/thread-store.js";
import type { WebUiProjectProvider } from "../webui-projects/types.js";
import {
  activatePinnedBrowserRoute,
  type ActivationBrowserControllerPort,
  type PendingRouteActivation,
} from "./activation-coordinator.js";

export type ActivationCheckpoint =
  | "binding_pending"
  | "binding_verified"
  | "activation_committed"
  | "recovery_required";

export function classifyActivationCheckpoint(
  route: Pick<ReviewRoute, "status" | "deliveryTransport" | "mode">,
  thread?: {
    status: string;
    conversationBindingStatus?: string | null;
    conversationFingerprint?: string | null;
  },
): ActivationCheckpoint | "operator_paused" | "not_applicable" {
  if (route.deliveryTransport !== "native_cdp" || route.mode !== "pinned_conversation") {
    return "not_applicable";
  }
  if (route.status === "active" && thread?.status === "active" && thread.conversationBindingStatus === "bound") {
    return "activation_committed";
  }
  if (route.status === "paused" && thread?.status === "paused") {
    if (thread.conversationBindingStatus === "binding_verified" && Boolean(thread.conversationFingerprint)) {
      return "binding_verified";
    }
    if (thread.conversationBindingStatus === "binding_pending" || thread.conversationBindingStatus === "unbound") {
      return "binding_pending";
    }
    if (thread.conversationBindingStatus === "bound") {
      return "operator_paused";
    }
    return "recovery_required";
  }
  return "recovery_required";
}

/**
 * Resume an interrupted pinned native_cdp activation cleanly without conflating
 * it with an intentional operator pause (`conversationBindingStatus === "bound"`).
 */
export async function recoverPendingPinnedActivation(input: {
  database: DatabaseHandle;
  reviewRoutes: ReviewRouteStore;
  reviewThreads: ReviewThreadStore;
  reviewBrowserController: ActivationBrowserControllerPort;
  eventStore?: Pick<EventStore, "appendEvent">;
  workSessionId: string;
  actingPrincipalId: string;
  targetId?: string;
}): Promise<{
  route: ReviewRoute;
  thread?: ReviewThread;
  recoveredFrom: "binding_pending" | "binding_verified";
}> {
  const route = input.reviewRoutes.getRouteBySession(input.workSessionId);
  if (!route) {
    throw new Error(`route_activation_missing: No review route exists for work session ${input.workSessionId}.`);
  }
  if (route.ownerPrincipalId !== input.actingPrincipalId) {
    throw new Error(`route_activation_owner_mismatch: Principal ${input.actingPrincipalId} does not own route ${route.id}.`);
  }
  const thread = input.database.db.select().from(reviewThreads).where(and(
    eq(reviewThreads.routeId, route.id),
    eq(reviewThreads.routeEpoch, route.routeEpoch),
  )).get();
  const checkpoint = classifyActivationCheckpoint(route, thread);
  if (checkpoint === "operator_paused") {
    throw new Error(
      `route_activation_operator_paused: Route ${route.id} is intentionally paused after prior activation; resume it explicitly rather than re-running activation recovery.`,
    );
  }
  if (checkpoint !== "binding_pending" && checkpoint !== "binding_verified") {
    throw new Error(
      `route_activation_not_recoverable: Route ${route.id} is in checkpoint "${checkpoint}" and cannot run pending pinned activation recovery.`,
    );
  }
  if (!thread || !route.browserProfileId) {
    throw new Error(`route_activation_incomplete: Route ${route.id} is missing its paused thread or browser profile.`);
  }
  const pendingActivation: PendingRouteActivation = {
    routeId: route.id,
    routeEpoch: route.routeEpoch,
    routeRevision: route.revision,
    threadId: thread.id,
    threadRevision: thread.revision,
    profileId: route.browserProfileId,
    principalId: route.ownerPrincipalId,
    provider: (route.webuiProvider?.trim().toLowerCase() || "chatgpt") as WebUiProjectProvider,
    workSessionId: route.workSessionId,
  };
  const activated = await activatePinnedBrowserRoute({
    database: input.database,
    reviewRoutes: input.reviewRoutes,
    reviewThreads: input.reviewThreads,
    reviewBrowserController: input.reviewBrowserController,
    eventStore: input.eventStore,
    pendingActivation,
    ...(checkpoint === "binding_pending" ? { targetId: input.targetId } : {}),
  });
  return {
    route: activated.route,
    thread: activated.thread,
    recoveredFrom: checkpoint,
  };
}
