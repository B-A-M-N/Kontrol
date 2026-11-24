/**
 * ReviewTargetCoordinator — single owner of live thread target bindings
 * (`bindings`), pinned conversation attachment (`bindConversation`), exact
 * thread restoration (`restoreThread`), fresh turn target provisioning
 * (`createFreshTurnTarget`), and post-settlement target cleanup.
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  reviewBrowserTurns,
  reviewRoutes,
  reviewThreadMessages,
  reviewThreads,
  webuiProjectBindings,
  workSessions,
} from "../db/schema.js";
import type { PendingRouteActivation } from "../review-routing/activation-coordinator.js";
import { TERMINAL_STATUSES } from "../review-workflow.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import { BrowserReadinessError, type BrowserReadiness } from "./chatgpt-page-driver.js";
import type {
  ProviderBrowserContext,
  ProviderTurnHandle,
  WebUiBrowserProviderId,
  WebUiProviderRegistry,
} from "./provider-driver.js";
import type {
  ReviewerBrowserAuthState,
  ReviewerBrowserProfileStore,
} from "./profile-store.js";
import {
  discoverReviewerTargets,
  ReviewerTargetError,
  type BoundReviewerTarget,
  type ReviewerTabBinding,
} from "./target-binding.js";
import type { BrowserProcessSupervisor } from "./browser-process-supervisor.js";
import { matchesProviderOrigin, type BrowserAuthCoordinator } from "./browser-auth-coordinator.js";
import type { WebUiProjectBinding } from "../webui-projects/types.js";

const AUTH_BLOCKED_STATUSES = new Set([
  "login_required",
  "verification_required",
  "identity_provider_rejected",
  "identity_provider_unsupported_browser",
  "session_expired",
  "authentication_handoff_failed",
  "connector_authorization_required",
]);
const REVIEW_TURN_EVENT = "reviewer.browser_turn.ready";
const AUTH_SUSPENSION_PREFIX = "review_browser_auth_suspended:";
const BINDING_SUSPENSION_PREFIX = "reviewer.browser_binding_suspended:";

export interface ReviewTargetCoordinatorDeps {
  database: DatabaseHandle;
  profiles: ReviewerBrowserProfileStore;
  providers: WebUiProviderRegistry;
  supervisor: BrowserProcessSupervisor;
  auth: BrowserAuthCoordinator;
  dispatchOutbox?: DispatchOutbox;
  freshTurnAuthTimeoutMs?: number;
}

export interface ReviewTargetCoordinator {
  clearBindingsForProfile(profileId: string): void;
  clearAllBindings(): void;
  bindConversation(input: {
    profileId: string;
    reviewThreadId: string;
    targetId: string;
    principalId: string;
  }): Promise<ReviewerTabBinding>;
  bindConversationForActivation(input: {
    pendingActivation: PendingRouteActivation;
    targetId: string;
  }): Promise<ReviewerTabBinding & { boundThreadRevision: number }>;
  verifyBoundConversationForActivation(input: {
    pendingActivation: PendingRouteActivation;
  }): Promise<ReviewerTabBinding & { boundThreadRevision: number }>;
  requireBindingRecovery(reviewThreadId: string, reason: string): void;
  restoreThread(reviewThreadId: string): Promise<ProviderTurnHandle & { readiness?: { status: "ready" | "generation_active" } }>;
  createFreshTurnTarget(input: {
    profileId: string;
    attemptId: string;
    principalId?: string;
    projectBinding?: {
      id: string;
      webuiProjectKey?: string;
      webuiProjectUrl?: string;
      projectFingerprint?: string;
      contextPolicyVersion: number;
      contextPolicySha256: string;
    };
  }): Promise<ProviderTurnHandle>;
  closeFreshTurnTarget(profileId: string, targetId: string): Promise<boolean>;
}

export function createReviewTargetCoordinator(deps: ReviewTargetCoordinatorDeps): ReviewTargetCoordinator {
  const { database, profiles, providers, supervisor, auth } = deps;
  const bindings = new Map<string, BoundReviewerTarget>();

  function clearBindingsForProfile(profileId: string): void {
    for (const [threadId] of bindings) {
      const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, threadId)).get();
      if (thread?.browserProfileId === profileId) bindings.delete(threadId);
    }
  }

  async function bindConversationInternal(
    bindingInput: {
      profileId: string;
      reviewThreadId: string;
      targetId: string;
      principalId: string;
    },
    pendingActivation?: PendingRouteActivation,
  ): Promise<ReviewerTabBinding & { boundThreadRevision: number }> {
    let profile = profiles.get(bindingInput.profileId);
    if (!profile || profile.ownerPrincipalId !== bindingInput.principalId) {
      throw new Error("Reviewer browser profile owner authorization failed.");
    }
    const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, bindingInput.reviewThreadId)).get();
    if (!thread) throw new Error("Reviewer thread does not exist.");
    const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
    const actorAuthorizedForThread = thread.reviewerPrincipalId === bindingInput.principalId
      || (thread.reviewerPrincipalId === "webui-reviewer" && route?.ownerPrincipalId === bindingInput.principalId);
    if (pendingActivation) {
      // Explicitly authorized pending-activation binding: verify EVERY field of
      // the pending activation record and reject terminal work sessions.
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
    const chrome = supervisor.getProcess(profile.id);
    if (!chrome) throw new Error("Reviewer browser profile is not running.");
    const prior = thread.conversationBindingStatus;
    if ((prior === "bound" || prior === "binding_verified") && thread.conversationFingerprint) {
      throw new Error("This reviewer thread already owns a verified conversation; use exact restoration or activation verification.");
    }
    const revision = (thread.conversationBindingRevision ?? 0) + 1;

    if (!bindingInput.targetId.trim()) throw new ReviewerTargetError("no_target", "An exact reviewer tab target ID is required.");
    const info = (await discoverReviewerTargets(chrome.cdp)).filter((target) => target.targetId === bindingInput.targetId);
    if (info.length !== 1) throw new ReviewerTargetError("no_target", "The explicitly selected reviewer tab is no longer available.");
    if (/^https:\/\/accounts\.google\.com\//i.test(info[0]!.url) && !matchesProviderOrigin(info[0]!.url, driver.authenticationStartUrl())) {
      auth.recordProviderAuthObservation(profile.id, provider, "auth_blocked", false);
      throw new ReviewerTargetError("identity_provider_rejected", "The selected tab is on the identity provider; use manual authentication before binding a conversation.");
    }
    const canonical = driver.canonicalConversationIdentity(info[0]!.url);
    if (!canonical || canonical.provider !== provider || !canonical.conversationKey || !canonical.conversationFingerprint) {
      throw new ReviewerTargetError("wrong_conversation", `Reviewer binding requires one canonical ${provider} conversation URL.`);
    }
    if (expectedProjectKey && canonical.projectId !== expectedProjectKey) {
      throw new ReviewerTargetError(
        "project_conversation_mismatch",
        `Selected conversation belongs to project "${canonical.projectId ?? "none"}", not bound WebUI Project "${expectedProjectKey}".`,
      );
    }
    const attached = await chrome.cdp.send<{ sessionId?: string }>("Target.attachToTarget", { targetId: bindingInput.targetId, flatten: true });
    if (typeof attached.sessionId !== "string" || !attached.sessionId) {
      throw new ReviewerTargetError("no_target", "Chromium did not attach a CDP session to the selected tab.");
    }
    const attachedSessionId = attached.sessionId;
    const rechecked = (await discoverReviewerTargets(chrome.cdp)).find((target) => target.targetId === bindingInput.targetId);
    if (rechecked && /^https:\/\/accounts\.google\.com\//i.test(rechecked.url) && !matchesProviderOrigin(rechecked.url, driver.authenticationStartUrl())) {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId: attachedSessionId }).catch(() => undefined);
      auth.recordProviderAuthObservation(profile.id, provider, "auth_blocked", false);
      throw new ReviewerTargetError("identity_provider_rejected", "The selected tab navigated to the identity provider while Kontrol was attaching.");
    }
    const recheckedCanonical = rechecked ? driver.canonicalConversationIdentity(rechecked.url) : undefined;
    if (
      !rechecked
      || !recheckedCanonical
      || recheckedCanonical.conversationKey !== canonical.conversationKey
      || recheckedCanonical.conversationFingerprint !== canonical.conversationFingerprint
    ) {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId: attachedSessionId }).catch(() => undefined);
      throw new ReviewerTargetError("wrong_conversation", "The reviewer tab navigated while Kontrol was attaching.");
    }
    if (expectedProjectKey && recheckedCanonical.projectId !== expectedProjectKey) {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId: attachedSessionId }).catch(() => undefined);
      throw new ReviewerTargetError(
        "project_conversation_mismatch",
        `The reviewer tab moved to project "${recheckedCanonical.projectId ?? "none"}" while attaching.`,
      );
    }

    const boundTarget: BoundReviewerTarget = {
      targetId: bindingInput.targetId,
      sessionId: attachedSessionId,
      conversationUrl: canonical.conversationUrl,
      conversationKey: canonical.conversationKey,
      ...(canonical.projectId ? { projectKey: canonical.projectId } : {}),
      browserGeneration: profile.generation,
    };
    const targetBindingStatus = pendingActivation ? "binding_verified" : "bound";
    const binding: ReviewerTabBinding = {
      profileId: profile.id,
      reviewThreadId: thread.id,
      conversationUrl: canonical.conversationUrl,
      conversationKey: canonical.conversationKey,
      ...(canonical.projectId ? { projectKey: canonical.projectId } : {}),
      browserGeneration: profile.generation,
      targetId: bindingInput.targetId,
      cdpSessionId: attachedSessionId,
      bindingRevision: revision,
      status: targetBindingStatus,
    };

    await chrome.cdp.send("Page.enable", {}, attachedSessionId);
    await chrome.cdp.send("Runtime.enable", {}, attachedSessionId);
    const context: ProviderBrowserContext = {
      profileId: profile.id,
      browserGeneration: profile.generation,
      cdp: chrome.cdp,
      targetId: bindingInput.targetId,
      sessionId: attachedSessionId,
    };
    const restored = await driver.restoreConversation({
      context,
      conversationUrl: canonical.conversationUrl,
      expectedConversationKey: canonical.conversationKey,
      ...(expectedProjectKey ? { expectedProjectId: expectedProjectKey } : {}),
    });
    if (!restored.ok || !restored.observation || restored.observation.conversationKey !== canonical.conversationKey) {
      const failureReason = restored.reason ?? "wrong_conversation";
      if (AUTH_BLOCKED_STATUSES.has(failureReason)) {
        auth.recordProviderAuthObservation(
          profile.id,
          provider,
          failureReason === "login_required" ? "manual_auth_required" : "auth_blocked",
          false,
        );
      }
      await chrome.cdp.send("Target.detachFromTarget", { sessionId: attachedSessionId }).catch(() => undefined);
      throw new Error(`The selected conversation is not currently authenticated and ready: ${failureReason}.`);
    }
    auth.recordProviderAuthObservation(profile.id, provider, "authenticated", true);
    profile = profiles.transition({
      profileId: profile.id,
      expectedGeneration: profile.generation,
      status: restored.generationActive ? "busy" : "ready",
    });
    const nextThreadRevision = thread.revision + 1;
    const committed = database.sqlite.transaction(() => {
      if (pendingActivation) {
        // Re-validate pending activation currency inside SQLite before committing binding.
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
        browserProfileId: profile.id,
        browserGeneration: profile.generation,
        browserTargetId: boundTarget.targetId,
        browserCdpSessionId: boundTarget.sessionId,
        conversationUrl: canonical.conversationUrl,
        conversationKey: canonical.conversationKey,
        conversationFingerprint: canonical.conversationFingerprint,
        conversationBindingRevision: revision,
        conversationBindingStatus: targetBindingStatus,
        conversationBindingAssurance: "browser_observed",
        bindingGeneration: (thread.bindingGeneration ?? 0) + 1,
        revision: nextThreadRevision,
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
              payload: { messageId: message.id, threadId: thread.id, profileId: profile.id, provider: driver.provider, routeEpoch: thread.routeEpoch, revision: message.revision },
            });
          }
        }
      }
      return "committed" as const;
    })();
    if (committed !== "committed") {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId: boundTarget.sessionId }).catch(() => undefined);
      if (committed === "active_turn") throw new Error("Reviewer conversation binding is fenced by an active browser turn.");
      if (committed === "pending_activation_stale") throw new Error("Pending route activation changed or session became terminal before browser binding committed.");
      throw new Error("Reviewer conversation binding lost its thread revision compare-and-swap.");
    }
    bindings.set(thread.id, boundTarget);
    if (deps.dispatchOutbox?.resumeSuspendedForProfileProvider) {
      deps.dispatchOutbox.resumeSuspendedForProfileProvider(REVIEW_TURN_EVENT, profile.id, driver.provider, AUTH_SUSPENSION_PREFIX);
    } else {
      deps.dispatchOutbox?.resumeSuspended(REVIEW_TURN_EVENT, "profileId", profile.id, AUTH_SUSPENSION_PREFIX);
    }
    deps.dispatchOutbox?.resumeSuspended(REVIEW_TURN_EVENT, "threadId", thread.id, BINDING_SUSPENSION_PREFIX);
    return { ...binding, boundThreadRevision: nextThreadRevision };
  }

  async function bindConversation(bindingInput: {
    profileId: string;
    reviewThreadId: string;
    targetId: string;
    principalId: string;
  }): Promise<ReviewerTabBinding> {
    const { boundThreadRevision: _ignored, ...binding } = await bindConversationInternal(bindingInput, undefined);
    return binding;
  }

  async function bindConversationForActivation(input: {
    pendingActivation: PendingRouteActivation;
    targetId: string;
  }): Promise<ReviewerTabBinding & { boundThreadRevision: number }> {
    return bindConversationInternal(
      {
        profileId: input.pendingActivation.profileId,
        reviewThreadId: input.pendingActivation.threadId,
        targetId: input.targetId,
        principalId: input.pendingActivation.principalId,
      },
      input.pendingActivation,
    );
  }

  async function verifyBoundConversationForActivation(input: {
    pendingActivation: PendingRouteActivation;
  }): Promise<ReviewerTabBinding & { boundThreadRevision: number }> {
    const { pendingActivation } = input;
    let profile = profiles.get(pendingActivation.profileId);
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
    const expectedIdentity = driver.canonicalConversationIdentity(thread.conversationUrl);
    if (
      !expectedIdentity
      || expectedIdentity.provider !== provider
      || expectedIdentity.conversationKey !== thread.conversationKey
      || expectedIdentity.conversationFingerprint !== thread.conversationFingerprint
    ) {
      throw new Error("Saved pending-activation conversation identity does not match its canonical URL and fingerprint.");
    }
    if (expectedProjectKey && expectedIdentity.projectId !== expectedProjectKey) {
      throw new ReviewerTargetError("project_conversation_mismatch", "Saved pending-activation conversation does not belong to the bound WebUI Project.");
    }
    if (!supervisor.hasProcess(profile.id)) profile = await supervisor.startProfile(profile.id);
    const chrome = supervisor.getProcess(profile.id)!;
    const allTargets = await discoverReviewerTargets(chrome.cdp);
    let selected = thread.browserTargetId
      ? allTargets.find((candidate) => candidate.targetId === thread.browserTargetId)
      : undefined;
    const selectedIdentity = selected ? driver.canonicalConversationIdentity(selected.url) : undefined;
    if (selected && (!selectedIdentity || selectedIdentity.conversationFingerprint !== expectedIdentity.conversationFingerprint)) {
      selected = undefined;
    }
    if (!selected) {
      const matches = allTargets.filter(
        (candidate) => driver.canonicalConversationIdentity(candidate.url)?.conversationFingerprint === expectedIdentity.conversationFingerprint,
      );
      if (matches.length > 1) {
        throw new ReviewerTargetError("target_ambiguous", "More than one browser tab displays the pending-activation conversation.");
      }
      selected = matches[0];
    }
    if (!selected) {
      const created = await chrome.cdp.send<{ targetId?: string }>("Target.createTarget", {
        url: expectedIdentity.conversationUrl,
        ...(chrome.attachedExternal ? { background: true } : {}),
      });
      if (!created.targetId) {
        throw new ReviewerTargetError("no_target", "Chromium could not reopen the exact pending-activation conversation.");
      }
      selected = { targetId: created.targetId, url: expectedIdentity.conversationUrl, title: "" };
    }
    const attached = await chrome.cdp.send<{ sessionId?: string }>("Target.attachToTarget", { targetId: selected.targetId, flatten: true });
    if (typeof attached.sessionId !== "string" || !attached.sessionId) {
      throw new ReviewerTargetError("no_target", "Chromium did not attach a CDP session while verifying pending activation.");
    }
    const attachedSessionId = attached.sessionId;
    await chrome.cdp.send("Page.enable", {}, attachedSessionId);
    await chrome.cdp.send("Runtime.enable", {}, attachedSessionId);
    const context: ProviderBrowserContext = {
      profileId: profile.id,
      browserGeneration: profile.generation,
      cdp: chrome.cdp,
      targetId: selected.targetId,
      sessionId: attachedSessionId,
    };
    const restored = await driver.restoreConversation({
      context,
      conversationUrl: expectedIdentity.conversationUrl,
      expectedConversationKey: expectedIdentity.conversationKey,
      ...(expectedProjectKey ? { expectedProjectId: expectedProjectKey } : {}),
    });
    if (
      !restored.ok
      || !restored.observation
      || restored.observation.conversationKey !== expectedIdentity.conversationKey
      || restored.observation.conversationFingerprint !== thread.conversationFingerprint
    ) {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId: attachedSessionId }).catch(() => undefined);
      throw new Error(`Pending activation conversation could not be re-verified: ${restored.reason ?? "wrong_conversation"}.`);
    }
    auth.recordProviderAuthObservation(profile.id, provider, "authenticated", true);
    profile = profiles.transition({
      profileId: profile.id,
      expectedGeneration: profile.generation,
      status: restored.generationActive ? "busy" : "ready",
    });
    const nextThreadRevision = thread.revision + 1;
    const updated = database.db.update(reviewThreads).set({
      browserGeneration: profile.generation,
      browserTargetId: selected.targetId,
      browserCdpSessionId: attachedSessionId,
      revision: nextThreadRevision,
    }).where(and(
      eq(reviewThreads.id, thread.id),
      eq(reviewThreads.status, "paused"),
      eq(reviewThreads.conversationBindingStatus, "binding_verified"),
      eq(reviewThreads.revision, thread.revision),
    )).run();
    if (updated.changes !== 1) {
      await chrome.cdp.send("Target.detachFromTarget", { sessionId: attachedSessionId }).catch(() => undefined);
      throw new Error("Pending activation verification lost its thread revision compare-and-swap.");
    }
    bindings.set(thread.id, {
      targetId: selected.targetId,
      sessionId: attachedSessionId,
      conversationUrl: expectedIdentity.conversationUrl,
      conversationKey: expectedIdentity.conversationKey,
      ...(expectedProjectKey ? { projectKey: expectedProjectKey } : {}),
      browserGeneration: profile.generation,
    });
    return {
      profileId: profile.id,
      reviewThreadId: thread.id,
      conversationUrl: expectedIdentity.conversationUrl,
      conversationKey: expectedIdentity.conversationKey,
      ...(expectedProjectKey ? { projectKey: expectedProjectKey } : {}),
      browserGeneration: profile.generation,
      targetId: selected.targetId,
      cdpSessionId: attachedSessionId,
      bindingRevision: thread.conversationBindingRevision ?? 1,
      status: "binding_verified",
      boundThreadRevision: nextThreadRevision,
    };
  }

  function requireBindingRecovery(reviewThreadId: string, reason: string): void {
    if (!["wrong_conversation", "target_ambiguous", "recovery_required"].includes(reason)) {
      throw new Error("Only an exact-conversation identity failure can require binding recovery.");
    }
    const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, reviewThreadId)).get();
    if (!thread || thread.conversationBindingStatus !== "bound") return;
    database.db.update(reviewThreads).set({ conversationBindingStatus: "recovery_required", revision: thread.revision + 1 })
      .where(and(eq(reviewThreads.id, thread.id), eq(reviewThreads.revision, thread.revision), eq(reviewThreads.conversationBindingStatus, "bound"))).run();
  }

  async function restoreThread(reviewThreadId: string): Promise<ProviderTurnHandle & { readiness?: { status: "ready" | "generation_active" } }> {
    const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, reviewThreadId)).get();
    if (!thread || thread.status !== "active") throw new Error("Reviewer conversation thread is not active.");
    if (
      thread.conversationBindingStatus !== "bound"
      || !thread.browserProfileId
      || !thread.conversationUrl
      || !thread.conversationKey
      || !thread.conversationFingerprint
    ) {
      throw new ReviewerTargetError("recovery_required", "Reviewer conversation requires explicit binding recovery.");
    }
    const route = database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
    if (
      !route
      || route.status !== "active"
      || route.routeEpoch !== thread.routeEpoch
      || route.deliveryTransport !== "native_cdp"
      || route.browserProfileId !== thread.browserProfileId
    ) {
      throw new Error("Review route changed; browser conversation is fenced.");
    }
    let profile = profiles.get(thread.browserProfileId);
    if (!profile) throw new Error("Bound reviewer browser profile is unavailable.");
    let expectedProjectKey: string | undefined;
    if (route.webuiProjectBindingId) {
      const projBinding = database.db.select().from(webuiProjectBindings)
        .where(eq(webuiProjectBindings.id, route.webuiProjectBindingId)).get();
      if (!projBinding || projBinding.status !== "active" || !projBinding.webuiProjectKey) {
        throw new ReviewerTargetError("project_conversation_mismatch", "Bound WebUI Project is not active; refusing to restore pinned conversation.");
      }
      expectedProjectKey = projBinding.webuiProjectKey;
    }
    if (!supervisor.hasProcess(profile.id)) profile = await supervisor.startProfile(profile.id);
    const chrome = supervisor.getProcess(profile.id)!;
    const provider = (route.webuiProvider || "chatgpt") as WebUiBrowserProviderId;
    const driver = providers.require(provider);
    if (route.webuiProjectBindingId && !driver.capabilities.supportsProjectPolicy) {
      throw new ReviewerTargetError("project_conversation_mismatch", `WebUI provider "${provider}" cannot verify the bound project policy.`);
    }
    const expectedIdentity = driver.canonicalConversationIdentity(thread.conversationUrl);
    if (
      !expectedIdentity
      || expectedIdentity.provider !== provider
      || expectedIdentity.conversationKey !== thread.conversationKey
      || expectedIdentity.conversationFingerprint !== thread.conversationFingerprint
    ) {
      throw new Error("Saved provider conversation identity does not match its canonical URL and fingerprint.");
    }
    if (expectedProjectKey && expectedIdentity.projectId !== expectedProjectKey) {
      throw new ReviewerTargetError("project_conversation_mismatch", "Saved provider conversation does not belong to the bound WebUI Project.");
    }
    const key = expectedIdentity.conversationKey;
    let target: BoundReviewerTarget;
    try {
      const allTargets = await discoverReviewerTargets(chrome.cdp);
      let selected = thread.browserTargetId
        ? allTargets.find((candidate) => candidate.targetId === thread.browserTargetId)
        : undefined;
      if (selected && (selected.url === "about:blank" || selected.url.startsWith("chrome://newtab"))) {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline && selected.url !== thread.conversationUrl) {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
          const refreshed = (await discoverReviewerTargets(chrome.cdp)).find((candidate) => candidate.targetId === selected!.targetId);
          if (!refreshed) throw new ReviewerTargetError("navigation_unconfirmed", "The bound provider tab disappeared during navigation recovery.");
          selected = refreshed;
          if (selected.url !== "about:blank" && !selected.url.startsWith("chrome://newtab") && !driver.canonicalConversationIdentity(selected.url)) break;
        }
        if (selected.url === "about:blank" || selected.url.startsWith("chrome://newtab")) {
          throw new ReviewerTargetError("navigation_unconfirmed", "The bound provider tab did not restore its conversation before the deadline.");
        }
      }
      if (selected && /^https:\/\/accounts\.google\.com\//i.test(selected.url) && !matchesProviderOrigin(selected.url, driver.authenticationStartUrl())) {
        auth.recordProviderAuthObservation(profile.id, provider, "auth_blocked", false);
        throw new BrowserReadinessError("identity_provider_rejected");
      }
      const selectedIdentity = selected ? driver.canonicalConversationIdentity(selected.url) : undefined;
      if (selected && (!selectedIdentity || selectedIdentity.conversationFingerprint !== expectedIdentity.conversationFingerprint)) {
        throw new ReviewerTargetError("wrong_conversation", "The saved browser target no longer displays its bound provider conversation.");
      }
      if (!selected) {
        const matches = allTargets.filter((candidate) => driver.canonicalConversationIdentity(candidate.url)?.conversationFingerprint === expectedIdentity.conversationFingerprint);
        if (matches.length > 1) throw new ReviewerTargetError("target_ambiguous", "More than one browser tab displays the bound provider conversation.");
        selected = matches[0];
      }
      if (!selected) {
        const created = await chrome.cdp.send<{ targetId?: string }>("Target.createTarget", {
          url: expectedIdentity.conversationUrl,
          ...(chrome.attachedExternal ? { background: true } : {}),
        });
        if (!created.targetId) throw new ReviewerTargetError("no_target", "Chromium could not restore the exact provider conversation.");
        selected = { targetId: created.targetId, url: thread.conversationUrl, title: "" };
      }
      const attached = await chrome.cdp.send<{ sessionId?: string }>("Target.attachToTarget", { targetId: selected.targetId, flatten: true });
      if (!attached.sessionId) throw new ReviewerTargetError("no_target", "Could not attach to the restored provider conversation.");
      target = {
        targetId: selected.targetId,
        sessionId: attached.sessionId,
        conversationUrl: expectedIdentity.conversationUrl,
        conversationKey: key,
        ...(expectedProjectKey ? { projectKey: expectedProjectKey } : {}),
        browserGeneration: profile.generation,
      };
    } catch (error) {
      if (error instanceof BrowserReadinessError) throw error;
      if (error instanceof ReviewerTargetError && error.code === "identity_provider_rejected") {
        auth.recordProviderAuthObservation(profile.id, provider, "auth_blocked", false);
        throw new BrowserReadinessError("identity_provider_rejected");
      }
      if (error instanceof ReviewerTargetError && ["wrong_conversation", "recovery_required", "target_ambiguous"].includes(error.code)) {
        database.db.update(reviewThreads).set({ conversationBindingStatus: "recovery_required", revision: thread.revision + 1 })
          .where(and(eq(reviewThreads.id, thread.id), eq(reviewThreads.revision, thread.revision), eq(reviewThreads.conversationBindingStatus, "bound"))).run();
      }
      if (error instanceof ReviewerTargetError && (error.code === "navigation_unconfirmed" || error.code === "no_target")) {
        throw new BrowserReadinessError("navigation_unconfirmed");
      }
      if (error instanceof ReviewerTargetError) throw error;
      profiles.transition({ profileId: profile.id, expectedGeneration: profile.generation, status: "recovering" });
      throw new BrowserReadinessError("browser_transport_failed");
    }

    const previousTarget = bindings.get(thread.id);
    let sessionCommitted = false;
    try {
      try {
        await chrome.cdp.send("Page.enable", {}, target.sessionId);
        await chrome.cdp.send("Runtime.enable", {}, target.sessionId);
      } catch {
        profiles.transition({ profileId: profile.id, expectedGeneration: profile.generation, status: "recovering" });
        throw new BrowserReadinessError("browser_transport_failed");
      }
      const context: ProviderBrowserContext = {
        profileId: profile.id,
        browserGeneration: profile.generation,
        cdp: chrome.cdp,
        targetId: target.targetId,
        sessionId: target.sessionId,
      };
      const restored = await driver.restoreConversation({
        context,
        conversationUrl: expectedIdentity.conversationUrl,
        expectedConversationKey: key,
        ...(expectedProjectKey ? { expectedProjectId: expectedProjectKey } : {}),
      });
      if (
        restored.ok
        && restored.observation
        && restored.observation.conversationKey === key
        && restored.observation.conversationFingerprint === thread.conversationFingerprint
      ) {
        const generation = await driver.observeGeneration({
          context,
          conversationUrl: expectedIdentity.conversationUrl,
          expectedConversationKey: key,
          ...(expectedProjectKey ? { expectedProjectId: expectedProjectKey } : {}),
          baseline: await driver.captureTurnBaseline({
            context,
            conversationUrl: expectedIdentity.conversationUrl,
            expectedConversationKey: key,
            ...(expectedProjectKey ? { expectedProjectId: expectedProjectKey } : {}),
          }),
        });
        const readinessStatus = generation.generating ? "generation_active" : "ready";
        auth.recordProviderAuthObservation(profile.id, provider, "authenticated", true);
        profile = profiles.transition({
          profileId: profile.id,
          expectedGeneration: profile.generation,
          status: readinessStatus === "generation_active" ? "busy" : "ready",
        });
        if (deps.dispatchOutbox?.resumeSuspendedForProfileProvider) {
          deps.dispatchOutbox.resumeSuspendedForProfileProvider(REVIEW_TURN_EVENT, profile.id, provider, AUTH_SUSPENSION_PREFIX);
        } else {
          deps.dispatchOutbox?.resumeSuspended(REVIEW_TURN_EVENT, "profileId", profile.id, AUTH_SUSPENSION_PREFIX);
        }
        if (restored.observation.conversationUrl !== expectedIdentity.conversationUrl) {
          throw new ReviewerTargetError("wrong_conversation", "Provider canonical conversation URL differs from the durable binding.");
        }
        const readiness = { status: readinessStatus } as const;
        const restoredBinding = database.db.update(reviewThreads).set({
          browserGeneration: profile.generation,
          browserTargetId: target.targetId,
          browserCdpSessionId: target.sessionId,
          conversationBindingStatus: "bound",
          revision: thread.revision + 1,
        }).where(and(eq(reviewThreads.id, thread.id), eq(reviewThreads.revision, thread.revision))).run();
        if (restoredBinding.changes !== 1) {
          throw new Error("Reviewer conversation restoration lost its thread revision compare-and-swap; recovery is required.");
        }
        sessionCommitted = true;
        bindings.set(thread.id, target);
        if (previousTarget && previousTarget.sessionId !== target.sessionId && previousTarget.browserGeneration === profile.generation) {
          await chrome.cdp.send("Target.detachFromTarget", { sessionId: previousTarget.sessionId }).catch(() => undefined);
        }
        return { provider, target, context, driver, readiness };
      } else if (restored.reason && AUTH_BLOCKED_STATUSES.has(restored.reason)) {
        auth.recordProviderAuthObservation(
          profile.id,
          provider,
          restored.reason === "login_required" ? "manual_auth_required" : "auth_blocked",
          false,
        );
        throw new BrowserReadinessError(restored.reason as BrowserReadiness["status"]);
      } else if (restored.reason === "wrong_conversation") {
        database.db.update(reviewThreads).set({ conversationBindingStatus: "recovery_required", revision: thread.revision + 1 })
          .where(and(eq(reviewThreads.id, thread.id), eq(reviewThreads.revision, thread.revision))).run();
        throw new ReviewerTargetError("wrong_conversation", "Bound provider conversation is not ready.");
      } else {
        if (["browser_transport_failed", "browser_disconnected"].includes(restored.reason ?? "")) {
          profiles.transition({ profileId: profile.id, expectedGeneration: profile.generation, status: "recovering" });
        }
        throw new BrowserReadinessError((restored.reason ?? "browser_transport_failed") as BrowserReadiness["status"]);
      }
    } finally {
      if (!sessionCommitted) {
        await chrome.cdp.send("Target.detachFromTarget", { sessionId: target.sessionId }).catch(() => undefined);
      }
    }
  }

  async function createFreshTurnTarget(options: {
    profileId: string;
    attemptId: string;
    principalId?: string;
    projectBinding?: {
      id: string;
      webuiProjectKey?: string;
      webuiProjectUrl?: string;
      projectFingerprint?: string;
      contextPolicyVersion: number;
      contextPolicySha256: string;
    };
  }): Promise<ProviderTurnHandle> {
    let profile = profiles.get(options.profileId);
    if (!profile) throw new Error("Reviewer browser profile is not registered.");
    if (options.projectBinding && (!options.projectBinding.webuiProjectKey?.trim() || !options.projectBinding.webuiProjectUrl?.trim())) {
      throw new Error("webui_project_binding_incomplete: refusing provider home fallback for an incomplete project binding.");
    }
    const attempt = database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, options.attemptId)).get();
    if (!attempt || attempt.profileId !== options.profileId) throw new Error("Browser attempt is missing or belongs to another profile.");
    const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, attempt.reviewThreadId)).get();
    const route = thread && database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
    if (
      !thread
      || !route
      || route.status !== "active"
      || route.routeEpoch !== thread.routeEpoch
      || attempt.routeEpoch !== route.routeEpoch
      || attempt.reviewThreadId !== thread.id
      || route.deliveryTransport !== "native_cdp"
      || route.browserProfileId !== profile.id
    ) {
      throw new Error("Fresh browser attempt no longer matches an active native-CDP route.");
    }
    const provider = (route.webuiProvider || "chatgpt") as WebUiBrowserProviderId;
    const driver = providers.require(provider);
    if (!driver.capabilities.supportsNativeReviewDelivery) {
      throw new Error(`WebUI provider "${provider}" cannot deliver native browser review turns.`);
    }
    const bindingRow = route.webuiProjectBindingId
      ? database.db.select().from(webuiProjectBindings).where(eq(webuiProjectBindings.id, route.webuiProjectBindingId)).get()
      : undefined;
    if (
      route.webuiProjectBindingId
      && (!bindingRow || bindingRow.status !== "active" || bindingRow.provider !== provider || !driver.capabilities.supportsProjectPolicy)
    ) {
      throw new Error("Fresh browser route has an unavailable or unsupported WebUI Project policy binding.");
    }
    if (
      (options.projectBinding?.id ?? undefined) !== (route.webuiProjectBindingId ?? undefined)
      || (attempt.webuiProjectBindingId ?? undefined) !== (route.webuiProjectBindingId ?? undefined)
    ) {
      throw new Error("Browser attempt Project binding differs from its authoritative route.");
    }
    const projectBinding = bindingRow as WebUiProjectBinding | undefined;
    if (projectBinding && (!projectBinding.webuiProjectKey?.trim() || !projectBinding.webuiProjectUrl?.trim())) {
      throw new Error("webui_project_binding_incomplete: refusing provider home fallback for a project-bound route.");
    }
    const initialUrl = projectBinding?.webuiProjectUrl ?? driver.authenticationStartUrl();
    if (!supervisor.hasProcess(profile.id)) profile = await supervisor.startProfile(profile.id);
    const chrome = supervisor.getProcess(profile.id)!;
    const created = await chrome.cdp.send<{ targetId?: string }>("Target.createTarget", {
      url: initialUrl,
      ...(chrome.attachedExternal ? { background: true } : {}),
    });
    const targetId = typeof created.targetId === "string" ? created.targetId : "";
    if (!targetId) throw new BrowserReadinessError("browser_transport_failed");
    const attached = await chrome.cdp.send<{ sessionId?: string }>("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = typeof attached.sessionId === "string" ? attached.sessionId : "";
    if (!sessionId) {
      await chrome.cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
      throw new BrowserReadinessError("browser_transport_failed");
    }
    let committed = false;
    try {
      await chrome.cdp.send("Page.enable", {}, sessionId);
      await chrome.cdp.send("Runtime.enable", {}, sessionId);
      const context: ProviderBrowserContext = {
        profileId: profile.id,
        browserGeneration: profile.generation,
        cdp: chrome.cdp,
        targetId,
        sessionId,
      };
      const authDeadline = Date.now() + (deps.freshTurnAuthTimeoutMs ?? 25_000);
      let authentication = await driver.inspectAuthentication({ context });
      while (
        authentication.state !== "authenticated"
        && authentication.state !== "verification_required"
        && authentication.state !== "auth_blocked"
        && Date.now() < authDeadline
      ) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
        authentication = await driver.inspectAuthentication({ context });
      }
      if (authentication.state !== "authenticated") {
        if (
          authentication.state === "verification_required"
          || authentication.state === "auth_blocked"
          || authentication.state === "login_required"
        ) {
          const failedAuthState: ReviewerBrowserAuthState =
            authentication.state === "verification_required" || authentication.state === "auth_blocked"
              ? "auth_blocked"
              : "manual_auth_required";
          auth.recordProviderAuthObservation(profile.id, provider, failedAuthState, false);
          throw new BrowserReadinessError(
            authentication.state === "verification_required"
              ? "verification_required"
              : authentication.state === "auth_blocked"
                ? "identity_provider_rejected"
                : "login_required",
          );
        }
        // Page never presented a login wall or verification challenge; the
        // composer simply did not finish hydrating before the deadline. Do NOT
        // poison durable provider auth_state to manual_auth_required.
        throw new BrowserReadinessError("composer_unavailable");
      }
      if (projectBinding) {
        const observed = await driver.openProjectComposer({ context, binding: projectBinding, authRevision: projectBinding.verifiedAuthRevision });
        if (!observed.verified || observed.projectId !== projectBinding.webuiProjectKey) {
          throw new ReviewerTargetError("project_conversation_mismatch", "Fresh target failed WebUI Project identity verification.");
        }
        if (observed.composerReady === false) {
          throw new BrowserReadinessError("composer_unavailable");
        }
      }
      const target: BoundReviewerTarget = {
        targetId,
        sessionId,
        conversationUrl: initialUrl,
        conversationKey: "",
        ...(projectBinding?.webuiProjectKey ? { projectKey: projectBinding.webuiProjectKey } : {}),
        browserGeneration: profile.generation,
      };
      const verifiedAuthentication = await driver.inspectAuthentication({ context });
      if (verifiedAuthentication.state === "authenticated") {
        auth.recordProviderAuthObservation(profile.id, provider, "authenticated", true);
        if (profile.status !== "ready") {
          profile = profiles.transition({
            profileId: profile.id,
            expectedGeneration: profile.generation,
            status: "ready",
          });
        }
        if (deps.dispatchOutbox?.resumeSuspendedForProfileProvider) {
          deps.dispatchOutbox.resumeSuspendedForProfileProvider(REVIEW_TURN_EVENT, profile.id, provider, AUTH_SUSPENSION_PREFIX);
        } else {
          deps.dispatchOutbox?.resumeSuspended(REVIEW_TURN_EVENT, "profileId", profile.id, AUTH_SUSPENSION_PREFIX);
        }
        committed = true;
        const finalTarget = { ...target, browserGeneration: profile.generation };
        return { provider, target: finalTarget, context: { ...context, browserGeneration: profile.generation }, driver };
      }
      if (
        verifiedAuthentication.state === "verification_required"
        || verifiedAuthentication.state === "login_required"
        || verifiedAuthentication.state === "auth_blocked"
      ) {
        auth.recordProviderAuthObservation(
          profile.id,
          provider,
          verifiedAuthentication.state === "login_required" ? "manual_auth_required" : "auth_blocked",
          false,
        );
      }
      throw new BrowserReadinessError(verifiedAuthentication.state === "verification_required" ? "verification_required" : "composer_unavailable");
    } finally {
      if (!committed) {
        await chrome.cdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
        await chrome.cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
      }
    }
  }

  async function closeFreshTurnTarget(profileId: string, targetId: string): Promise<boolean> {
    const chrome = supervisor.getProcess(profileId);
    if (!chrome || !targetId) return false;
    try {
      await chrome.cdp.send("Target.closeTarget", { targetId });
      return true;
    } catch {
      return false;
    }
  }

  return {
    clearBindingsForProfile,
    clearAllBindings: () => bindings.clear(),
    bindConversation,
    bindConversationForActivation,
    verifyBoundConversationForActivation,
    requireBindingRecovery,
    restoreThread,
    createFreshTurnTarget,
    closeFreshTurnTarget,
  };
}
