/**
 * ChatGPT implementation of `WebUiProviderDriver`, adapting the existing
 * controller-owned `ChatGptProjectDriver` and `ChatGptPageDriver` without
 * bypassing any Project policy, identity, or generation safety invariants.
 *
 * Enforces:
 * - Canonical `webuiProjectFingerprint("chatgpt", projectKey)` (never a divergent hash)
 * - Strict `managedContextSha256` extracted ONLY from `<KONTROL_MANAGED_CONTEXT>`
 *   via `extractManagedProjectContextBlock` (no whole-document fallback)
 * - Distinct `verifyProjectIdentity()` vs full `verifyProjectPolicy()`
 * - Provider authentication observation (`inspectAuthentication` + `authenticationStartUrl`)
 */

import { createHash } from "node:crypto";
import { ChatGptPageDriver } from "./chatgpt-page-driver.js";
import { createChatGptProjectDriver } from "./chatgpt-project-driver.js";
import { canonicalReviewerConversation, reviewerConversationFingerprint, type BoundReviewerTarget } from "./target-binding.js";
import {
  extractManagedProjectContextBlock,
  webuiProjectFingerprint,
} from "../webui-projects/context-policy.js";
import type { ObservedWebUiProject, ObservedWebUiProjectPolicy } from "../webui-projects/service.js";
import type { WebUiContextIsolationAssurance, WebUiProjectBinding } from "../webui-projects/types.js";
import {
  type ProviderAuthenticationObservation,
  type ProviderBrowserContext,
  type ProviderConversationObservation,
  type ProviderGenerationObservation,
  type ProviderProjectPolicyObservation,
  type WebUiProviderDriver,
} from "./provider-driver.js";

function computeContextIsolationAssurance(memoryMode: ProviderProjectPolicyObservation["memoryMode"]): WebUiContextIsolationAssurance {
  if (memoryMode === "project_only" || memoryMode === "memory_disabled") return "verified";
  if (memoryMode === "default") return "degraded";
  return "unverified";
}

function toPolicyObservation(
  observed: (ObservedWebUiProject | ObservedWebUiProjectPolicy) & { composerReady?: boolean },
  authRevision?: number,
): ProviderProjectPolicyObservation {
  const loginWall = observed.status === "authentication_required";
  const identityAmbiguous = observed.status === "identity_ambiguous";
  const verified = observed.status === "verified_project"
    && Boolean(observed.projectKey)
    && Boolean(observed.canonicalUrl);
  const policy = observed as ObservedWebUiProjectPolicy;
  const managedInstructionsReadable = policy.instructionsReadable ?? typeof policy.instructionsText === "string";
  // P1 #7: `managedContextSha256` MUST come strictly from the unambiguous
  // extracted `<KONTROL_MANAGED_CONTEXT>` block — NEVER from hashing the whole
  // `instructionsText` document.
  let managedContextSha256 = policy.managedContextSha256;
  if (!managedContextSha256 && typeof policy.instructionsText === "string") {
    const extracted = extractManagedProjectContextBlock(policy.instructionsText);
    if (extracted.found && !extracted.ambiguous) {
      managedContextSha256 = extracted.sha256;
    }
  }
  // P1 #6: Canonical project fingerprint shared with durable bindings.
  const projectFingerprint = observed.projectKey
    ? webuiProjectFingerprint("chatgpt", observed.projectKey)
    : undefined;
  const memoryMode = observed.memoryMode ?? "unknown";
  return {
    provider: "chatgpt",
    ...(observed.canonicalUrl ? { projectUrl: observed.canonicalUrl } : {}),
    ...(observed.projectKey ? { projectId: observed.projectKey } : {}),
    ...(observed.title ? { projectName: observed.title } : {}),
    ...(projectFingerprint ? { projectFingerprint } : {}),
    verified,
    loginWall,
    identityAmbiguous,
    memoryMode,
    contextIsolationAssurance: computeContextIsolationAssurance(memoryMode),
    sharingStatus: observed.sharingStatus ?? "unknown",
    ...(policy.instructionsReadable !== undefined || typeof policy.instructionsText === "string"
      ? { managedInstructionsReadable }
      : {}),
    ...(managedContextSha256 ? { managedContextSha256 } : {}),
    ...(observed.accountIdentitySha256 ? { accountIdentitySha256: observed.accountIdentitySha256 } : {}),
    accountIdentityAssurance: observed.accountIdentityAssurance === "verified" ? "verified" : "unverified",
    ...(authRevision !== undefined ? { authRevision } : {}),
    ...(observed.composerReady !== undefined ? { composerReady: observed.composerReady } : {}),
  };
}

function makeBoundTarget(input: {
  context: ProviderBrowserContext;
  conversationUrl?: string;
  conversationKey?: string;
  projectKey?: string;
}): BoundReviewerTarget {
  const canonicalUrl = input.conversationUrl ?? (
    input.projectKey ? `https://chatgpt.com/g/${input.projectKey}/project` : "https://chatgpt.com/"
  );
  const key = input.conversationKey ?? "";
  return {
    targetId: input.context.targetId,
    sessionId: input.context.sessionId,
    conversationUrl: canonicalUrl,
    conversationKey: key,
    ...(input.projectKey ? { projectKey: input.projectKey } : {}),
    browserGeneration: input.context.browserGeneration,
  };
}

export class ChatGptProviderDriver implements WebUiProviderDriver {
  readonly provider = "chatgpt" as const;
  readonly capabilities = {
    supportsNativeReviewDelivery: true,
    supportsDeliveryScopedClientSettlement: true,
    supportsProjectPolicy: true,
    supportsPinnedConversationBinding: true,
    supportsPersistentSessionThread: true,
  } as const;

  authenticationStartUrl(): string {
    return "https://chatgpt.com/";
  }

  canonicalConversationIdentity(value: string): ProviderConversationObservation | undefined {
    try {
      const canonical = canonicalReviewerConversation(value);
      return {
        provider: "chatgpt",
        conversationUrl: canonical.url,
        conversationKey: canonical.key,
        conversationFingerprint: reviewerConversationFingerprint(canonical.key, canonical.projectKey),
        ...(canonical.projectKey ? { projectId: canonical.projectKey } : {}),
      };
    } catch {
      return undefined;
    }
  }

  async inspectAuthentication(input: {
    context: ProviderBrowserContext;
  }): Promise<ProviderAuthenticationObservation> {
    const evaluated = await input.context.cdp.send<{
      result?: {
        value?: {
          url?: string;
          authenticated: boolean;
          loginRequired: boolean;
          verificationRequired: boolean;
          unsupportedBrowser: boolean;
          safeAccountId?: string;
        };
      };
    }>("Runtime.evaluate", {
      expression: `(() => {
        const u = new URL(location.href);
        if (u.hostname.toLowerCase() === 'accounts.google.com') {
          return { url: u.href, authenticated: false, loginRequired: false, verificationRequired: false, unsupportedBrowser: true };
        }
        if (!/(^|\\.)chatgpt\\.com$/i.test(u.hostname)) {
          return { url: u.href, authenticated: false, loginRequired: false, verificationRequired: false, unsupportedBrowser: false };
        }
        const body = (document.body?.innerText || '').toLowerCase();
        const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
        const composerNodes = [...document.querySelectorAll('#prompt-textarea,[data-testid="prompt-textarea"],[contenteditable="true"][role="textbox"]')];
        const composer = composerNodes.some(visible);
        const loginCtaVisible = [...document.querySelectorAll('[data-testid="login-button"],[data-testid="signup-button"],a[href*="/auth/login" i],button[data-testid*="login" i]')].some(visible);
        const acctEl = document.querySelector('[data-testid="profile-button"][data-account-id],[data-testid="account-switcher"][data-account-id]');
        const rawAcct = (acctEl?.getAttribute('data-account-id') || '').trim();
        const safeAccountId = rawAcct && !rawAcct.includes('@') ? rawAcct.slice(0, 128) : '';
        return {
          url: u.href,
          loginRequired: /^\\/(auth\\/(login|signin)|login)/.test(u.pathname) || (!composer && loginCtaVisible),
          verificationRequired: ['verify you are human', 'security check', 'complete the captcha'].some(x => body.includes(x)),
          unsupportedBrowser: ['insecure browser', 'unsupported browser', 'browser may not be secure'].some(x => body.includes(x)),
          authenticated: composer,
          safeAccountId,
        };
      })()`,
      returnByValue: true,
    }, input.context.sessionId);

    const val = evaluated.result?.value;
    if (!val) {
      return {
        provider: "chatgpt",
        state: "unknown",
        accountIdentityAssurance: "unverified",
        canonicalOrigin: "https://chatgpt.com",
      };
    }
    let identityProviderRedirect = false;
    let navigationUnconfirmed = false;
    if (val.url) {
      try {
        const observedUrl = new URL(val.url);
        if (observedUrl.hostname.toLowerCase() === "accounts.google.com") {
          identityProviderRedirect = true;
        } else if (!/(^|\.)chatgpt\.com$/i.test(observedUrl.hostname)) {
          navigationUnconfirmed = true;
        }
      } catch {
        navigationUnconfirmed = true;
      }
    }
    if (val.unsupportedBrowser) {
      return {
        provider: "chatgpt",
        state: "auth_blocked",
        accountIdentityAssurance: "unverified",
        canonicalOrigin: "https://chatgpt.com",
        observedUrl: val.url,
        unsupportedBrowser: true,
        identityProviderRedirect,
        navigationUnconfirmed,
        reason: "identity_provider_unsupported_browser",
      };
    }
    if (val.verificationRequired) {
      return {
        provider: "chatgpt",
        state: "verification_required",
        accountIdentityAssurance: "unverified",
        canonicalOrigin: "https://chatgpt.com",
        observedUrl: val.url,
        identityProviderRedirect,
        navigationUnconfirmed,
        reason: "verification_required",
      };
    }
    if (identityProviderRedirect) {
      return {
        provider: "chatgpt",
        state: "auth_blocked",
        accountIdentityAssurance: "unverified",
        canonicalOrigin: "https://chatgpt.com",
        observedUrl: val.url,
        identityProviderRedirect: true,
        navigationUnconfirmed,
        reason: "identity_provider_rejected",
      };
    }
    if (val.loginRequired) {
      return {
        provider: "chatgpt",
        state: "login_required",
        accountIdentityAssurance: "unverified",
        canonicalOrigin: "https://chatgpt.com",
        observedUrl: val.url,
        identityProviderRedirect,
        navigationUnconfirmed,
        reason: "login_required",
      };
    }
    if (val.authenticated && !navigationUnconfirmed) {
      const accountIdentitySha256 = val.safeAccountId
        ? createHash("sha256").update(`chatgpt-account-v1:${val.safeAccountId}`).digest("hex")
        : undefined;
      return {
        provider: "chatgpt",
        state: "authenticated",
        ...(accountIdentitySha256 ? { accountIdentitySha256 } : {}),
        accountIdentityAssurance: accountIdentitySha256 ? "verified" : "unverified",
        canonicalOrigin: "https://chatgpt.com",
        observedUrl: val.url,
      };
    }
    return {
      provider: "chatgpt",
      state: "unknown",
      accountIdentityAssurance: "unverified",
      canonicalOrigin: "https://chatgpt.com",
      observedUrl: val.url,
      identityProviderRedirect,
      navigationUnconfirmed,
      reason: navigationUnconfirmed ? "navigation_unconfirmed" : "composer_not_ready",
    };
  }

  async inspectCurrentProject(input: {
    context: ProviderBrowserContext;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    const observed = await projectDriver.inspectCurrentProject();
    return toPolicyObservation(observed, input.authRevision);
  }

  async openProject(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    const observed = await projectDriver.openProject(input.binding);
    return toPolicyObservation(observed, input.authRevision);
  }

  async verifyProjectIdentity(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
    authRevision?: number;
  }): Promise<{ ok: boolean; reason?: string; observation: ProviderProjectPolicyObservation }> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    const observed = await projectDriver.verifyProject(input.binding);
    const observation = toPolicyObservation(observed, input.authRevision);
    if (observation.loginWall) {
      return { ok: false, reason: "login_required", observation };
    }
    if (observation.identityAmbiguous) {
      return { ok: false, reason: "identity_ambiguous", observation };
    }
    if (!observation.verified || !observation.projectId || !observation.projectUrl) {
      return { ok: false, reason: "project_unverified", observation };
    }
    if (input.binding.webuiProjectKey && observation.projectId !== input.binding.webuiProjectKey) {
      return { ok: false, reason: "project_identity_mismatch", observation };
    }
    if (
      input.binding.projectFingerprint
      && observation.projectFingerprint
      && observation.projectFingerprint !== input.binding.projectFingerprint
    ) {
      return { ok: false, reason: "project_fingerprint_mismatch", observation };
    }
    return { ok: true, observation };
  }

  async verifyProjectPolicy(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
    expectedAuthRevision?: number;
    expectedAccountIdentitySha256?: string;
    allowSharedProject?: boolean;
    requireProjectOnlyIsolation?: boolean;
  }): Promise<{ ok: boolean; reason?: string; observation: ProviderProjectPolicyObservation }> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    const observed = await projectDriver.verifyProject(input.binding);
    let policyObserved: ObservedWebUiProjectPolicy = observed;
    if (observed.status === "verified_project") {
      const instructionsText = await projectDriver.readProjectInstructions(input.binding);
      if (typeof instructionsText !== "string") {
        policyObserved = { ...observed, instructionsReadable: false };
      } else {
        const extracted = extractManagedProjectContextBlock(instructionsText);
        policyObserved = {
          ...observed,
          instructionsReadable: true,
          instructionsText,
          managedContextSha256: extracted.found && !extracted.ambiguous ? extracted.sha256 : undefined,
        };
      }
    }
    const observation = toPolicyObservation(policyObserved, input.expectedAuthRevision ?? input.binding.verifiedAuthRevision);
    if (observation.loginWall) {
      return { ok: false, reason: "login_required", observation };
    }
    if (observation.identityAmbiguous) {
      return { ok: false, reason: "identity_ambiguous", observation };
    }
    if (!observation.verified || !observation.projectId || !observation.projectUrl) {
      return { ok: false, reason: "project_unverified", observation };
    }
    if (input.binding.webuiProjectKey && observation.projectId !== input.binding.webuiProjectKey) {
      return { ok: false, reason: "project_identity_mismatch", observation };
    }
    if (
      input.binding.projectFingerprint
      && observation.projectFingerprint
      && observation.projectFingerprint !== input.binding.projectFingerprint
    ) {
      return { ok: false, reason: "project_fingerprint_mismatch", observation };
    }
    if (
      input.expectedAuthRevision !== undefined
      && input.binding.verifiedAuthRevision !== undefined
      && input.binding.verifiedAuthRevision !== input.expectedAuthRevision
    ) {
      return { ok: false, reason: "webui_project_auth_revision_stale", observation };
    }
    if (observation.sharingStatus === "shared") {
      if (input.allowSharedProject !== true) {
        return { ok: false, reason: "shared_project_not_allowed", observation };
      }
    } else if (observation.sharingStatus !== "private") {
      return { ok: false, reason: "sharing_status_unverified", observation };
    }
    const requireIsolation = input.requireProjectOnlyIsolation !== false;
    if (requireIsolation && observation.memoryMode !== "project_only" && observation.memoryMode !== "memory_disabled") {
      return { ok: false, reason: "webui_project_memory_not_isolated", observation };
    }
    if (observation.accountIdentityAssurance !== "verified" || !observation.accountIdentitySha256) {
      return { ok: false, reason: "webui_account_identity_unverified", observation };
    }
    const expectedAccountSha = input.expectedAccountIdentitySha256 ?? input.binding.verifiedAccountIdentitySha256;
    if (expectedAccountSha && observation.accountIdentitySha256 !== expectedAccountSha) {
      return { ok: false, reason: "webui_project_account_mismatch", observation };
    }
    if (!observation.managedInstructionsReadable) {
      return { ok: false, reason: "webui_project_context_unverifiable", observation };
    }
    if (!observation.managedContextSha256 || observation.managedContextSha256 !== input.binding.contextPolicySha256) {
      return { ok: false, reason: "webui_project_context_stale", observation };
    }
    return { ok: true, observation };
  }

  async verifyProject(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
    authRevision?: number;
  }): Promise<{ ok: boolean; reason?: string; observation: ProviderProjectPolicyObservation }> {
    return this.verifyProjectPolicy({
      context: input.context,
      binding: input.binding,
      expectedAuthRevision: input.authRevision,
    });
  }

  async createProject(input: {
    context: ProviderBrowserContext;
    projectName: string;
    memoryMode: "project_only";
    managedInstructions: string;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    const observed = await projectDriver.createProject({
      suggestedTitle: input.projectName,
      memoryMode: input.memoryMode,
      managedInstructions: input.managedInstructions,
    });
    return toPolicyObservation(observed, input.authRevision);
  }

  async readManagedInstructions(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
  }): Promise<string | undefined> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    return projectDriver.readProjectInstructions(input.binding);
  }

  async writeManagedInstructions(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
    instructions: string;
  }): Promise<void> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    await projectDriver.writeProjectInstructions(input.binding, input.instructions);
  }

  async openProjectComposer(input: {
    context: ProviderBrowserContext;
    binding: WebUiProjectBinding;
    authRevision?: number;
  }): Promise<ProviderProjectPolicyObservation> {
    const projectDriver = createChatGptProjectDriver(input.context.cdp, input.context.sessionId);
    const observed = await projectDriver.openProjectComposer(input.binding);
    return toPolicyObservation(observed, input.authRevision);
  }

  async restoreConversation(input: {
    context: ProviderBrowserContext;
    conversationUrl: string;
    expectedConversationKey: string;
    expectedProjectId?: string;
  }): Promise<{ ok: boolean; reason?: string; generationActive?: boolean; observation?: ProviderConversationObservation }> {
    const canonical = canonicalReviewerConversation(input.conversationUrl);
    const target = makeBoundTarget({
      context: input.context,
      conversationUrl: canonical.url,
      conversationKey: input.expectedConversationKey,
      projectKey: input.expectedProjectId ?? canonical.projectKey,
    });
    const pageDriver = new ChatGptPageDriver(input.context.cdp, target);
    const readiness = await pageDriver.inspect(input.expectedConversationKey);
    if (readiness.status !== "ready" && readiness.status !== "generation_active") {
      return { ok: false, reason: readiness.status };
    }
    return {
      ok: true,
      generationActive: readiness.status === "generation_active",
      observation: {
        provider: "chatgpt",
        conversationUrl: readiness.conversationUrl,
        conversationKey: readiness.conversationKey,
        conversationFingerprint: reviewerConversationFingerprint(
          readiness.conversationKey,
          input.expectedProjectId ?? canonical.projectKey,
        ),
        ...(input.expectedProjectId ?? canonical.projectKey ? { projectId: input.expectedProjectId ?? canonical.projectKey } : {}),
      },
    };
  }

  async prepareTurnDraft(input: {
    context: ProviderBrowserContext;
    isFresh: boolean;
    conversationUrl?: string;
    expectedConversationKey?: string;
    expectedProjectId?: string;
    promptText: string;
    attemptId: string;
    baseline?: import("./chatgpt-page-driver.js").TurnBaseline;
    allowExistingExactDraft?: boolean;
    hydrationTimeoutMs?: number;
  }): Promise<import("./turn-types.js").DraftPreparationResult> {
    if (input.isFresh) {
      const target = makeBoundTarget({
        context: input.context,
        projectKey: input.expectedProjectId,
      });
      const pageDriver = new ChatGptPageDriver(input.context.cdp, target);
      return pageDriver.prepareFreshDraft({
        prompt: input.promptText,
        attemptId: input.attemptId,
        allowExistingExactDraft: input.allowExistingExactDraft,
        hydrationTimeoutMs: input.hydrationTimeoutMs,
      });
    }
    const canonical = canonicalReviewerConversation(input.conversationUrl ?? "");
    const target = makeBoundTarget({
      context: input.context,
      conversationUrl: canonical.url,
      conversationKey: input.expectedConversationKey ?? canonical.key,
      projectKey: input.expectedProjectId ?? canonical.projectKey,
    });
    const pageDriver = new ChatGptPageDriver(input.context.cdp, target);
    const baseline = input.baseline ?? await pageDriver.captureBaseline();
    return pageDriver.prepareBoundDraft({
      prompt: input.promptText,
      attemptId: input.attemptId,
      expectedConversationKey: input.expectedConversationKey ?? canonical.key,
      baseline,
      allowExistingExactDraft: input.allowExistingExactDraft,
      hydrationTimeoutMs: input.hydrationTimeoutMs,
    });
  }

  async dispatchPreparedDraft(input: {
    context: ProviderBrowserContext;
    draft: import("./turn-types.js").PreparedPromptDraft;
    onBeforeSend?: () => Promise<void> | void;
    conversationTimeoutMs?: number;
  }): Promise<import("./chatgpt-page-driver.js").PromptSubmission> {
    const target = makeBoundTarget({
      context: input.context,
      conversationUrl: input.draft.isFresh ? undefined : input.draft.conversationUrl,
      conversationKey: input.draft.isFresh ? "" : input.draft.conversationKey,
      projectKey: input.draft.projectKey,
    });
    const pageDriver = new ChatGptPageDriver(input.context.cdp, target);
    return pageDriver.dispatchPreparedDraft({
      draft: input.draft,
      onBeforeSend: input.onBeforeSend,
      conversationTimeoutMs: input.conversationTimeoutMs,
    });
  }

  async submitFreshTurn(input: {
    context: ProviderBrowserContext;
    promptText: string;
    attemptId: string;
    expectedProjectId?: string;
    conversationTimeoutMs?: number;
    onBeforeSend?: () => Promise<void> | void;
  }): Promise<import("./chatgpt-page-driver.js").PromptSubmission> {
    const target = makeBoundTarget({
      context: input.context,
      projectKey: input.expectedProjectId,
    });
    const pageDriver = new ChatGptPageDriver(input.context.cdp, target);
    return pageDriver.submitFreshPrompt({
      prompt: input.promptText,
      attemptId: input.attemptId,
      ...(input.conversationTimeoutMs !== undefined ? { conversationTimeoutMs: input.conversationTimeoutMs } : {}),
      ...(input.onBeforeSend ? { onBeforeSend: input.onBeforeSend } : {}),
    });
  }

  async submitTurn(input: {
    context: ProviderBrowserContext;
    conversationUrl: string;
    expectedConversationKey: string;
    expectedProjectId?: string;
    promptText: string;
    attemptId: string;
    baseline?: import("./chatgpt-page-driver.js").TurnBaseline;
    onBeforeSend?: () => Promise<void> | void;
  }): Promise<import("./chatgpt-page-driver.js").PromptSubmission> {
    const canonical = canonicalReviewerConversation(input.conversationUrl);
    const target = makeBoundTarget({
      context: input.context,
      conversationUrl: canonical.url,
      conversationKey: input.expectedConversationKey,
      projectKey: input.expectedProjectId ?? canonical.projectKey,
    });
    const pageDriver = new ChatGptPageDriver(input.context.cdp, target);
    const baseline = input.baseline ?? await pageDriver.captureBaseline();
    return pageDriver.submitPrompt({
      prompt: input.promptText,
      attemptId: input.attemptId,
      expectedConversationKey: input.expectedConversationKey,
      baseline,
      ...(input.onBeforeSend ? { onBeforeSend: input.onBeforeSend } : {}),
    });
  }

  async captureTurnBaseline(input: {
    context: ProviderBrowserContext;
    conversationUrl: string;
    expectedConversationKey: string;
    expectedProjectId?: string;
  }): Promise<import("./chatgpt-page-driver.js").TurnBaseline> {
    const canonical = canonicalReviewerConversation(input.conversationUrl);
    const target = makeBoundTarget({
      context: input.context,
      conversationUrl: canonical.url,
      conversationKey: input.expectedConversationKey,
      projectKey: input.expectedProjectId ?? canonical.projectKey,
    });
    return new ChatGptPageDriver(input.context.cdp, target).captureBaseline();
  }

  async observeGeneration(input: {
    context: ProviderBrowserContext;
    conversationUrl: string;
    expectedConversationKey: string;
    expectedProjectId?: string;
    baseline: import("./chatgpt-page-driver.js").TurnBaseline;
    attemptId?: string;
  }): Promise<ProviderGenerationObservation> {
    const canonical = canonicalReviewerConversation(input.conversationUrl);
    const target = makeBoundTarget({
      context: input.context,
      conversationUrl: canonical.url,
      conversationKey: input.expectedConversationKey,
      projectKey: input.expectedProjectId ?? canonical.projectKey,
    });
    const pageDriver = new ChatGptPageDriver(input.context.cdp, target);
    const readiness = await pageDriver.inspect(input.expectedConversationKey);
    const authBlockedStatuses = new Set([
      "login_required",
      "verification_required",
      "identity_provider_rejected",
      "identity_provider_unsupported_browser",
      "session_expired",
      "authentication_handoff_failed",
    ]);
    if (authBlockedStatuses.has(readiness.status)) {
      return {
        state: "blocked",
        generating: false,
        readyForPrompt: false,
        authBlocked: true,
        authBlockedReason: readiness.status,
      };
    }
    const partial = await pageDriver.observePartialResponse(input.baseline, input.attemptId ?? "");
    const state = partial.state;
    return {
      state,
      generating: state === "generating",
      readyForPrompt: readiness.status === "ready",
      authBlocked: false,
      assistantMessageCount: partial.assistantMessageCount,
      attemptPresent: partial.attemptPresent,
      ...(partial.textSha256 ? { textSha256: partial.textSha256 } : {}),
      ...(partial.textPrefix !== undefined ? { textPrefix: partial.textPrefix } : {}),
      capturedAt: partial.capturedAt,
    };
  }
}
