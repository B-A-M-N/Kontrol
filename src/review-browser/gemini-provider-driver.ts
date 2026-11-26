/** Gemini browser transport. Workflow and settlement authority remain in Kontrol. */
import { createHash } from "node:crypto";
import type { WebUiProjectBinding } from "../webui-projects/types.js";
import type {
  ProviderBrowserContext,
  ProviderConversationObservation,
  ProviderGenerationObservation,
  ProviderProjectPolicyObservation,
  WebUiProviderDriver,
} from "./provider-driver.js";
import type {
  DraftPreparationResult,
  GenerationState,
  PreparedPromptDraft,
  PromptAcceptanceEvidence,
  PromptSubmission,
  TurnBaseline,
} from "./turn-types.js";
import { observeComposerDraft } from "./draft-observation.js";

const ORIGIN = "https://gemini.google.com";
const MAX_PROMPT_BYTES = 48_000;
const COMPOSERS = ["rich-textarea [contenteditable='true']", "[contenteditable='true'][role='textbox']", "textarea"];
// Explicit Gemini send controls only — never fall back to an arbitrary generic
// `button[type='submit']` that could trigger unrelated page forms.
const SENDS = [
  "button[aria-label*='Send' i]",
  "button[data-test-id*='send' i]",
  "button.send-button",
];
const STOPS = ["button[aria-label*='Stop' i]", "button[data-test-id*='stop' i]"];
const PROJECT_UNSUPPORTED = "Gemini project isolation and managed-instructions policy are not implemented; refusing project-bound review delivery.";

function identity(url: string): { url: string; key: string } | undefined {
  try {
    const parsed = new URL(url);
    // Require HTTPS explicitly — never accept http:, javascript:, or file: URLs.
    if (parsed.protocol !== "https:") return;
    if (parsed.hostname.toLowerCase() !== "gemini.google.com") return;
    const match = parsed.pathname.match(/^\/app(?:\/([A-Za-z0-9_-]{4,200}))?\/?$/);
    if (!match) return;
    if (!match[1]) return { url: `${ORIGIN}/app`, key: "gemini-new" };
    return { url: `${ORIGIN}/app/${match[1]}`, key: match[1] };
  } catch {
    return;
  }
}

function contextFingerprint(key: string): string {
  return createHash("sha256").update(`kontrol-webui-conversation-v1:gemini:${key}`).digest("hex");
}

function normalizePromptText(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim();
}

function promptNormalizedSha256(value: string): string {
  return createHash("sha256").update(normalizePromptText(value), "utf8").digest("hex");
}

function validatePromptSize(promptText: string): boolean {
  return Boolean(promptText.trim()) && Buffer.byteLength(promptText, "utf8") <= MAX_PROMPT_BYTES;
}

async function evaluate<T>(context: ProviderBrowserContext, expression: string): Promise<T | undefined> {
  const result = await context.cdp.send<{ result?: { value?: T } }>("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, context.sessionId);
  return result.result?.value;
}

function projectUnsupported(provider: "gemini", authRevision?: number): ProviderProjectPolicyObservation {
  return {
    provider,
    verified: false,
    memoryMode: "unknown",
    contextIsolationAssurance: "unverified",
    sharingStatus: "unknown",
    accountIdentityAssurance: "unverified",
    ...(authRevision !== undefined ? { authRevision } : {}),
  };
}

interface AcceptedAttemptEntry {
  attemptId: string;
  compositeKey: string;
  promptSha256: string;
  result: PromptSubmission;
}

export class GeminiProviderDriver implements WebUiProviderDriver {
  readonly provider = "gemini" as const;
  readonly capabilities = {
    supportsNativeReviewDelivery: true,
    supportsDeliveryScopedClientSettlement: true,
    supportsProjectPolicy: false,
    supportsPinnedConversationBinding: false,
    supportsPersistentSessionThread: true,
  } as const;
  private readonly acceptedByComposite = new Map<string, AcceptedAttemptEntry>();
  private readonly acceptedPromptByAttempt = new Map<string, string>();

  authenticationStartUrl(): string { return `${ORIGIN}/app`; }

  canonicalConversationIdentity(value: string): ProviderConversationObservation | undefined {
    const parsed = identity(value);
    return parsed ? {
      provider: "gemini",
      conversationUrl: parsed.url,
      conversationKey: parsed.key,
      conversationFingerprint: contextFingerprint(parsed.key),
    } : undefined;
  }

  async inspectAuthentication({ context }: { context: ProviderBrowserContext }) {
    const value = await evaluate<{
      url: string;
      composerVisible?: boolean;
      authenticated?: boolean;
      signInLinkVisible?: boolean;
      accountBadgePresent?: boolean;
      login: boolean;
      verification: boolean;
    }>(context, `(() => {
      const url = location.href, host = location.hostname.toLowerCase(), body = (document.body?.innerText || '').toLowerCase();
      const visible = e => { const r=e.getBoundingClientRect(),s=getComputedStyle(e); return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'; };
      const composers = [...new Set(${JSON.stringify(COMPOSERS)}.flatMap(s => [...document.querySelectorAll(s)]))].filter(visible);
      const signInLinkVisible = [...document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin" i], button[aria-label*="Sign in" i], a[aria-label*="Sign in" i]')].some(visible);
      const accountBadgePresent = [...document.querySelectorAll('a[aria-label*="Google Account" i], button[aria-label*="Google Account" i], img[alt*="Google Account" i]')].some(visible);
      return {
        url,
        composerVisible: host === 'gemini.google.com' && composers.length > 0,
        signInLinkVisible,
        accountBadgePresent,
        login: host === 'accounts.google.com' || /sign in to continue|you need to sign in/.test(body),
        verification: /verify you are human|unusual traffic|security check/.test(body) || !!document.querySelector('iframe[src*="recaptcha" i]'),
      };
    })()`);
    const origin = (() => { try { const u = new URL(value?.url ?? ""); return u.protocol === "https:" ? u.origin : undefined; } catch { return undefined; } })();
    if (!value) {
      return {
        provider: "gemini" as const,
        state: "unknown" as const,
        accountIdentityAssurance: "unverified" as const,
        canonicalOrigin: ORIGIN,
      };
    }
    if (value.verification) {
      return {
        provider: "gemini" as const,
        state: "verification_required" as const,
        accountIdentityAssurance: "unverified" as const,
        canonicalOrigin: ORIGIN,
        observedUrl: value.url,
        reason: "verification_required",
      };
    }
    if (value.login || value.signInLinkVisible || origin !== ORIGIN) {
      return {
        provider: "gemini" as const,
        state: "login_required" as const,
        accountIdentityAssurance: "unverified" as const,
        canonicalOrigin: ORIGIN,
        observedUrl: value.url,
        reason: "login_required",
      };
    }
    // Keep accountIdentityAssurance strictly "unverified" when exact account email/ID
    // is not positively verified; distinguish composer availability + absence of sign-in prompt
    // from verified account identity.
    const composerVisible = Boolean(value.composerVisible ?? value.authenticated);
    const sessionAuthenticated = composerVisible && !value.signInLinkVisible;
    return {
      provider: "gemini" as const,
      state: sessionAuthenticated ? "authenticated" as const : "unknown" as const,
      accountIdentityAssurance: "unverified" as const,
      canonicalOrigin: ORIGIN,
      observedUrl: value.url,
      ...(!value.accountBadgePresent && sessionAuthenticated ? { reason: "account_identity_unverified" } : {}),
    };
  }

  async inspectCurrentProject({ authRevision }: { context: ProviderBrowserContext; authRevision?: number }) { return projectUnsupported("gemini", authRevision); }
  async openProject({ authRevision }: { context: ProviderBrowserContext; binding: WebUiProjectBinding; authRevision?: number }) { return projectUnsupported("gemini", authRevision); }
  async verifyProjectIdentity({ binding, authRevision }: { context: ProviderBrowserContext; binding: WebUiProjectBinding; authRevision?: number }) {
    return { ok: false, reason: "provider_project_policy_unsupported", observation: projectUnsupported("gemini", authRevision ?? binding.verifiedAuthRevision) };
  }
  async verifyProjectPolicy({ binding, expectedAuthRevision }: { context: ProviderBrowserContext; binding: WebUiProjectBinding; expectedAuthRevision?: number }) {
    return { ok: false, reason: "provider_project_policy_unsupported", observation: projectUnsupported("gemini", expectedAuthRevision ?? binding.verifiedAuthRevision) };
  }
  async verifyProject(input: { context: ProviderBrowserContext; binding: WebUiProjectBinding; authRevision?: number }) {
    return this.verifyProjectPolicy({ ...input, expectedAuthRevision: input.authRevision });
  }
  async createProject({ authRevision }: { context: ProviderBrowserContext; projectName: string; memoryMode: "project_only"; managedInstructions: string; authRevision?: number }) { return projectUnsupported("gemini", authRevision); }
  async readManagedInstructions(_input: { context: ProviderBrowserContext; binding: WebUiProjectBinding }): Promise<string | undefined> { return undefined; }
  async writeManagedInstructions(_input: { context: ProviderBrowserContext; binding: WebUiProjectBinding; instructions: string }): Promise<void> { throw new Error(PROJECT_UNSUPPORTED); }
  async openProjectComposer({ authRevision }: { context: ProviderBrowserContext; binding: WebUiProjectBinding; authRevision?: number }) { return projectUnsupported("gemini", authRevision); }

  async restoreConversation(input: { context: ProviderBrowserContext; conversationUrl: string; expectedConversationKey: string; expectedProjectId?: string }) {
    if (input.expectedProjectId) return { ok: false, reason: "provider_project_policy_unsupported" };
    const observed = await evaluate<{ url: string; generating: boolean }>(input.context, `(() => {
      const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const stops = [...new Set(${JSON.stringify(STOPS)}.flatMap(s => [...document.querySelectorAll(s)]))].filter(visible);
      return { url: location.href, generating: stops.length > 0 };
    })()`);
    const parsed = observed && identity(observed.url);
    if (!parsed || parsed.key !== input.expectedConversationKey) return { ok: false, reason: "wrong_conversation" };
    const observation: ProviderConversationObservation = {
      provider: "gemini",
      conversationUrl: parsed.url,
      conversationKey: parsed.key,
      conversationFingerprint: contextFingerprint(parsed.key),
    };
    return { ok: true, generationActive: Boolean(observed.generating), observation };
  }

  async captureTurnBaseline(input: { context: ProviderBrowserContext; conversationUrl: string; expectedConversationKey: string }): Promise<TurnBaseline> {
    const observed = await this.restoreConversation(input);
    if (!observed.ok) throw new Error(`Gemini conversation is not bound: ${observed.reason ?? "unknown"}`);
    const result = await evaluate<{ users: number; assistants: number }>(
      input.context,
      `(() => ({users:document.querySelectorAll('user-query,[data-test-id*="user-query" i]').length,assistants:document.querySelectorAll('model-response,[data-test-id*="model-response" i]').length}))()`,
    );
    if (!result || typeof result.users !== "number" || typeof result.assistants !== "number") {
      throw new Error("Gemini turn baseline observation unavailable.");
    }
    return {
      conversationKey: input.expectedConversationKey,
      userMessageCount: result.users,
      assistantMessageCount: result.assistants,
      capturedAt: new Date().toISOString(),
    };
  }

  async submitFreshTurn(input: { context: ProviderBrowserContext; promptText: string; attemptId: string; expectedProjectId?: string; conversationTimeoutMs?: number; onBeforeSend?: () => Promise<void> | void }): Promise<PromptSubmission> {
    if (input.expectedProjectId) return { status: "rejected", reason: "provider_project_policy_unsupported" };
    if (!validatePromptSize(input.promptText)) return { status: "rejected", reason: "prompt_size_invalid" };
    return this.sendPrompt(input.context, input.promptText, input.attemptId, { fresh: true, timeoutMs: input.conversationTimeoutMs, onBeforeSend: input.onBeforeSend });
  }

  async submitTurn(input: { context: ProviderBrowserContext; conversationUrl: string; expectedConversationKey: string; expectedProjectId?: string; promptText: string; attemptId: string; baseline?: TurnBaseline; onBeforeSend?: () => Promise<void> | void }): Promise<PromptSubmission> {
    if (input.expectedProjectId) return { status: "rejected", reason: "provider_project_policy_unsupported" };
    if (!validatePromptSize(input.promptText)) return { status: "rejected", reason: "prompt_size_invalid" };
    const current = await this.restoreConversation(input);
    if (!current.ok) return { status: "rejected", reason: current.reason ?? "wrong_conversation" };
    return this.sendPrompt(input.context, input.promptText, input.attemptId, { fresh: false, expectedKey: input.expectedConversationKey, baseline: input.baseline, onBeforeSend: input.onBeforeSend });
  }

  async prepareTurnDraft(input: {
    context: ProviderBrowserContext;
    isFresh: boolean;
    conversationUrl?: string;
    expectedConversationKey?: string;
    expectedProjectId?: string;
    promptText: string;
    attemptId: string;
    baseline?: TurnBaseline;
    allowExistingExactDraft?: boolean;
  }): Promise<DraftPreparationResult> {
    if (input.expectedProjectId) return { status: "rejected", reason: "provider_project_policy_unsupported", draftPresent: false };
    if (!validatePromptSize(input.promptText)) return { status: "rejected", reason: "prompt_size_invalid", draftPresent: false };
    if (!input.isFresh) {
      const current = await this.restoreConversation({
        context: input.context,
        conversationUrl: input.conversationUrl ?? "",
        expectedConversationKey: input.expectedConversationKey ?? "",
      });
      if (!current.ok) return { status: "rejected", reason: current.reason ?? "wrong_conversation", draftPresent: false };
    }
    const prepared = await this.prepareComposer(input.context, input.promptText, input.attemptId, {
      fresh: input.isFresh,
      expectedKey: input.expectedConversationKey,
      baseline: input.baseline,
      allowExistingExactDraft: input.allowExistingExactDraft,
    });
    if (prepared.status !== "prepared") return prepared;
    return {
      status: "prepared",
      draft: {
        attemptId: input.attemptId,
        promptText: input.promptText,
        promptSha256: promptNormalizedSha256(input.promptText),
        isFresh: input.isFresh,
        conversationUrl: prepared.url,
        conversationKey: input.isFresh ? "" : (input.expectedConversationKey ?? ""),
        baseline: prepared.baseline,
        preparedAt: new Date().toISOString(),
        reusedExistingDraft: prepared.reusedExistingDraft,
      },
    };
  }

  async dispatchPreparedDraft(input: {
    context: ProviderBrowserContext;
    draft: PreparedPromptDraft;
    onBeforeSend?: () => Promise<void> | void;
    conversationTimeoutMs?: number;
  }): Promise<PromptSubmission> {
    return this.clickAndObserve(input.context, input.draft, {
      onBeforeSend: input.onBeforeSend,
      timeoutMs: input.conversationTimeoutMs,
    });
  }

  private async prepareComposer(
    context: ProviderBrowserContext,
    promptText: string,
    attemptId: string,
    options: { fresh: boolean; expectedKey?: string; baseline?: TurnBaseline; allowExistingExactDraft?: boolean },
  ): Promise<
    | { status: "prepared"; url: string; baseline: TurnBaseline; reusedExistingDraft: boolean }
    | Exclude<DraftPreparationResult, { status: "prepared" }>
  > {
    const promptSha256 = createHash("sha256").update(promptText).digest("hex");
    const compositeKey = `${this.provider}:${context.targetId}:${context.browserGeneration}:${options.fresh ? "fresh" : (options.expectedKey ?? "")}:${attemptId}:${promptSha256}`;
    const priorPrompt = this.acceptedPromptByAttempt.get(attemptId);
    if (priorPrompt && priorPrompt !== promptSha256) {
      return { status: "rejected", reason: "attempt_id_reused_with_different_prompt" };
    }
    const prior = this.acceptedByComposite.get(compositeKey);
    if (prior && prior.result.status === "accepted") {
      return { status: "already_accepted", submission: prior.result };
    }

    const preState = await evaluate<{ url: string; users: number; generating: boolean }>(
      context,
      `(() => {
        const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
        const stops = [...new Set(${JSON.stringify(STOPS)}.flatMap(s => [...document.querySelectorAll(s)]))].filter(visible);
        return {
          url: location.href,
          users: document.querySelectorAll('user-query,[data-test-id*="user-query" i]').length,
          generating: stops.length > 0,
        };
      })()`,
    );
    if (!preState || typeof preState.users !== "number") {
      return { status: "rejected", reason: "baseline_observation_unavailable", draftPresent: false };
    }
    if (preState.generating) {
      return { status: "rejected", reason: "generation_already_active", draftPresent: false };
    }
    if (options.fresh) {
      const preId = identity(preState.url);
      if (!preId || preId.key !== "gemini-new" || preState.users !== 0) {
        return { status: "rejected", reason: "fresh_target_not_ready", draftPresent: false };
      }
    }
    const baseline: TurnBaseline = options.baseline ?? {
      conversationKey: options.expectedKey ?? "",
      userMessageCount: preState.users,
      assistantMessageCount: 0,
      capturedAt: new Date().toISOString(),
    };

    // Inspect composer WITHOUT deleting foreign human-authored drafts.
    const inspected = await evaluate<{ status: string; reason?: string; text?: string }>(context, `(() => {
      const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const inputs = [...new Set(${JSON.stringify(COMPOSERS)}.flatMap(s => [...document.querySelectorAll(s)]))].filter(visible);
      if (inputs.length !== 1) return { status: 'rejected', reason: 'composer_unavailable' };
      const el = inputs[0];
      const text = el instanceof HTMLTextAreaElement ? el.value : (el.innerText || '');
      if (text.trim()) return { status: 'non_empty', text };
      el.focus();
      return { status: 'prepared' };
    })()`);
    if (!inspected || inspected.status === "rejected" || (inspected.status !== "prepared" && inspected.status !== "non_empty")) {
      return { status: "rejected", reason: inspected?.reason ?? "composer_unavailable", draftPresent: false };
    }
    let reusedExistingDraft = false;
    if (inspected.status === "non_empty") {
      const draftState = observeComposerDraft(inspected.text ?? "", promptText, attemptId);
      if (draftState.kind === "foreign_draft") {
        return {
          status: "rejected",
          reason: "foreign_draft_present",
          draftState,
          observedDraft: draftState,
          draftPresent: false,
          foreignDraftPresent: true,
        };
      }
      if (draftState.kind === "expected_draft") {
        if (options.allowExistingExactDraft === true) {
          reusedExistingDraft = true;
        } else {
          return {
            status: "rejected",
            reason: "kontrol_draft_present",
            draftState,
            observedDraft: draftState,
            draftPresent: true,
            foreignDraftPresent: false,
          };
        }
      }
      if (draftState.kind === "other_kontrol_draft") {
        return {
          status: "rejected",
          reason: "other_kontrol_draft_present",
          draftState,
          observedDraft: draftState,
          draftPresent: false,
          foreignDraftPresent: false,
        };
      }
    }

    if (!reusedExistingDraft) {
      try {
        await context.cdp.send("Input.insertText", { text: promptText }, context.sessionId);
      } catch {
        return { status: "rejected", reason: "browser_transport_failed", draftPresent: false };
      }
    }

    const text = JSON.stringify(promptText);
    const verified = await evaluate<{ status: string; reason?: string }>(context, `(() => {
      const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const enabled = b => !b.disabled && b.getAttribute('aria-disabled') !== 'true';
      const inputs = [...new Set(${JSON.stringify(COMPOSERS)}.flatMap(s => [...document.querySelectorAll(s)]))].filter(visible);
      if (inputs.length !== 1) return { status: 'rejected', reason: 'composer_unavailable' };
      const el = inputs[0];
      const content = el instanceof HTMLTextAreaElement ? el.value : el.innerText;
      if (content !== ${text}) return { status: 'rejected', reason: 'prompt_entry_unconfirmed' };
      const container = el.closest('form, input-area-v2, .input-area, [class*="input-area"], [class*="composer"]') || document;
      const scopedButtons = [...new Set(${JSON.stringify(SENDS)}.flatMap(s => [...container.querySelectorAll(s)]))].filter(visible);
      const buttons = scopedButtons.length > 0
        ? scopedButtons
        : [...new Set(${JSON.stringify(SENDS)}.flatMap(s => [...document.querySelectorAll(s)]))].filter(visible);
      if (buttons.length !== 1) return { status: 'rejected', reason: 'send_control_unavailable' };
      if (!enabled(buttons[0])) return { status: 'rejected', reason: 'send_control_disabled' };
      return { status: 'prepared' };
    })()`);
    if (!verified || (verified.status !== "prepared" && verified.status !== "ready" && verified.status !== "sent")) {
      return {
        status: "rejected",
        reason: verified?.reason ?? "browser_transport_failed",
        draftPresent: verified?.reason !== "prompt_entry_unconfirmed",
      };
    }
    return { status: "prepared", url: preState.url, baseline, reusedExistingDraft };
  }

  private async clickAndObserve(
    context: ProviderBrowserContext,
    draft: PreparedPromptDraft,
    options: { onBeforeSend?: () => Promise<void> | void; timeoutMs?: number },
  ): Promise<PromptSubmission> {
    const promptText = draft.promptText;
    const attemptId = draft.attemptId;
    const text = JSON.stringify(promptText);
    const promptSha256 = createHash("sha256").update(promptText).digest("hex");
    const expectedNormalizedSha256 = promptNormalizedSha256(promptText);
    const compositeKey = `${this.provider}:${context.targetId}:${context.browserGeneration}:${draft.isFresh ? "fresh" : draft.conversationKey}:${attemptId}:${promptSha256}`;
    const before = draft.baseline?.userMessageCount ?? 0;

    // Pre-send check right before the irreversible send boundary.
    const preCheck = await evaluate<{ status: string; reason?: string }>(context, `(() => {
      const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const enabled = b => !b.disabled && b.getAttribute('aria-disabled') !== 'true';
      const inputs = [...new Set(${JSON.stringify(COMPOSERS)}.flatMap(s => [...document.querySelectorAll(s)]))].filter(visible);
      if (inputs.length !== 1) return { status: 'rejected', reason: 'composer_unavailable' };
      const el = inputs[0];
      const content = el instanceof HTMLTextAreaElement ? el.value : el.innerText;
      if (content !== ${text}) return { status: 'rejected', reason: 'prompt_entry_unconfirmed' };
      const container = el.closest('form, input-area-v2, .input-area, [class*="input-area"], [class*="composer"]') || document;
      const scopedButtons = [...new Set(${JSON.stringify(SENDS)}.flatMap(s => [...container.querySelectorAll(s)]))].filter(visible);
      const buttons = scopedButtons.length > 0
        ? scopedButtons
        : [...new Set(${JSON.stringify(SENDS)}.flatMap(s => [...document.querySelectorAll(s)]))].filter(visible);
      if (buttons.length !== 1) return { status: 'rejected', reason: 'send_control_unavailable' };
      if (!enabled(buttons[0])) return { status: 'rejected', reason: 'send_control_disabled' };
      return { status: 'prepared' };
    })()`);
    if (!preCheck || (preCheck.status !== "prepared" && preCheck.status !== "ready" && preCheck.status !== "sent")) {
      return { status: "rejected", reason: preCheck?.reason ?? "browser_transport_failed", draftPresent: true };
    }

    // Irreversible submission boundary hook.
    await options.onBeforeSend?.();

    const sent = await evaluate<{ status: string; reason?: string }>(context, `(() => {
      const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const enabled = b => !b.disabled && b.getAttribute('aria-disabled') !== 'true';
      const inputs = [...new Set(${JSON.stringify(COMPOSERS)}.flatMap(s => [...document.querySelectorAll(s)]))].filter(visible);
      if (inputs.length !== 1) return { status: 'rejected', reason: 'composer_unavailable' };
      const el = inputs[0];
      const content = el instanceof HTMLTextAreaElement ? el.value : el.innerText;
      if (content !== ${text}) return { status: 'rejected', reason: 'prompt_entry_unconfirmed' };
      const container = el.closest('form, input-area-v2, .input-area, [class*="input-area"], [class*="composer"]') || document;
      const scopedButtons = [...new Set(${JSON.stringify(SENDS)}.flatMap(s => [...container.querySelectorAll(s)]))].filter(visible);
      const buttons = scopedButtons.length > 0
        ? scopedButtons
        : [...new Set(${JSON.stringify(SENDS)}.flatMap(s => [...document.querySelectorAll(s)]))].filter(visible);
      if (buttons.length !== 1) return { status: 'rejected', reason: 'send_control_unavailable' };
      if (!enabled(buttons[0])) return { status: 'rejected', reason: 'send_control_disabled' };
      buttons[0].click();
      return { status: 'sent' };
    })()`);
    if (!sent || sent.status !== "sent") {
      return { status: "uncertain", reason: sent?.reason ?? "send_click_uncertain", submissionInvoked: true, draftPresent: true };
    }

    // Post-send boundary crossed: failure to positively observe acceptance now
    // returns `uncertain`, NEVER `rejected`, so callers fence against duplicate sends.
    const deadline = Date.now() + (options.timeoutMs ?? 10_000);
    while (Date.now() < deadline) {
      const observed = await evaluate<{ url: string; users: number; lastUserText: string }>(
        context,
        `(() => {
          const items = [...document.querySelectorAll('user-query,[data-test-id*="user-query" i]')];
          const last = items.length > 0 ? (items[items.length - 1].innerText || '') : '';
          return { url: location.href, users: items.length, lastUserText: last };
        })()`,
      );
      const parsed = observed && identity(observed.url);
      const urlMatches = Boolean(parsed && (draft.isFresh ? parsed.key !== "gemini-new" : parsed.key === draft.conversationKey));
      const userCountIncreased = typeof observed?.users === "number" && observed.users > before;
      const lastUserMatches = typeof observed?.lastUserText === "string"
        && observed.lastUserText.trim().length > 0
        && promptNormalizedSha256(observed.lastUserText) === expectedNormalizedSha256;
      if (parsed && urlMatches && userCountIncreased && lastUserMatches) {
        const now = new Date().toISOString();
        const fp = contextFingerprint(parsed.key);
        const acceptanceEvidence: PromptAcceptanceEvidence = {
          conversationUrl: parsed.url,
          conversationKey: parsed.key,
          conversationFingerprint: fp,
          attemptId,
          promptSha256: expectedNormalizedSha256,
          userMessageCount: observed.users,
          observedAt: now,
          verifiedBy: "dom_user_message_exact",
        };
        const accepted: PromptSubmission = {
          status: "accepted",
          submittedAt: now,
          conversationKey: parsed.key,
          conversationUrl: parsed.url,
          conversationFingerprint: fp,
          acceptanceEvidence,
        };
        if (this.acceptedByComposite.size >= 256) {
          const oldestKey = this.acceptedByComposite.keys().next().value;
          if (oldestKey) {
            const oldest = this.acceptedByComposite.get(oldestKey);
            this.acceptedByComposite.delete(oldestKey);
            if (oldest) this.acceptedPromptByAttempt.delete(oldest.attemptId);
          }
        }
        this.acceptedByComposite.set(compositeKey, { attemptId, compositeKey, promptSha256, result: accepted });
        this.acceptedPromptByAttempt.set(attemptId, promptSha256);
        return accepted;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { status: "uncertain", reason: "prompt_acceptance_not_observed", submissionInvoked: true };
  }

  private async sendPrompt(
    context: ProviderBrowserContext,
    promptText: string,
    attemptId: string,
    options: { fresh: boolean; expectedKey?: string; baseline?: TurnBaseline; timeoutMs?: number; onBeforeSend?: () => Promise<void> | void },
  ): Promise<PromptSubmission> {
    const prep = await this.prepareComposer(context, promptText, attemptId, options);
    if (prep.status === "already_accepted") return prep.submission;
    if (prep.status === "rejected") {
      return {
        status: "rejected",
        reason: prep.reason,
        ...(prep.draftPresent !== undefined ? { draftPresent: prep.draftPresent } : {}),
        ...(prep.foreignDraftPresent !== undefined ? { foreignDraftPresent: prep.foreignDraftPresent } : {}),
      };
    }
    if (prep.status === "uncertain") {
      return { status: "uncertain", reason: prep.reason, submissionInvoked: false };
    }
    return this.clickAndObserve(
      context,
      {
        attemptId,
        promptText,
        promptSha256: promptNormalizedSha256(promptText),
        isFresh: options.fresh,
        conversationUrl: prep.url,
        conversationKey: options.fresh ? "" : (options.expectedKey ?? ""),
        baseline: prep.baseline,
        preparedAt: new Date().toISOString(),
        reusedExistingDraft: prep.reusedExistingDraft,
      },
      { onBeforeSend: options.onBeforeSend, timeoutMs: options.timeoutMs },
    );
  }

  async observeGeneration(input: { context: ProviderBrowserContext; conversationUrl: string; expectedConversationKey: string; expectedProjectId?: string; baseline: TurnBaseline; attemptId?: string }): Promise<ProviderGenerationObservation> {
    const restored = await this.restoreConversation(input);
    if (!restored.ok) {
      return {
        state: "blocked",
        generating: false,
        readyForPrompt: false,
        authBlocked: restored.reason === "login_required",
        authBlockedReason: restored.reason,
      };
    }
    const value = await evaluate<{ generating: boolean; users: number; assistants: number; text: string }>(input.context, `(() => {
      const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const stops = [...new Set(${JSON.stringify(STOPS)}.flatMap(s => [...document.querySelectorAll(s)]))].filter(visible);
      const users = document.querySelectorAll('user-query,[data-test-id*="user-query" i]').length;
      const responses = [...document.querySelectorAll('model-response,[data-test-id*="model-response" i]')];
      return { generating: stops.length > 0, users, assistants: responses.length, text: (responses.at(-1)?.innerText || '').slice(0, 4000) };
    })()`);
    if (!value) return { state: "unknown", generating: false, readyForPrompt: false, authBlocked: false };
    const state: GenerationState = value.generating
      ? "generating"
      : value.assistants > input.baseline.assistantMessageCount
        ? "finished"
        : "not_started";
    return {
      state,
      generating: value.generating,
      readyForPrompt: !value.generating,
      authBlocked: false,
      assistantMessageCount: value.assistants,
      attemptPresent: value.users > input.baseline.userMessageCount,
      textPrefix: value.text,
      textSha256: createHash("sha256").update(value.text).digest("hex"),
      capturedAt: new Date().toISOString(),
    };
  }
}
