/**
 * Durable eligibility checks and CAS persistence for pinned reviewer
 * conversation bindings (R-006). Keeps SQLite state-transition logic separated
 * from CDP target attachment & remote identity observation.
 */
import { and, eq } from "drizzle-orm";
import {
  reviewRoutes,
  reviewThreadMessages,
  reviewThreads,
  webuiProjectBindings,
  workSessions,
} from "../../db/schema.js";
import type { PendingRouteActivation } from "../../review-routing/activation-coordinator.js";
import { TERMINAL_STATUSES } from "../../review-workflow.js";
import type {
  ProviderConversationObservation,
  WebUiBrowserProviderId,
} from "../provider-driver.js";
import type { BoundReviewerTarget } from "../target-binding.js";
import type { ReviewTargetCoordinatorDeps } from "./types.js";

export interface ValidatedBindingTargetRecord {
  profile: NonNullable<ReturnType<ReviewTargetCoordinatorDeps["profiles"]["get"]>>;
  thread: typeof reviewThreads.$inferSelect;
  route: typeof reviewRoutes.$inferSelect;
  provider: WebUiBrowserProviderId;
  expectedProjectKey?: string;
}

export function validateBindingEligibility(
  deps: ReviewTargetCoordinatorDeps,
  bindingInput: { profileId: string; reviewThreadId: string; principalId: string },
  pendingActivation?: PendingRouteActivation,
): ValidatedBindingTargetRecord {
  const { database, profiles, providers } = deps;
  const profile = profiles.get(bindingInput.profileId);
  if (!profile || profile.ownerPrincipalId !== bindingInput.principalId) {
    throw new Error("Reviewer browser profile owner authorization failed.");
  }
  const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, bindingInput.reviewThreadId)).get();
  if (!thread) throw new Error("Reviewer thread does not exist.");
  const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
  const actorAuthorizedForThread = thread.reviewerPrincipalId === bindingInput.principalId
    || (thread.reviewerPrincipalId === "webui-reviewer" && route?.ownerPrincipalId === bindingInput.principalId);
  if (pendingActivation) {
    const provider = (route?.webuiProvider?.trim().toLowerCase() || "chatgpt") as WebUiBrowserProviderId;
    const ws = route
      ? database.db.select({ status: workSessions.status }).from(workSessions).where(eq(workSessions.id, route.workSessionId)).get()
      : undefined;
    if (
      !route
      || route.id !== pendingActivation.routeId
      || route.status !== "paused"
      || route.routeEpoch !== pendingActivation.routeEpoch
      || route.revision !== pendingActivation.routeRevision
      || route.workSessionId !== pendingActivation.workSessionId
      || route.deliveryTransport !== "native_cdp"
      || route.browserProfileId !== profile.id
      || provider !== pendingActivation.provider
      || thread.id !== pendingActivation.threadId
      || thread.status !== "paused"
      || thread.routeEpoch !== pendingActivation.routeEpoch
      || thread.revision !== pendingActivation.threadRevision
      || thread.browserProfileId !== profile.id
      || !actorAuthorizedForThread
      || !ws
      || TERMINAL_STATUSES.has(ws.status)
    ) {
      throw new Error("Pending route activation is stale, mismatched, or ineligible for browser binding.");
    }
  } else if (
    !route
    || route.status !== "active"
    || route.routeEpoch !== thread.routeEpoch
    || route.deliveryTransport !== "native_cdp"
    || route.browserProfileId !== profile.id
    || thread.status !== "active"
    || !actorAuthorizedForThread
  ) {
    throw new Error("Reviewer thread, route, profile, or authenticated principal is not eligible for browser binding.");
  }
  if (route.mode !== "pinned_conversation") {
    throw new Error("Persistent conversation binding is only valid for pinned_conversation routes.");
  }
  const provider = (route.webuiProvider?.trim().toLowerCase() || "chatgpt") as WebUiBrowserProviderId;
  const driver = providers.require(provider);
  if (!driver.capabilities.supportsPinnedConversationBinding) {
    throw new Error(`WebUI provider "${provider}" does not support pinned conversation binding.`);
  }
  let expectedProjectKey: string | undefined;
  if (route.webuiProjectBindingId) {
    if (!driver.capabilities.supportsProjectPolicy) {
      throw new Error(`WebUI provider "${provider}" does not support verified WebUI Project policy bindings.`);
    }
    const projBinding = database.db.select().from(webuiProjectBindings)
      .where(eq(webuiProjectBindings.id, route.webuiProjectBindingId)).get();
    if (!projBinding || projBinding.status !== "active" || !projBinding.webuiProjectKey) {
      throw new Error("Bound WebUI Project is not active; cannot bind pinned conversation.");
    }
    expectedProjectKey = projBinding.webuiProjectKey;
  }
  return { profile, thread, route, provider, expectedProjectKey };
}

export function validatePendingActivationRecord(
  deps: ReviewTargetCoordinatorDeps,
  pendingActivation: PendingRouteActivation,
): ValidatedBindingTargetRecord {
  const { database, profiles, providers } = deps;
  const profile = profiles.get(pendingActivation.profileId);
  if (!profile || profile.ownerPrincipalId !== pendingActivation.principalId) {
    throw new Error("Reviewer browser profile owner authorization failed.");
  }
  const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, pendingActivation.threadId)).get();
  const route = thread ? database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get() : undefined;
  const ws = route
    ? database.db.select({ status: workSessions.status }).from(workSessions).where(eq(workSessions.id, route.workSessionId)).get()
    : undefined;
  const provider = (route?.webuiProvider?.trim().toLowerCase() || "chatgpt") as WebUiBrowserProviderId;
  if (
    !thread
    || !route
    || route.id !== pendingActivation.routeId
    || route.status !== "paused"
    || route.routeEpoch !== pendingActivation.routeEpoch
    || route.revision !== pendingActivation.routeRevision
    || route.workSessionId !== pendingActivation.workSessionId
    || route.deliveryTransport !== "native_cdp"
    || route.mode !== "pinned_conversation"
    || route.browserProfileId !== profile.id
    || route.ownerPrincipalId !== pendingActivation.principalId
    || provider !== pendingActivation.provider
    || thread.status !== "paused"
    || thread.routeEpoch !== pendingActivation.routeEpoch
    || thread.revision !== pendingActivation.threadRevision
    || thread.browserProfileId !== profile.id
    || thread.conversationBindingStatus !== "binding_verified"
    || !thread.conversationUrl
    || !thread.conversationKey
    || !thread.conversationFingerprint
    || !ws
    || TERMINAL_STATUSES.has(ws.status)
  ) {
    throw new Error("Pending route activation is not in a recoverable binding_verified state.");
  }
  const driver = providers.require(provider);
  if (!driver.capabilities.supportsPinnedConversationBinding) {
    throw new Error(`WebUI provider "${provider}" does not support pinned conversation binding.`);
  }
  let expectedProjectKey: string | undefined;
  if (route.webuiProjectBindingId) {
    const projBinding = database.db.select().from(webuiProjectBindings)
      .where(eq(webuiProjectBindings.id, route.webuiProjectBindingId)).get();
    if (!projBinding || projBinding.status !== "active" || !projBinding.webuiProjectKey) {
      throw new Error("Bound WebUI Project is not active; cannot verify pinned activation conversation.");
    }
    expectedProjectKey = projBinding.webuiProjectKey;
  }
  return { profile, thread, route, provider, expectedProjectKey };
}

export function commitBoundConversationCas(
  deps: ReviewTargetCoordinatorDeps,
  params: {
    thread: typeof reviewThreads.$inferSelect;
    profileId: string;
    browserGeneration: number;
    provider: WebUiBrowserProviderId;
    boundTarget: BoundReviewerTarget;
    canonical: ProviderConversationObservation;
    bindingRevision: number;
    targetBindingStatus: "bound" | "binding_verified";
    nextThreadRevision: number;
    pendingActivation?: PendingRouteActivation;
  },
): "committed" | "active_turn" | "pending_activation_stale" | "thread_revision_conflict" {
  const { database } = deps;
  const { thread, pendingActivation, boundTarget, canonical } = params;
  return database.sqlite.transaction(() => {
    if (pendingActivation) {
      const currentRoute = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, pendingActivation.routeId)).get();
      const currentWs = database.db.select({ status: workSessions.status }).from(workSessions).where(eq(workSessions.id, pendingActivation.workSessionId)).get();
      if (
        !currentRoute
        || currentRoute.status !== "paused"
        || currentRoute.routeEpoch !== pendingActivation.routeEpoch
        || currentRoute.revision !== pendingActivation.routeRevision
        || !currentWs
        || TERMINAL_STATUSES.has(currentWs.status)
      ) {
        return "pending_activation_stale" as const;
      }
    }
    const activeTurn = database.sqlite.prepare(`select id from review_browser_turns
      where review_thread_id = ? and state in
        ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain')
      limit 1`).get(thread.id);
    if (activeTurn) return "active_turn" as const;
    const updated = database.db.update(reviewThreads).set({
      reviewerBindingId: thread.reviewerBindingId ?? `reviewer_binding_${thread.id}`,
      browserProfileId: params.profileId,
      browserGeneration: params.browserGeneration,
      browserTargetId: boundTarget.targetId,
      browserCdpSessionId: boundTarget.sessionId,
      conversationUrl: canonical.conversationUrl,
      conversationKey: canonical.conversationKey,
      conversationFingerprint: canonical.conversationFingerprint,
      conversationBindingRevision: params.bindingRevision,
      conversationBindingStatus: params.targetBindingStatus,
      conversationBindingAssurance: "browser_observed",
      bindingGeneration: (thread.bindingGeneration ?? 0) + 1,
      revision: params.nextThreadRevision,
    }).where(and(
      eq(reviewThreads.id, thread.id),
      eq(reviewThreads.revision, thread.revision),
      eq(reviewThreads.status, pendingActivation ? "paused" : "active"),
    )).run();
    if (updated.changes !== 1) return "thread_revision_conflict" as const;
    if (!pendingActivation) {
      const messages = database.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.threadId, thread.id)).all();
      for (const message of messages) {
        if (message.status === "queued") {
          deps.dispatchOutbox?.enqueue({
            eventType: "reviewer.browser_turn.ready",
            aggregateId: message.id,
            aggregateRevision: message.revision,
            payload: {
              messageId: message.id,
              threadId: thread.id,
              profileId: params.profileId,
              provider: params.provider,
              routeEpoch: thread.routeEpoch,
              revision: message.revision,
            },
          });
        }
      }
    }
    return "committed" as const;
  })();
}

export function commitActivationVerificationCas(
  deps: ReviewTargetCoordinatorDeps,
  params: {
    threadId: string;
    expectedRevision: number;
    browserGeneration: number;
    targetId: string;
    cdpSessionId: string;
    nextThreadRevision: number;
  },
): boolean {
  const updated = deps.database.db.update(reviewThreads).set({
    browserGeneration: params.browserGeneration,
    browserTargetId: params.targetId,
    browserCdpSessionId: params.cdpSessionId,
    revision: params.nextThreadRevision,
  }).where(and(
    eq(reviewThreads.id, params.threadId),
    eq(reviewThreads.status, "paused"),
    eq(reviewThreads.conversationBindingStatus, "binding_verified"),
    eq(reviewThreads.revision, params.expectedRevision),
  )).run();
  return updated.changes === 1;
}

export function markBindingRecoveryRequired(
  deps: ReviewTargetCoordinatorDeps,
  reviewThreadId: string,
  reason: string,
): void {
  if (!["wrong_conversation", "target_ambiguous", "recovery_required"].includes(reason)) {
    throw new Error("Only an exact-conversation identity failure can require binding recovery.");
  }
  const thread = deps.database.db.select().from(reviewThreads).where(eq(reviewThreads.id, reviewThreadId)).get();
  if (!thread || thread.conversationBindingStatus !== "bound") return;
  deps.database.db.update(reviewThreads)
    .set({ conversationBindingStatus: "recovery_required", revision: thread.revision + 1 })
    .where(and(
      eq(reviewThreads.id, thread.id),
      eq(reviewThreads.revision, thread.revision),
      eq(reviewThreads.conversationBindingStatus, "bound"),
    ))
    .run();
}
