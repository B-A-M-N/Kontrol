/**
 * ChatGPT Project DOM adapter (P0.2, P0.6, P0.11, P0.12).
 *
 * Isolates all ChatGPT Projects browser inspection, creation, settings/sharing
 * verification, instruction read/write, and fresh Project composer verification
 * behind a clean semantic adapter contract. Uses `ChatGptProjectIdentityParserV1`
 * for canonical URL parsing — never invents identity from page title alone, and
 * fails closed with `identity_ambiguous` when DOM shape is unrecognized.
 */
import { createHash } from "node:crypto";
import type { CdpClient } from "./cdp-client.js";
import { ChatGptProjectIdentityParserV1 } from "./chatgpt-identity.js";
import type { ObservedWebUiProject } from "../webui-projects/service.js";
import type {
  WebUiProjectBinding,
  WebUiProjectMemoryMode,
  WebUiProjectSharingStatus,
} from "../webui-projects/types.js";

export interface ChatGptProjectDriver {
  inspectCurrentProject(): Promise<ObservedWebUiProject>;
  openProject(binding: WebUiProjectBinding): Promise<ObservedWebUiProject>;
  verifyProject(binding: WebUiProjectBinding): Promise<ObservedWebUiProject>;
  /**
   * P0.11: Navigate to the exact Project root, positively verify Project identity,
   * verify no active `/c/...` conversation is selected, and confirm an empty
   * ready composer is present. Does NOT claim a conversation exists before the
   * first prompt creates it.
   */
  openProjectComposer(binding: WebUiProjectBinding): Promise<ObservedWebUiProject & { composerReady?: boolean }>;
  /** Alias for openProjectComposer. */
  openFreshConversationInProject(binding: WebUiProjectBinding): Promise<ObservedWebUiProject & { composerReady?: boolean }>;
  createProject(input: {
    suggestedTitle: string;
    memoryMode: "project_only";
    managedInstructions: string;
  }): Promise<ObservedWebUiProject>;
  readProjectInstructions(binding: WebUiProjectBinding): Promise<string | undefined>;
  writeProjectInstructions(binding: WebUiProjectBinding, instructions: string): Promise<void>;
}

/**
 * Isolated wrapper around `ChatGptProjectIdentityParserV1.parseProject`.
 */
export function extractObservedChatGptProjectKey(rawUrl: string): {
  projectKey?: string;
  canonicalUrl?: string;
  conversationKey?: string;
} {
  const parsed = ChatGptProjectIdentityParserV1.parseProject(rawUrl);
  if (!parsed) return {};
  return {
    projectKey: parsed.projectKey,
    canonicalUrl: parsed.canonicalUrl,
    ...(parsed.conversationKey ? { conversationKey: parsed.conversationKey } : {}),
  };
}

export function createChatGptProjectDriver(cdp: CdpClient, sessionId: string): ChatGptProjectDriver {
  async function evalValue<T>(expression: string): Promise<T | undefined> {
    const result = await cdp.send<{ result?: { value?: T } }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, sessionId);
    return result?.result?.value;
  }

  async function inspectCurrentProject(): Promise<ObservedWebUiProject> {
    const snapshot = await evalValue<{
      url: string;
      title: string;
      loginWall: boolean;
      hasProjectSurface: boolean;
      memoryMode: WebUiProjectMemoryMode;
      sharingStatus: WebUiProjectSharingStatus;
    }>(`(() => {
      const url = location.href;
      const bodyText = (document.body?.innerText || "").slice(0, 6000);
      const hasComposer = Boolean(document.querySelector('#prompt-textarea, [data-testid="prompt-textarea"], [contenteditable="true"][role="textbox"]'));
      const loginWall = (/log in|sign up|verify you are human/i.test(bodyText) && !hasComposer)
        || /^\\/(auth\\/(login|signin)|login)/.test(location.pathname);
      const heading = document.querySelector('[data-testid="project-title"], main h1, header h1')?.textContent?.trim() || document.title || "";

      // Positive DOM check for Project-specific surface (instructions button, project header, or project files/settings control).
      // Do NOT accept a generic ChatGPT composer alone — a Project-shaped URL without
      // Project-specific controls must fail closed as identity_ambiguous.
      const hasProjectSurface = Boolean(
        document.querySelector(
          '[data-testid="project-title"], [data-testid="project-instructions-button"], [data-testid="project-settings-button"], [data-testid="project-share-button"], [aria-label*="Project" i], [aria-label*="Add instructions" i], [aria-label*="Instructions" i]'
        )
      );

      // P0.5: Inspect explicit memory-mode attribute/setting rather than guessing.
      let memoryMode = "unknown";
      const memoryEl = document.querySelector('[data-testid="project-memory-mode"], [data-project-memory-mode]');
      const memoryAttr = (memoryEl?.getAttribute('data-project-memory-mode') || memoryEl?.textContent || "").toLowerCase();
      if (memoryAttr.includes("project-only") || memoryAttr.includes("project_only")) {
        memoryMode = "project_only";
      } else if (memoryAttr.includes("default")) {
        memoryMode = "default";
      } else if (memoryAttr.includes("disabled") || memoryAttr.includes("off")) {
        memoryMode = "memory_disabled";
      }

      // P0.6: Inspect explicit share control/attribute rather than arbitrary page text.
      let sharingStatus = "unknown";
      const shareEl = document.querySelector('[data-testid="project-share-status"], [data-project-sharing-status], [data-testid="project-share-button"]');
      const shareAttr = (shareEl?.getAttribute('data-project-sharing-status') || shareEl?.getAttribute('aria-label') || shareEl?.textContent || "").toLowerCase();
      if (shareAttr.includes("private") || shareAttr.includes("only you") || shareAttr.includes("only me")) {
        sharingStatus = "private";
      } else if (shareAttr.includes("shared") || shareAttr.includes("invited") || shareAttr.includes("members")) {
        sharingStatus = "shared";
      }

      // Item #2 / #6: Observe opaque first-party account ID ONLY from an explicit
      // authenticated account/profile surface (never generic [data-user-id], never email).
      const accountEl = document.querySelector('[data-testid="profile-button"][data-account-id], [data-testid="account-switcher"][data-account-id]');
      const opaqueAccountId = (accountEl?.getAttribute('data-account-id') || '').trim();
      const safeAccountId = opaqueAccountId && !opaqueAccountId.includes('@') ? opaqueAccountId.slice(0, 128) : '';

      return {
        url,
        title: heading.slice(0, 200),
        loginWall,
        hasProjectSurface,
        memoryMode,
        sharingStatus,
        safeAccountId,
      };
    })()`);

    if (!snapshot) return { status: "identity_ambiguous" };
    if (snapshot.loginWall) return { status: "authentication_required" };
    const extracted = extractObservedChatGptProjectKey(snapshot.url);
    if (!extracted.projectKey || !extracted.canonicalUrl) {
      return { status: "not_project", title: snapshot.title || undefined };
    }
    if (!snapshot.hasProjectSurface) {
      return {
        status: "identity_ambiguous",
        projectKey: extracted.projectKey,
        canonicalUrl: extracted.canonicalUrl,
        title: snapshot.title || undefined,
      };
    }
    const accountIdentitySha256 = (snapshot as { safeAccountId?: string }).safeAccountId
      ? createHash("sha256").update(`chatgpt-account-v1:${(snapshot as { safeAccountId?: string }).safeAccountId}`).digest("hex")
      : undefined;
    return {
      status: "verified_project",
      projectKey: extracted.projectKey,
      canonicalUrl: extracted.canonicalUrl,
      title: snapshot.title || undefined,
      memoryMode: snapshot.memoryMode ?? "unknown",
      sharingStatus: snapshot.sharingStatus ?? "unknown",
      accountIdentitySha256,
      accountIdentityAssurance: accountIdentitySha256 ? "verified" : "unverified",
    };
  }

  async function openProject(binding: WebUiProjectBinding): Promise<ObservedWebUiProject> {
    if (!binding.webuiProjectUrl || !binding.webuiProjectKey) {
      return { status: "not_project" };
    }
    await cdp.send("Page.navigate", { url: binding.webuiProjectUrl }, sessionId);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const observed = await inspectCurrentProject();
      if (observed.status === "authentication_required") return observed;
      if (observed.status === "verified_project" && observed.projectKey === binding.webuiProjectKey) {
        return observed;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return inspectCurrentProject();
  }

  async function verifyProject(binding: WebUiProjectBinding): Promise<ObservedWebUiProject> {
    const observed = await openProject(binding);
    if (observed.status !== "verified_project") return observed;
    if (binding.webuiProjectKey && observed.projectKey !== binding.webuiProjectKey) {
      return {
        status: "identity_ambiguous",
        projectKey: observed.projectKey,
        canonicalUrl: observed.canonicalUrl,
        title: observed.title,
      };
    }
    return observed;
  }

  async function openProjectComposer(binding: WebUiProjectBinding): Promise<ObservedWebUiProject & { composerReady?: boolean }> {
    const observed = await verifyProject(binding);
    if (observed.status !== "verified_project") return observed;

    // P0.11: Positively verify we are on the Project root (no active /c/<id> selected)
    // and an empty, enabled composer is ready.
    const composerCheck = await evalValue<{
      url: string;
      composerReady: boolean;
      composerEmpty: boolean;
    }>(`(() => {
      const selectors = ['#prompt-textarea', '[data-testid="prompt-textarea"]', '[contenteditable="true"][role="textbox"]'];
      const found = new Set();
      for (const s of selectors) {
        for (const el of document.querySelectorAll(s)) {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          if (r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden') found.add(el);
        }
      }
      if (found.size !== 1) return { url: location.href, composerReady: false, composerEmpty: false };
      const el = [...found][0];
      const disabled = el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true';
      const text = ('value' in el ? String(el.value || '') : String(el.innerText || '')).trim();
      return { url: location.href, composerReady: !disabled, composerEmpty: text.length === 0 };
    })()`);

    if (!composerCheck) {
      return { status: "identity_ambiguous", projectKey: observed.projectKey, canonicalUrl: observed.canonicalUrl };
    }
    const parsed = ChatGptProjectIdentityParserV1.parseProject(composerCheck.url);
    if (!parsed || parsed.projectKey !== binding.webuiProjectKey || parsed.conversationKey) {
      return {
        status: "identity_ambiguous",
        projectKey: observed.projectKey,
        canonicalUrl: observed.canonicalUrl,
        composerReady: false,
      };
    }
    if (!composerCheck.composerReady || !composerCheck.composerEmpty) {
      return {
        ...observed,
        composerReady: false,
      };
    }
    return {
      ...observed,
      composerReady: true,
    };
  }

  async function createProject(input: {
    suggestedTitle: string;
    memoryMode: "project_only";
    managedInstructions: string;
  }): Promise<ObservedWebUiProject> {
    await cdp.send("Page.navigate", { url: "https://chatgpt.com/" }, sessionId);
    // Wait for authenticated home surface.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const check = await evalValue<{ ready: boolean; loginWall: boolean }>(`(() => {
        const body = (document.body?.innerText || "").toLowerCase();
        const hasComposer = Boolean(document.querySelector('#prompt-textarea, [data-testid="prompt-textarea"], [contenteditable="true"][role="textbox"]'));
        const loginWall = (/log in|sign up|verify you are human/i.test(body) && !hasComposer) || /^\\/(auth\\/(login|signin)|login)/.test(location.pathname);
        return { ready: hasComposer || Boolean(document.querySelector('[data-testid="create-project-button"], [aria-label*="New project" i]')), loginWall };
      })()`);
      if (check?.loginWall) return { status: "authentication_required" };
      if (check?.ready) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    // Item #7 & #8: Scope every create-project mutation to an identified visible
    // Project dialog container, require unique candidates, and positively establish
    // Project-only memory BEFORE clicking Create. Abort with effect="not_sent" on
    // any ambiguity before the irreversible Create click.
    const triggered = await evalValue<{ ok: boolean; effect: "not_sent" | "maybe_sent"; reason?: string }>(`(async () => {
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const uniqueVisible = (root, selectors) => {
        const found = new Set();
        for (const sel of selectors) {
          for (const el of root.querySelectorAll(sel)) if (visible(el)) found.add(el);
        }
        return found.size === 1 ? [...found][0] : null;
      };

      const openBtn = uniqueVisible(document, ['[data-testid="create-project-button"]', 'button[aria-label*="New project" i]']);
      if (!openBtn) return { ok: false, effect: 'not_sent', reason: 'create_project_button_ambiguous_or_missing' };
      openBtn.click();
      await new Promise((r) => setTimeout(r, 200));

      const modal = uniqueVisible(document, ['[data-testid="create-project-modal"]', '[role="dialog"]']);
      if (!modal) return { ok: false, effect: 'not_sent', reason: 'create_project_modal_not_found' };

      const titleInput = uniqueVisible(modal, ['[data-testid="project-name-input"]', 'input[name="projectName"]', 'input[placeholder*="Project" i]']);
      if (!titleInput) return { ok: false, effect: 'not_sent', reason: 'project_name_input_ambiguous_or_missing' };
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (nativeSetter) nativeSetter.call(titleInput, ${JSON.stringify(input.suggestedTitle)});
      else titleInput.value = ${JSON.stringify(input.suggestedTitle)};
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
      titleInput.dispatchEvent(new Event('change', { bubbles: true }));

      // Item #7: Positively require Project-only memory selection inside the modal;
      // NEVER proceed to Create if the Project-only control cannot be established.
      const memoryOption = uniqueVisible(modal, ['[data-testid="project-memory-project-only"]', 'input[value="project_only"]', 'button[data-value="project_only"]']);
      if (!memoryOption) return { ok: false, effect: 'not_sent', reason: 'project_only_memory_control_not_found' };
      memoryOption.click();

      const submitBtn = uniqueVisible(modal, ['[data-testid="create-project-submit"]', 'button[data-testid*="create" i]']);
      if (!submitBtn || submitBtn.matches(':disabled') || submitBtn.getAttribute('aria-disabled') === 'true') {
        return { ok: false, effect: 'not_sent', reason: 'create_project_submit_ambiguous_or_disabled' };
      }
      submitBtn.click();
      return { ok: true, effect: 'maybe_sent' };
    })()`);

    if (!triggered?.ok) {
      return {
        status: "identity_ambiguous",
        effect: triggered?.effect ?? "not_sent",
        crossedCreateBoundary: triggered?.effect === "maybe_sent",
      };
    }

    // Wait for navigation to the newly created canonical Project URL.
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const observed = await inspectCurrentProject();
      if (observed.status === "authentication_required") {
        return { ...observed, effect: "maybe_sent", crossedCreateBoundary: true };
      }
      if (observed.status === "verified_project" && observed.projectKey && observed.canonicalUrl) {
        return { ...observed, effect: "created", crossedCreateBoundary: true };
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return { status: "identity_ambiguous", effect: "maybe_sent", crossedCreateBoundary: true };
  }

  async function readProjectInstructions(binding: WebUiProjectBinding): Promise<string | undefined> {
    const verified = await verifyProject(binding);
    if (verified.status !== "verified_project") return undefined;
    const text = await evalValue<string | null>(`(async () => {
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const uniqueVisible = (root, selectors) => {
        const found = new Set();
        for (const sel of selectors) {
          for (const el of root.querySelectorAll(sel)) if (visible(el)) found.add(el);
        }
        return found.size === 1 ? [...found][0] : null;
      };
      const openBtn = uniqueVisible(document, ['[data-testid="project-instructions-button"]', 'button[aria-label*="Add instructions" i]', 'button[aria-label*="Project instructions" i]']);
      if (openBtn) {
        openBtn.click();
        await new Promise((r) => setTimeout(r, 150));
      }
      const container = uniqueVisible(document, ['[data-testid="project-instructions-modal"]', '[data-testid="project-settings-modal"]', '[role="dialog"]']);
      if (!container) return null;
      const editor = uniqueVisible(container, ['[data-testid="project-instructions-textarea"]', 'textarea[name="instructions"]']);
      if (!editor) return null;
      return 'value' in editor ? String(editor.value ?? '') : String(editor.textContent ?? '');
    })()`);
    return typeof text === "string" ? text : undefined;
  }

  async function writeProjectInstructions(binding: WebUiProjectBinding, instructions: string): Promise<void> {
    const verified = await verifyProject(binding);
    if (verified.status !== "verified_project") {
      throw new Error(`Cannot write instructions: project verification returned ${verified.status}.`);
    }
    const result = await evalValue<{ ok: boolean; reason?: string }>(`(async () => {
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const uniqueVisible = (root, selectors) => {
        const found = new Set();
        for (const sel of selectors) {
          for (const el of root.querySelectorAll(sel)) if (visible(el)) found.add(el);
        }
        return found.size === 1 ? [...found][0] : null;
      };
      const openBtn = uniqueVisible(document, ['[data-testid="project-instructions-button"]', 'button[aria-label*="Add instructions" i]', 'button[aria-label*="Project instructions" i]']);
      if (openBtn && !document.querySelector('[data-testid="project-instructions-textarea"], textarea[name="instructions"]')) {
        openBtn.click();
        await new Promise((r) => setTimeout(r, 150));
      }
      const container = uniqueVisible(document, ['[data-testid="project-instructions-modal"]', '[data-testid="project-settings-modal"]', '[role="dialog"]']);
      if (!container) return { ok: false, reason: 'instructions_modal_not_found' };
      const editor = uniqueVisible(container, ['[data-testid="project-instructions-textarea"]', 'textarea[name="instructions"]']);
      if (!editor) return { ok: false, reason: 'instructions_editor_ambiguous_or_missing' };
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      if (nativeSetter) nativeSetter.call(editor, ${JSON.stringify(instructions)});
      else editor.value = ${JSON.stringify(instructions)};
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
      const saveBtn = uniqueVisible(container, ['[data-testid="project-instructions-save"]', 'button[data-testid*="save" i]']);
      if (!saveBtn) return { ok: false, reason: 'instructions_save_button_ambiguous_or_missing' };
      saveBtn.click();
      return { ok: true };
    })()`);
    if (!result?.ok) {
      throw new Error(`Failed to write WebUI Project instructions: ${result?.reason ?? "unknown_error"}`);
    }
  }

  return {
    inspectCurrentProject,
    openProject,
    verifyProject,
    openProjectComposer,
    openFreshConversationInProject: openProjectComposer,
    createProject,
    readProjectInstructions,
    writeProjectInstructions,
  };
}
