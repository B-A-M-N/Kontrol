/**
 * RouteActivationCoordinator — owns the external-I/O two-phase activation
 * handoff for pinned native_cdp browser routes:
 *   1. Receives an explicit `PendingRouteActivation` minted by the materializer
 *      immediately after persisting the route + thread in `paused` state.
 *   2. Invokes `ReviewTargetCoordinator.bindConversationForActivation(...)`
 *      outside SQLite so CDP I/O never holds a database write lock.
 *   3. Atomically verifies ALL 7 activation invariants inside ONE SQLite
 *      transaction before transitioning BOTH `review_routes` and
 *      `review_threads` from `paused` to `active`:
 *        - route identity, status === "paused", exact routeEpoch, exact routeRevision
 *        - exact thread identity, status === "paused", exact threadRevision
 *        - exact browser profile and current browser generation
 *        - exact provider identity
 *        - verified conversation binding (`bound` + non-empty fingerprint)
 *        - authenticated owner principal
 *        - non-terminal work-session state
 *   4. On failure, records `review.route.activation_failed` and preserves the
 *      non-dispatchable `paused` route for explicit operator recovery.
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  reviewBrowserProfiles,
  reviewRoutes,
  reviewThreadMessages,
  reviewThreads,
  workSessions,
} from "../db/schema.js";
import type { EventStore } from "../event-log.js";
import type { ReviewRoute, ReviewRouteStore } from "../review-handoff/route-store.js";
import type { ReviewThread, ReviewThreadStore } from "../review-thread/thread-store.js";
import type { WebUiProjectProvider } from "../webui-projects/types.js";
import { TERMINAL_STATUSES } from "../review-workflow.js";

export interface PendingRouteActivation {
  routeId: string;
  routeEpoch: number;
  routeRevision: number;
  threadId: string;
  threadRevision: number;
  profileId: string;
  principalId: string;
  provider: WebUiProjectProvider;
  workSessionId: string;
}

export {
  classifyActivationCheckpoint,
  recoverPendingPinnedActivation,
  type ActivationCheckpoint,
} from "./activation-recovery.js";

export interface ActivationBrowserControllerPort {
  bindConversationForActivation(input: {
    pendingActivation: PendingRouteActivation;
    targetId: string;
  }): Promise<import("../review-browser/target-binding.js").ReviewerTabBinding & { boundThreadRevision: number }>;
  verifyBoundConversationForActivation(input: {
    pendingActivation: PendingRouteActivation;
  }): Promise<import("../review-browser/target-binding.js").ReviewerTabBinding & { boundThreadRevision: number }>;
}

export async function activatePinnedBrowserRoute(input: {
  database: DatabaseHandle;
  reviewRoutes: ReviewRouteStore;
  reviewThreads?: ReviewThreadStore;
  reviewBrowserController: ActivationBrowserControllerPort;
  eventStore?: Pick<EventStore, "appendEvent">;
  pendingActivation: PendingRouteActivation;
  targetId?: string;
}): Promise<{ route: ReviewRoute; thread?: ReviewThread }> {
  const { pendingActivation, targetId } = input;
  const db = input.database;

  const initialThread = db.db.select().from(reviewThreads)
    .where(eq(reviewThreads.id, pendingActivation.threadId)).get();
  if (!initialThread || initialThread.status !== "paused") {
    throw new Error(`route_activation_thread_conflict: Reviewer thread ${pendingActivation.threadId} is missing or not paused for activation.`);
  }
  if (initialThread.conversationBindingStatus === "bound") {
    throw new Error(
      `route_activation_operator_paused: Reviewer thread ${pendingActivation.threadId} already completed initial activation (status=bound); resume the paused route explicitly rather than re-running pinned activation.`,
    );
  }

  let expectedBoundThreadRevision: number;
  let boundBrowserGeneration: number;

  try {
    if (initialThread.conversationBindingStatus === "binding_verified" && initialThread.conversationFingerprint) {
      if (typeof input.reviewBrowserController.verifyBoundConversationForActivation !== "function") {
        throw new Error("route_activation_authority_unavailable: verifyBoundConversationForActivation is required to recover an interrupted binding_verified activation.");
      }
      const verified = await input.reviewBrowserController.verifyBoundConversationForActivation({
        pendingActivation,
      });
      expectedBoundThreadRevision = verified.boundThreadRevision;
      boundBrowserGeneration = verified.browserGeneration;
    } else {
      if (typeof input.reviewBrowserController.bindConversationForActivation !== "function") {
        throw new Error("route_activation_authority_unavailable: bindConversationForActivation is required for pinned browser activation.");
      }
      if (!targetId?.trim()) {
        throw new Error("route_activation_target_required: targetId is required when binding a binding_pending pinned route.");
      }
      const bound = await input.reviewBrowserController.bindConversationForActivation({
        pendingActivation,
        targetId,
      });
      expectedBoundThreadRevision = bound.boundThreadRevision;
      boundBrowserGeneration = bound.browserGeneration;
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    input.eventStore?.appendEvent({
      type: "review.route.activation_failed",
      sessionId: pendingActivation.workSessionId,
      payload: {
        routeId: pendingActivation.routeId,
        routeEpoch: pendingActivation.routeEpoch,
        revision: pendingActivation.routeRevision,
        status: "paused",
        reviewThreadId: pendingActivation.threadId,
        reason,
      },
    });
    throw error;
  }

  // Final atomic SQLite activation transaction verifying every invariant and
  // promoting `binding_verified` -> `bound` atomically with route + thread activation.
  const activationFailure = db.sqlite.transaction((): string | undefined => {
    const liveRoute = db.db.select().from(reviewRoutes)
      .where(eq(reviewRoutes.id, pendingActivation.routeId)).get();
    if (
      !liveRoute
      || liveRoute.status !== "paused"
      || liveRoute.routeEpoch !== pendingActivation.routeEpoch
      || liveRoute.revision !== pendingActivation.routeRevision
      || liveRoute.workSessionId !== pendingActivation.workSessionId
    ) {
      return `route_activation_conflict: Review route ${pendingActivation.routeId} changed concurrently before pinned conversation activation (expected paused epoch=${pendingActivation.routeEpoch} rev=${pendingActivation.routeRevision}).`;
    }
    if (liveRoute.ownerPrincipalId !== pendingActivation.principalId) {
      return `route_activation_owner_mismatch: Review route ${pendingActivation.routeId} owner changed before activation.`;
    }
    const liveProvider = (liveRoute.webuiProvider?.trim().toLowerCase() || "chatgpt") as WebUiProjectProvider;
    if (liveProvider !== pendingActivation.provider) {
      return `route_activation_provider_mismatch: Review route ${pendingActivation.routeId} provider "${liveProvider}" does not match pending activation provider "${pendingActivation.provider}".`;
    }
    if (liveRoute.deliveryTransport !== "native_cdp" || liveRoute.browserProfileId !== pendingActivation.profileId) {
      return `route_activation_profile_mismatch: Review route ${pendingActivation.routeId} profile changed before activation.`;
    }

    const workSession = db.db.select({ status: workSessions.status })
      .from(workSessions).where(eq(workSessions.id, pendingActivation.workSessionId)).get();
    if (!workSession || TERMINAL_STATUSES.has(workSession.status)) {
      return `route_activation_terminal_session: Work session ${pendingActivation.workSessionId} is missing or terminal (${workSession?.status ?? "missing"}); refusing to activate route.`;
    }

    const liveThread = db.db.select().from(reviewThreads)
      .where(eq(reviewThreads.id, pendingActivation.threadId)).get();
    if (
      !liveThread
      || liveThread.routeId !== liveRoute.id
      || liveThread.routeEpoch !== liveRoute.routeEpoch
      || liveThread.workSessionId !== liveRoute.workSessionId
      || liveThread.status !== "paused"
      || liveThread.browserProfileId !== pendingActivation.profileId
    ) {
      return `route_activation_thread_conflict: Reviewer thread ${pendingActivation.threadId} changed or is not paused for route ${liveRoute.id}.`;
    }
    if (liveThread.revision !== expectedBoundThreadRevision) {
      return `route_activation_thread_revision_conflict: Reviewer thread ${liveThread.id} revision (${liveThread.revision}) does not match bound revision (${expectedBoundThreadRevision}).`;
    }
    if (liveThread.conversationBindingStatus !== "binding_verified" || !liveThread.conversationFingerprint) {
      return `route_activation_unverified_binding: Reviewer thread ${liveThread.id} lacks a verified binding_verified checkpoint before activation (status=${liveThread.conversationBindingStatus}).`;
    }
    const profile = db.db.select().from(reviewBrowserProfiles)
      .where(eq(reviewBrowserProfiles.id, pendingActivation.profileId)).get();
    if (!profile || profile.ownerPrincipalId !== pendingActivation.principalId) {
      return `route_activation_profile_owner_mismatch: Browser profile ${pendingActivation.profileId} is missing or no longer owned by ${pendingActivation.principalId}.`;
    }
    if (liveThread.browserGeneration !== profile.generation || profile.generation !== boundBrowserGeneration) {
      return `route_activation_browser_generation_conflict: Browser profile ${profile.id} generation changed during activation (expected ${boundBrowserGeneration}, current ${profile.generation}).`;
    }

    const now = new Date().toISOString();
    const updatedRoute = db.db.update(reviewRoutes).set({
      status: "active",
      revision: liveRoute.revision + 1,
      updatedAt: now,
    }).where(and(
      eq(reviewRoutes.id, liveRoute.id),
      eq(reviewRoutes.status, "paused"),
      eq(reviewRoutes.routeEpoch, liveRoute.routeEpoch),
      eq(reviewRoutes.revision, liveRoute.revision),
    )).run();
    if (updatedRoute.changes !== 1) {
      return `route_activation_conflict: Review route ${liveRoute.id} lost activation compare-and-swap.`;
    }

    const updatedThread = db.db.update(reviewThreads).set({
      status: "active",
      conversationBindingStatus: "bound",
      revision: liveThread.revision + 1,
    }).where(and(
      eq(reviewThreads.id, liveThread.id),
      eq(reviewThreads.status, "paused"),
      eq(reviewThreads.conversationBindingStatus, "binding_verified"),
      eq(reviewThreads.revision, liveThread.revision),
    )).run();
    if (updatedThread.changes !== 1) {
      throw new Error(`route_activation_thread_conflict: Reviewer thread ${liveThread.id} lost activation compare-and-swap.`);
    }

    db.db.update(reviewThreadMessages).set({
      status: "queued",
      revision: liveThread.revision + 1,
      updatedAt: now,
    }).where(and(
      eq(reviewThreadMessages.threadId, liveThread.id),
      eq(reviewThreadMessages.status, "awaiting_activation"),
    )).run();

    return undefined;
  })();

  if (activationFailure) {
    input.eventStore?.appendEvent({
      type: "review.route.activation_failed",
      sessionId: pendingActivation.workSessionId,
      payload: {
        routeId: pendingActivation.routeId,
        routeEpoch: pendingActivation.routeEpoch,
        revision: pendingActivation.routeRevision,
        status: "paused",
        reviewThreadId: pendingActivation.threadId,
        reason: activationFailure,
      },
    });
    throw new Error(activationFailure);
  }

  const activatedRoute = input.reviewRoutes.getRouteBySession(pendingActivation.workSessionId);
  if (!activatedRoute) {
    throw new Error(`route_activation_missing: Review route ${pendingActivation.routeId} disappeared after activation.`);
  }
  const activatedThread = input.reviewThreads?.getById(pendingActivation.threadId);
  return { route: activatedRoute, thread: activatedThread };
}
