/**
 * Exact bound-thread restoration for pinned and persistent reviewer conversations.
 */
import { and, eq } from "drizzle-orm";
import { reviewRoutes, reviewThreads, webuiProjectBindings } from "../../db/schema.js";
import { matchesProviderOrigin } from "../browser-auth-coordinator.js";
import { BrowserReadinessError, type BrowserReadiness } from "../prompt-digest.js";
import type { ProviderBrowserContext, ProviderTurnHandle, WebUiBrowserProviderId } from "../provider-driver.js";
import { discoverReviewerTargets, ReviewerTargetError, type BoundReviewerTarget } from "../target-binding.js";
import {
  AUTH_BLOCKED_STATUSES,
  AUTH_SUSPENSION_PREFIX,
  REVIEW_TURN_EVENT,
  type ReviewTargetCoordinatorDeps,
  type TargetStateMaps,
} from "./types.js";

export function createThreadRestoration(
  deps: ReviewTargetCoordinatorDeps,
  state: TargetStateMaps,
) {
  const { database, profiles, providers, supervisor, auth } = deps;
  const { bindings } = state;

  async function restoreThread(
    reviewThreadId: string,
  ): Promise<ProviderTurnHandle & { readiness?: { status: "ready" | "generation_active" } }> {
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
        return { provider, target, context, driver, readiness, targetOwnership: "human_owned_bound" };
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

  return { restoreThread };
}
