/**
 * ChatGPT composer & actionable Send-control observer (K-148-004, K-148-005).
 *
 * Security & DOM-correctness invariants:
 * - Requires EXACTLY ONE visible, connected, editable composer.
 * - Requires positive structural association between that composer and its Send
 *   control (same `<form>` or closest composer container) — NEVER falls back to
 *   document-wide Send-control lookup.
 * - Validates Send-control coordinates against BOTH horizontal and vertical
 *   viewport bounds.
 * - Requires a truthy `document.elementFromPoint(x, y)` hit belonging to the
 *   Send control — rejects null/unavailable hit tests, detached, disabled,
 *   obstructed, or ambiguous controls.
 * - Rejects malformed / bare-boolean evaluation results fail-closed.
 */
import type { CdpClient } from "../cdp-client.js";
import { observeComposerDraft } from "../draft-observation.js";
import { normalizePromptText } from "../prompt-digest.js";
import type { ComposerDraftObservation } from "../turn-types.js";
import { CHATGPT_COMPOSERS, CHATGPT_SENDS, evaluateChatGpt } from "./page-readiness.js";

export interface ActionableSendControl {
  ok: boolean;
  x?: number;
  y?: number;
  hidden?: boolean;
  reason?: string;
}

export interface FinalPreSendSnapshot {
  ok: boolean;
  reason?: string;
  observedDraft: ComposerDraftObservation;
  x?: number;
  y?: number;
  hidden?: boolean;
}

/**
 * Pure browser-side evaluation expression shared by `locateActionableSendControl`
 * and `observeFinalPreSendSnapshot` (also executable directly in DOM unit tests).
 */
export function buildComposerSendInspectionExpression(options: {
  includeText: boolean;
  allowScrollIntoView: boolean;
}): string {
  return `(() => {
    const vis = (e) => {
      if (!e || !e.isConnected) return false;
      const r = e.getBoundingClientRect();
      const c = getComputedStyle(e);
      return r.width > 0 && r.height > 0 && c.display !== 'none' && c.visibility !== 'hidden' && c.pointerEvents !== 'none';
    };
    const isEditable = (e) => {
      if (e.matches(':disabled') || e.getAttribute('aria-disabled') === 'true') return false;
      if (e.tagName === 'TEXTAREA' || e.tagName === 'INPUT') return !e.readOnly;
      return e.isContentEditable === true || e.getAttribute('contenteditable') === 'true';
    };
    const compSet = new Set();
    for (const s of ${JSON.stringify(CHATGPT_COMPOSERS)}) {
      for (const e of document.querySelectorAll(s)) {
        if (vis(e)) compSet.add(e);
      }
    }
    if (compSet.size !== 1) return { ok: false, reason: 'composer_not_unique' };
    const comp = [...compSet][0];
    if (!isEditable(comp)) return { ok: false, reason: 'composer_disabled' };
    const text = ('value' in comp && typeof comp.value === 'string') ? comp.value : (comp.innerText || '');

    // K-148-005: Positive structural association ONLY — NEVER fall back to document scope.
    const scope = comp.closest('form')
      || comp.parentElement?.closest('form')
      || comp.closest('[data-testid*="composer"], [data-composer-root], [class*="composer"]')
      || null;
    if (!scope || scope === document || scope === document.body || scope === document.documentElement) {
      return { ok: false, reason: 'send_control_unscoped'${options.includeText ? ", text" : ""} };
    }
    const found = new Set();
    for (const s of ${JSON.stringify(CHATGPT_SENDS)}) {
      for (const e of scope.querySelectorAll(s)) {
        if (vis(e) && scope.contains(e)) found.add(e);
      }
    }
    if (found.size !== 1) {
      return { ok: false, reason: found.size === 0 ? 'send_control_missing' : 'send_control_ambiguous'${options.includeText ? ", text" : ""} };
    }
    const btn = [...found][0];
    if (!btn.isConnected || btn.matches(':disabled') || btn.getAttribute('aria-disabled') === 'true') {
      return { ok: false, reason: 'send_control_disabled'${options.includeText ? ", text" : ""} };
    }
    let r = btn.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
    const inViewport = (rect) =>
      rect.width > 0 && rect.height > 0
      && rect.left >= 0 && rect.right <= vw
      && rect.top >= 0 && rect.bottom <= vh;
    if (${options.allowScrollIntoView ? "true" : "false"} && !inViewport(r)) {
      try { btn.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
      r = btn.getBoundingClientRect();
    }
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    if (!inViewport(r) || x < 0 || x >= vw || y < 0 || y >= vh) {
      return { ok: false, reason: 'send_control_out_of_viewport'${options.includeText ? ", text" : ""} };
    }
    const hidden = document.visibilityState !== 'visible';
    if (hidden) {
      return { ok: true, x, y, hidden: true${options.includeText ? ", text" : ""} };
    }
    if (typeof document.elementFromPoint !== 'function') {
      return { ok: false, reason: 'send_control_hit_test_unavailable'${options.includeText ? ", text" : ""} };
    }
    const hit = document.elementFromPoint(x, y);
    if (!hit) {
      return { ok: false, reason: 'send_control_hit_test_null'${options.includeText ? ", text" : ""} };
    }
    if (hit !== btn && !btn.contains(hit)) {
      return { ok: false, reason: 'send_control_obstructed'${options.includeText ? ", text" : ""} };
    }
    return { ok: true, x, y, hidden: false${options.includeText ? ", text" : ""} };
  })()`;
}

export async function inspectAndFocusComposer(
  cdp: CdpClient,
  sessionId: string,
): Promise<{ ok: boolean; reason?: string; text?: string }> {
  return evaluateChatGpt<{ ok: boolean; reason?: string; text?: string }>(
    cdp,
    sessionId,
    `(() => {
      const selectors=${JSON.stringify(CHATGPT_COMPOSERS)}, found=new Set();
      for(const s of selectors)for(const e of document.querySelectorAll(s)){const r=e.getBoundingClientRect(),c=getComputedStyle(e);if(e.isConnected&&r.width>0&&r.height>0&&c.display!=='none'&&c.visibility!=='hidden')found.add(e)}
      if(found.size!==1)return{ok:false,reason:'composer_not_unique'};
      const e=[...found][0], text=('value'in e?e.value:e.innerText||'');
      if(e.matches(':disabled')||e.getAttribute('aria-disabled')==='true')return{ok:false,reason:'composer_disabled'};
      if(text.trim())return{ok:false,reason:'composer_not_empty',text};
      e.focus();return{ok:true,text:''};
    })()`,
  );
}

export async function verifyComposerContainsPrompt(
  cdp: CdpClient,
  sessionId: string,
  prompt: string,
): Promise<boolean> {
  const expectedNormalized = normalizePromptText(prompt);
  return evaluateChatGpt<boolean>(
    cdp,
    sessionId,
    `(() => {
      const selectors=${JSON.stringify(CHATGPT_COMPOSERS)},found=new Set();for(const s of selectors)for(const e of document.querySelectorAll(s)){const r=e.getBoundingClientRect(),c=getComputedStyle(e);if(e.isConnected&&r.width>0&&r.height>0&&c.display!=='none'&&c.visibility!=='hidden')found.add(e)}
      if(found.size!==1)return false;const e=[...found][0];return ('value'in e?e.value:e.innerText||'')===${JSON.stringify(prompt)} || ('value'in e?e.value:e.innerText||'').replace(/\\r\\n?/g,'\\n').trim()===${JSON.stringify(expectedNormalized)};
    })()`,
  );
}

/**
 * Observe raw composer contents via `observeComposerDraft` (B-007, K-148-005).
 * Rejects malformed / bare-boolean evaluation responses fail-closed.
 */
export async function inspectComposerDraft(
  cdp: CdpClient,
  sessionId: string,
  expectedPrompt: string,
  attemptId?: string,
): Promise<ComposerDraftObservation> {
  try {
    const result = await evaluateChatGpt<unknown>(
      cdp,
      sessionId,
      `(() => {
        const selectors=${JSON.stringify(CHATGPT_COMPOSERS)}, found=new Set();
        for(const s of selectors)for(const e of document.querySelectorAll(s)){const r=e.getBoundingClientRect(),c=getComputedStyle(e);if(e.isConnected&&r.width>0&&r.height>0&&c.display!=='none'&&c.visibility!=='hidden')found.add(e)}
        if(found.size!==1)return{ok:false,reason:'composer_not_unique'};
        const e=[...found][0];
        if(e.matches(':disabled')||e.getAttribute('aria-disabled')==='true')return{ok:false,reason:'composer_disabled'};
        const text=('value'in e?e.value:e.innerText||'');
        return{ok:true,text};
      })()`,
    );
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      return { kind: "unavailable", reason: "composer_observation_malformed" };
    }
    const obj = result as { ok?: unknown; reason?: unknown; text?: unknown };
    if (obj.ok !== true) {
      return {
        kind: "unavailable",
        reason: typeof obj.reason === "string" && obj.reason ? obj.reason : "composer_unavailable",
      };
    }
    if (typeof obj.text !== "string") {
      return { kind: "unavailable", reason: "composer_observation_malformed" };
    }
    return observeComposerDraft(obj.text, expectedPrompt, attemptId);
  } catch {
    return { kind: "unavailable", reason: "browser_transport_failed" };
  }
}

/**
 * Locate the unique Send control structurally associated with the active
 * composer, optionally scrolling it into viewport readiness (K-148-005).
 */
export async function locateActionableSendControl(
  cdp: CdpClient,
  sessionId: string,
  options?: { allowScrollIntoView?: boolean },
): Promise<ActionableSendControl> {
  const raw = await evaluateChatGpt<unknown>(
    cdp,
    sessionId,
    buildComposerSendInspectionExpression({
      includeText: false,
      allowScrollIntoView: options?.allowScrollIntoView ?? true,
    }),
  );
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "send_control_observation_malformed" };
  }
  const obj = raw as ActionableSendControl;
  if (obj.ok !== true) {
    return { ok: false, reason: typeof obj.reason === "string" ? obj.reason : "send_control_ambiguous" };
  }
  return obj;
}

/**
 * Single final pre-send atomic observation (K-148-004, K-148-005):
 * Collects unique editable composer text, structurally associated Send control
 * geometry, viewport bounds (horizontal & vertical), visibility state, and
 * non-null `elementFromPoint` hit-test evidence in ONE page evaluation right
 * before committing `onBeforeSend` and dispatching CDP mouse events.
 */
export async function observeFinalPreSendSnapshot(
  cdp: CdpClient,
  sessionId: string,
  expectedPrompt: string,
  attemptId?: string,
): Promise<FinalPreSendSnapshot> {
  try {
    const raw = await evaluateChatGpt<unknown>(
      cdp,
      sessionId,
      buildComposerSendInspectionExpression({
        includeText: true,
        allowScrollIntoView: false,
      }),
    );
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {
        ok: false,
        reason: "composer_observation_malformed",
        observedDraft: { kind: "unavailable", reason: "composer_observation_malformed" },
      };
    }
    const obj = raw as {
      ok?: unknown;
      reason?: unknown;
      text?: unknown;
      x?: unknown;
      y?: unknown;
      hidden?: unknown;
    };
    const observedDraft: ComposerDraftObservation = typeof obj.text === "string"
      ? observeComposerDraft(obj.text, expectedPrompt, attemptId)
      : {
          kind: "unavailable",
          reason: typeof obj.reason === "string" && obj.reason ? obj.reason : "composer_observation_malformed",
        };
    if (obj.ok !== true) {
      return {
        ok: false,
        reason: typeof obj.reason === "string" && obj.reason ? obj.reason : "send_control_ambiguous",
        observedDraft,
      };
    }
    if (typeof obj.text !== "string") {
      return {
        ok: false,
        reason: "composer_observation_malformed",
        observedDraft: { kind: "unavailable", reason: "composer_observation_malformed" },
      };
    }
    if (typeof obj.x !== "number" || !Number.isFinite(obj.x) || typeof obj.y !== "number" || !Number.isFinite(obj.y)) {
      return {
        ok: false,
        reason: "send_control_observation_malformed",
        observedDraft,
      };
    }
    return {
      ok: true,
      observedDraft,
      x: obj.x,
      y: obj.y,
      hidden: obj.hidden === true,
    };
  } catch {
    return {
      ok: false,
      reason: "browser_transport_failed",
      observedDraft: { kind: "unavailable", reason: "browser_transport_failed" },
    };
  }
}
