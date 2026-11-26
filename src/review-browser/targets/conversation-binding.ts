/**
 * Verified conversation binding & activation verification for pinned
 * native-CDP reviewer conversations (R-006).
 *
 * Delegates durable eligibility & CAS persistence to `binding-persistence.ts`
 * while owning CDP target attachment and remote conversation observation.
 */
import type { PendingRouteActivation } from "../../review-routing/activation-coordinator.js";
import { matchesProviderOrigin } from "../browser-auth-coordinator.js";
import type { ProviderBrowserContext } from "../provider-driver.js";
import {
  discoverReviewerTargets,
  ReviewerTargetError,
  type BoundReviewerTarget,
  type ReviewerTabBinding,
} from "../target-binding.js";
import {
  commitActivationVerificationCas,
  commitBoundConversationCas,
  markBindingRecoveryRequired,
  validateBindingEligibility,
  validatePendingActivationRecord,
} from "./binding-persistence.js";
import {
  AUTH_BLOCKED_STATUSES,
  AUTH_SUSPENSION_PREFIX,
  BINDING_SUSPENSION_PREFIX,
  REVIEW_TURN_EVENT,
  type ReviewTargetCoordinatorDeps,
  type TargetStateMaps,
} from "./types.js";

export function createConversationBindingAuthority(
  deps: ReviewTargetCoordinatorDeps,
  state: TargetStateMaps,
) {
  const { profiles, providers, supervisor, auth } = deps;
  const { bindings } = state;

  async function bindConversationInternal(
    bindingInput: {
      profileId: string;
      reviewThreadId: string;
      targetId: string;
      principalId: string;
    },
    pendingActivation?: PendingRouteActivation,
  ): Promise<ReviewerTabBinding & { boundThreadRevision: number }> {
    const validated = validateBindingEligibility(deps, bindingInput, pendingActivation);
    let { profile } = validated;
    const { thread, provider, expectedProjectKey } = validated;
    const driver = providers.require(provider);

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
    const committed = commitBoundConversationCas(deps, {
      thread,
      profileId: profile.id,
      browserGeneration: profile.generation,
      provider: driver.provider,
      boundTarget,
      canonical,
      bindingRevision: revision,
      targetBindingStatus,
      nextThreadRevision,
      pendingActivation,
    });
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

  async function verifyBoundConversationForActivation(input: {
    pendingActivation: PendingRouteActivation;
  }): Promise<ReviewerTabBinding & { boundThreadRevision: number }> {
    const validated = validatePendingActivationRecord(deps, input.pendingActivation);
    let { profile } = validated;
    const { thread, provider, expectedProjectKey } = validated;
    const driver = providers.require(provider);

    const expectedIdentity = driver.canonicalConversationIdentity(thread.conversationUrl!);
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
    const casOk = commitActivationVerificationCas(deps, {
      threadId: thread.id,
      expectedRevision: thread.revision,
      browserGeneration: profile.generation,
      targetId: selected.targetId,
      cdpSessionId: attachedSessionId,
      nextThreadRevision,
    });
    if (!casOk) {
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

  return {
    async bindConversation(bindingInput: {
      profileId: string;
      reviewThreadId: string;
      targetId: string;
      principalId: string;
    }): Promise<ReviewerTabBinding> {
      const { boundThreadRevision: _ignored, ...binding } = await bindConversationInternal(bindingInput, undefined);
      return binding;
    },
    bindConversationForActivation(input: {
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
    },
    verifyBoundConversationForActivation,
    requireBindingRecovery(reviewThreadId: string, reason: string): void {
      markBindingRecoveryRequired(deps, reviewThreadId, reason);
    },
  };
}
