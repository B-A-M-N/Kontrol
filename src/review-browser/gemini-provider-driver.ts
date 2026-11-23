/** Gemini browser transport. Workflow and settlement authority remain in Kontrol. */
import { createHash } from "node:crypto";
import type { WebUiProjectBinding } from "../webui-projects/types.js";
import type { ProviderBrowserContext, ProviderConversationObservation, ProviderGenerationObservation, ProviderProjectPolicyObservation, WebUiProviderDriver } from "./provider-driver.js";
import type { GenerationState, PromptSubmission, TurnBaseline } from "./turn-types.js";

const ORIGIN = "https://gemini.google.com";
const COMPOSERS = ["rich-textarea [contenteditable='true']", "[contenteditable='true'][role='textbox']", "textarea"];
const SENDS = ["button[aria-label*='Send' i]", "button[data-test-id*='send' i]", "button[type='submit']"];
const STOPS = ["button[aria-label*='Stop' i]", "button[data-test-id*='stop' i]"];
const PROJECT_UNSUPPORTED = "Gemini project isolation and managed-instructions policy are not implemented; refusing project-bound review delivery.";

function identity(url: string): { url: string; key: string } | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() !== "gemini.google.com") return;
    const match = parsed.pathname.match(/^\/app(?:\/([A-Za-z0-9_-]{4,200}))?\/?$/);
    if (!match) return;
    if (!match[1]) return { url: `${ORIGIN}/app`, key: "gemini-new" };
    return { url: `${ORIGIN}/app/${match[1]}`, key: match[1] };
  } catch { return; }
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

async function evaluate<T>(context: ProviderBrowserContext, expression: string): Promise<T | undefined> {
  const result = await context.cdp.send<{ result?: { value?: T } }>("Runtime.evaluate", {
    expression, returnByValue: true, awaitPromise: true,
  }, context.sessionId);
  return result.result?.value;
}

function projectUnsupported(provider: "gemini", authRevision?: number): ProviderProjectPolicyObservation {
  return {
    provider, verified: false, memoryMode: "unknown", contextIsolationAssurance: "unverified",
    sharingStatus: "unknown", accountIdentityAssurance: "unverified",
    ...(authRevision !== undefined ? { authRevision } : {}),
  };
}

export class GeminiProviderDriver implements WebUiProviderDriver {
  readonly provider = "gemini" as const;
  readonly capabilities = {
    supportsNativeReviewDelivery: true,
    supportsDeliveryScopedClientSettlement: true,
    supportsProjectPolicy: false,
    supportsPinnedConversationBinding: false,
  } as const;
  private readonly acceptedAttempts = new Map<string, { promptSha256: string; result: PromptSubmission }>();

  authenticationStartUrl(): string { return `${ORIGIN}/app`; }

  canonicalConversationIdentity(value: string): ProviderConversationObservation | undefined {
    const parsed = identity(value);
    return parsed ? {
      provider: "gemini", conversationUrl: parsed.url, conversationKey: parsed.key,
      conversationFingerprint: contextFingerprint(parsed.key),
    } : undefined;
  }

  async inspectAuthentication({ context }: { context: ProviderBrowserContext }) {
    const value = await evaluate<{ url: string; authenticated: boolean; login: boolean; verification: boolean }>(context, `(() => {
      const url = location.href, host = location.hostname.toLowerCase(), body = (document.body?.innerText || '').toLowerCase();
      const visible = e => { const r=e.getBoundingClientRect(),s=getComputedStyle(e); return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'; };
      const composer = ${JSON.stringify(COMPOSERS)}.some(s => [...document.querySelectorAll(s)].some(visible));
      return { url, authenticated: host === 'gemini.google.com' && composer,
        login: host === 'accounts.google.com' || /sign in to continue|you need to sign in/.test(body),
        verification: /verify you are human|unusual traffic|security check/.test(body) || !!document.querySelector('iframe[src*="recaptcha" i]') };
    })()`);
    const origin = (() => { try { return new URL(value?.url ?? "").origin; } catch { return undefined; } })();
    if (!value) return { provider: "gemini" as const, state: "unknown" as const, accountIdentityAssurance: "unverified" as const, canonicalOrigin: ORIGIN };
    if (value.verification) return { provider: "gemini" as const, state: "verification_required" as const, accountIdentityAssurance: "unverified" as const, canonicalOrigin: ORIGIN, observedUrl: value.url, reason: "verification_required" };
    if (value.login || origin !== ORIGIN) return { provider: "gemini" as const, state: "login_required" as const, accountIdentityAssurance: "unverified" as const, canonicalOrigin: ORIGIN, observedUrl: value.url, reason: "login_required" };
    return { provider: "gemini" as const, state: value.authenticated ? "authenticated" as const : "unknown" as const, accountIdentityAssurance: "unverified" as const, canonicalOrigin: ORIGIN, observedUrl: value.url };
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
    const observed = await evaluate<{ url: string; generating: boolean }>(input.context, `({url:location.href,generating:${JSON.stringify(STOPS)}.some(s=>[...document.querySelectorAll(s)].some(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0}))})`);
    const parsed = observed && identity(observed.url);
    if (!parsed || parsed.key !== input.expectedConversationKey) return { ok: false, reason: "wrong_conversation" };
    const observation: ProviderConversationObservation = { provider: "gemini", conversationUrl: parsed.url, conversationKey: parsed.key, conversationFingerprint: contextFingerprint(parsed.key) };
    return { ok: true, generationActive: Boolean(observed.generating), observation };
  }

  async captureTurnBaseline(input: { context: ProviderBrowserContext; conversationUrl: string; expectedConversationKey: string }): Promise<TurnBaseline> {
    const observed = await this.restoreConversation(input);
    if (!observed.ok) throw new Error(`Gemini conversation is not bound: ${observed.reason ?? "unknown"}`);
    const result = await evaluate<{ users: number; assistants: number }>(input.context, `(() => ({users:document.querySelectorAll('user-query,[data-test-id*="user-query" i]').length,assistants:document.querySelectorAll('model-response,[data-test-id*="model-response" i]').length}))()`);
    return { conversationKey: input.expectedConversationKey, userMessageCount: result?.users ?? 0, assistantMessageCount: result?.assistants ?? 0, capturedAt: new Date().toISOString() };
  }

  async submitFreshTurn(input: { context: ProviderBrowserContext; promptText: string; attemptId: string; expectedProjectId?: string; conversationTimeoutMs?: number }): Promise<PromptSubmission> {
    if (input.expectedProjectId) return { status: "rejected", reason: "provider_project_policy_unsupported" };
    if (!input.promptText.trim() || Buffer.byteLength(input.promptText, "utf8") > 48_000) return { status: "rejected", reason: "prompt_size_invalid" };
    return this.sendPrompt(input.context, input.promptText, input.attemptId, { fresh: true, timeoutMs: input.conversationTimeoutMs });
  }

  async submitTurn(input: { context: ProviderBrowserContext; conversationUrl: string; expectedConversationKey: string; expectedProjectId?: string; promptText: string; attemptId: string; baseline?: TurnBaseline }): Promise<PromptSubmission> {
    if (input.expectedProjectId) return { status: "rejected", reason: "provider_project_policy_unsupported" };
    const current = await this.restoreConversation(input);
    if (!current.ok) return { status: "rejected", reason: current.reason ?? "wrong_conversation" };
    return this.sendPrompt(input.context, input.promptText, input.attemptId, { fresh: false, expectedKey: input.expectedConversationKey, baseline: input.baseline });
  }

  private async sendPrompt(context: ProviderBrowserContext, promptText: string, attemptId: string, options: { fresh: boolean; expectedKey?: string; baseline?: TurnBaseline; timeoutMs?: number }): Promise<PromptSubmission> {
    const text = JSON.stringify(promptText);
    const promptSha256 = createHash("sha256").update(promptText).digest("hex");
    const expectedNormalizedSha256 = promptNormalizedSha256(promptText);
    const prior = this.acceptedAttempts.get(attemptId);
    if (prior) return prior.promptSha256 === promptSha256
      ? prior.result
      : { status: "rejected", reason: "attempt_id_reused_with_different_prompt" };
    // Always capture the pre-send user-query count before clicking Send so even
    // fresh turns require a strictly new user message node to appear.
    let before = options.baseline?.userMessageCount;
    if (before === undefined) {
      const preCounts = await evaluate<{ users: number }>(
        context,
        `(() => ({users:document.querySelectorAll('user-query,[data-test-id*="user-query" i]').length}))()`,
      );
      before = typeof preCounts?.users === "number" ? preCounts.users : 0;
    }
    const prepared = await evaluate<{ status: string; reason?: string }>(context, `(() => {
      const visible=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
      const selectors=${JSON.stringify(COMPOSERS)}; const inputs=selectors.flatMap(s=>[...document.querySelectorAll(s)]).filter(visible);
      if(inputs.length!==1)return {status:'rejected',reason:'composer_unavailable'};
      const el=inputs[0]; el.focus();
      if(el instanceof HTMLTextAreaElement){el.select();document.execCommand('delete');}
      else {const selection=getSelection();const range=document.createRange();range.selectNodeContents(el);selection?.removeAllRanges();selection?.addRange(range);document.execCommand('delete');}
      return {status:'prepared'};
    })()`);
    if (!prepared || prepared.status !== "prepared") return { status: "rejected", reason: prepared?.reason ?? "composer_unavailable" };
    try {
      await context.cdp.send("Input.insertText", { text: promptText }, context.sessionId);
    } catch {
      return { status: "rejected", reason: "browser_transport_failed" };
    }
    const sent = await evaluate<{ status: string; reason?: string }>(context, `(() => {
      const visible=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
      const selectors=${JSON.stringify(COMPOSERS)}; const inputs=selectors.flatMap(s=>[...document.querySelectorAll(s)]).filter(visible);
      if(inputs.length!==1)return {status:'rejected',reason:'composer_unavailable'};
      const el=inputs[0]; const content=el instanceof HTMLTextAreaElement?el.value:el.innerText;
      if(content!==${text})return {status:'rejected',reason:'prompt_entry_unconfirmed'};
      const buttons=${JSON.stringify(SENDS)}.flatMap(s=>[...document.querySelectorAll(s)]).filter(visible);
      if(buttons.length!==1)return {status:'rejected',reason:'send_control_unavailable'};
      buttons[0].click(); return {status:'sent'};
    })()`);
    if (!sent || sent.status !== "sent") return { status: "rejected", reason: sent?.reason ?? "browser_transport_failed" };
    const deadline = Date.now() + (options.timeoutMs ?? 10_000);
    while (Date.now() < deadline) {
      // Never use document.body.innerText containment as acceptance evidence.
      // Require structured user-query node count increase, exact conversation
      // URL transition, and exact normalized SHA-256 match on the last user query.
      const observed = await evaluate<{ url: string; users: number; lastUserText: string }>(
        context,
        `(() => {
          const items = [...document.querySelectorAll('user-query,[data-test-id*="user-query" i]')];
          const last = items.length > 0 ? (items[items.length - 1].innerText || '') : '';
          return { url: location.href, users: items.length, lastUserText: last };
        })()`,
      );
      const parsed = observed && identity(observed.url);
      const urlMatches = Boolean(parsed && (options.fresh ? parsed.key !== "gemini-new" : parsed.key === options.expectedKey));
      const userCountIncreased = typeof observed?.users === "number" && observed.users > before;
      const lastUserMatches = typeof observed?.lastUserText === "string"
        && observed.lastUserText.trim().length > 0
        && promptNormalizedSha256(observed.lastUserText) === expectedNormalizedSha256;
      if (parsed && urlMatches && userCountIncreased && lastUserMatches) {
        const accepted: PromptSubmission = { status: "accepted", submittedAt: new Date().toISOString(), conversationKey: parsed.key,
          conversationUrl: parsed.url, conversationFingerprint: contextFingerprint(parsed.key) };
        if (this.acceptedAttempts.size >= 256) this.acceptedAttempts.delete(this.acceptedAttempts.keys().next().value!);
        this.acceptedAttempts.set(attemptId, { promptSha256, result: accepted });
        return accepted;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return { status: "uncertain", reason: "prompt_acceptance_not_observed" };
  }

  async observeGeneration(input: { context: ProviderBrowserContext; conversationUrl: string; expectedConversationKey: string; expectedProjectId?: string; baseline: TurnBaseline; attemptId?: string }): Promise<ProviderGenerationObservation> {
    const restored = await this.restoreConversation(input);
    if (!restored.ok) return { state: "blocked", generating: false, readyForPrompt: false, authBlocked: restored.reason === "login_required", authBlockedReason: restored.reason };
    const value = await evaluate<{ generating: boolean; users: number; assistants: number; text: string }>(input.context, `(() => {
      const visible=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
      const generating=${JSON.stringify(STOPS)}.flatMap(s=>[...document.querySelectorAll(s)]).some(visible);
      const users=document.querySelectorAll('user-query,[data-test-id*="user-query" i]').length;
      const responses=[...document.querySelectorAll('model-response,[data-test-id*="model-response" i]')];
      return {generating,users,assistants:responses.length,text:(responses.at(-1)?.innerText||'').slice(0,4000)};
    })()`);
    if (!value) return { state: "unknown", generating: false, readyForPrompt: false, authBlocked: false };
    const state: GenerationState = value.generating ? "generating" : value.assistants > input.baseline.assistantMessageCount ? "finished" : "not_started";
    return { state, generating: value.generating, readyForPrompt: !value.generating, authBlocked: false,
      assistantMessageCount: value.assistants, attemptPresent: value.users > input.baseline.userMessageCount,
      textPrefix: value.text, textSha256: createHash("sha256").update(value.text).digest("hex"), capturedAt: new Date().toISOString() };
  }
}
