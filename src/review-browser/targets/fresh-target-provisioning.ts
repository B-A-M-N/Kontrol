/**
 * Owned transient fresh-turn target provisioning and safe disposal.
 * Explicitly separates owned transient targets from human-owned bound tabs so
 * cleanup never closes an active human-owned or persistent reviewer tab.
 */
import { and, eq } from "drizzle-orm";
import {
  reviewBrowserTurns,
  reviewRoutes,
  reviewThreads,
  webuiProjectBindings,
} from "../../db/schema.js";
import type { WebUiProjectBinding } from "../../webui-projects/types.js";
import { BrowserReadinessError } from "../prompt-digest.js";
import type { ReviewerBrowserAuthState } from "../profile-store.js";
import type { ProviderBrowserContext, ProviderTurnHandle, WebUiBrowserProviderId } from "../provider-driver.js";
import { ReviewerTargetError, type BoundReviewerTarget } from "../target-binding.js";
import {
  AUTH_SUSPENSION_PREFIX,
  REVIEW_TURN_EVENT,
  type ReviewTargetCoordinatorDeps,
  type TargetStateMaps,
} from "./types.js";
import { createTargetLifecycleAuthority } from "./target-lifecycle-authority.js";
import type { TargetDisposition } from "../turn-types.js";

export function createFreshTargetProvisioning(
  deps: ReviewTargetCoordinatorDeps,
  state: TargetStateMaps,
) {
  const { database, profiles, providers, supervisor, auth } = deps;
  const { markOwnedTransient } = state;
  const lifecycleAuthority = createTargetLifecycleAuthority({ database, supervisor }, state);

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
    // K-151-004: ownership identity is issued by the lifecycle authority,
    // never constructed by the provisioning caller from a target ID.
    const provisioning = lifecycleAuthority.createProvisioningTarget({
      profileId: profile.id,
      browserGeneration: profile.generation,
      targetId,
    });
    const attached = await chrome.cdp.send<{ sessionId?: string }>("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = typeof attached.sessionId === "string" ? attached.sessionId : "";
    if (!sessionId) {
      await lifecycleAuthority.disposeFailedProvisioningTarget(profile.id, targetId, undefined, provisioning.provisioningId);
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
      const inspectAuthSafe = async () => {
        try {
          return await driver.inspectAuthentication({ context });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (/Cannot find default execution context|Execution context was destroyed|Cannot find context with specified id/i.test(msg)) {
            return {
              provider,
              state: "unknown" as const,
              accountIdentityAssurance: "unverified" as const,
              reason: "page_navigation_in_progress",
            };
          }
          throw error;
        }
      };
      let authentication = await inspectAuthSafe();
      while (
        authentication.state !== "authenticated"
        && authentication.state !== "verification_required"
        && authentication.state !== "auth_blocked"
        && Date.now() < authDeadline
      ) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
        authentication = await inspectAuthSafe();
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
      const verifiedAuthentication = await inspectAuthSafe();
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
        lifecycleAuthority.markProvisioningTargetExposed(profile.id, targetId, "interactive");
        markOwnedTransient(profile.id, targetId);
        const finalTarget = { ...target, browserGeneration: profile.generation };
        return { provider, target: finalTarget, context: { ...context, browserGeneration: profile.generation }, driver, targetOwnership: "owned_transient" };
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
        await lifecycleAuthority.disposeFailedProvisioningTarget(profile.id, targetId, sessionId, provisioning.provisioningId);
      }
    }
  }

  async function closeFreshTurnTarget(
    profileId: string,
    targetId: string,
    options?: { attemptId?: string; disposition?: TargetDisposition; reason?: string },
  ): Promise<boolean> {
    const decision = await lifecycleAuthority.requestDisposal({
      profileId,
      targetId,
      attemptId: options?.attemptId,
      disposition: options?.disposition,
      reason: options?.reason,
    });
    return decision.closed;
  }

  return { createFreshTurnTarget, closeFreshTurnTarget, lifecycleAuthority };
}
