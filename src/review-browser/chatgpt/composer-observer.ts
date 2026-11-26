/**
 * ChatGPT composer & actionable Send-control observer (Section 2, 3, 10).
 *
 * Uses provider-neutral `observeComposerDraft` and establishes that the Send
 * control belongs to the unique composer's form/container, is visible inside
 * the viewport, enabled, and unobstructed before authorized submission.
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

export async function inspectAndFocusComposer(
  cdp: CdpClient,
  sessionId: string,
): Promise<{ ok: boolean; reason?: string; text?: string }> {
  return evaluateChatGpt<{ ok: boolean; reason?: string; text?: string }>(
    cdp,
    sessionId,
    `(() => {
      const selectors=${JSON.stringify(CHATGPT_COMPOSERS)}, found=new Set();
      for(const s of selectors)for(const e of document.querySelectorAll(s)){const r=e.getBoundingClientRect(),c=getComputedStyle(e);if(r.width>0&&r.height>0&&c.display!=='none'&&c.visibility!=='hidden')found.add(e)}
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
      const selectors=${JSON.stringify(CHATGPT_COMPOSERS)},found=new Set();for(const s of selectors)for(const e of document.querySelectorAll(s)){const r=e.getBoundingClientRect(),c=getComputedStyle(e);if(r.width>0&&r.height>0&&c.display!=='none'&&c.visibility!=='hidden')found.add(e)}
      if(found.size!==1)return false;const e=[...found][0];return ('value'in e?e.value:e.innerText||'')===${JSON.stringify(prompt)} || ('value'in e?e.value:e.innerText||'').replace(/\\r\\n?/g,'\\n').trim()===${JSON.stringify(expectedNormalized)};
    })()`,
  );
}

/**
 * Observe raw composer contents via `observeComposerDraft` (B-007).
 * Used for both initial inspection AND mandatory pre-send TOCTOU revalidation.
 */
export async function inspectComposerDraft(
  cdp: CdpClient,
  sessionId: string,
  expectedPrompt: string,
  attemptId?: string,
): Promise<ComposerDraftObservation> {
  try {
    const result = await evaluateChatGpt<{ ok: boolean; reason?: string; text?: string } | boolean>(
      cdp,
      sessionId,
      `(() => {
        const selectors=${JSON.stringify(CHATGPT_COMPOSERS)}, found=new Set();
        for(const s of selectors)for(const e of document.querySelectorAll(s)){const r=e.getBoundingClientRect(),c=getComputedStyle(e);if(r.width>0&&r.height>0&&c.display!=='none'&&c.visibility!=='hidden')found.add(e)}
        if(found.size!==1)return{ok:false,reason:'composer_not_unique'};
        const e=[...found][0];
        if(e.matches(':disabled')||e.getAttribute('aria-disabled')==='true')return{ok:false,reason:'composer_disabled'};
        const text=('value'in e?e.value:e.innerText||'');
        return{ok:true,text};
      })()`,
    );
    if (typeof result === "boolean") {
      return result
        ? observeComposerDraft(expectedPrompt, expectedPrompt, attemptId)
        : { kind: "unavailable", reason: "composer_unavailable" };
    }
    if (!result || !result.ok) {
      return { kind: "unavailable", reason: result?.reason ?? "composer_unavailable" };
    }
    if (typeof result.text !== "string") {
      // Minimal legacy mocks that return `{ ok: true }` without `text` are verified via `verifyComposerContainsPrompt`.
      const verified = await verifyComposerContainsPrompt(cdp, sessionId, expectedPrompt);
      return verified
        ? observeComposerDraft(expectedPrompt, expectedPrompt, attemptId)
        : { kind: "unavailable", reason: "composer_text_unavailable" };
    }
    return observeComposerDraft(result.text, expectedPrompt, attemptId);
  } catch {
    return { kind: "unavailable", reason: "browser_transport_failed" };
  }
}

/**
 * Locate the unique Send control belonging to the active composer, ensure it is
 * scrolled inside the viewport, enabled, unobstructed, and report whether the
 * tab is currently hidden (`visibilityState !== 'visible'`).
 */
export async function locateActionableSendControl(
  cdp: CdpClient,
  sessionId: string,
): Promise<ActionableSendControl> {
  return evaluateChatGpt<ActionableSendControl>(
    cdp,
    sessionId,
    `(() => {
      const vis=e=>{const r=e.getBoundingClientRect(),c=getComputedStyle(e);return r.width>0&&r.height>0&&c.display!=='none'&&c.visibility!=='hidden'&&c.pointerEvents!=='none'};
      const compSet=new Set();for(const s of ${JSON.stringify(CHATGPT_COMPOSERS)})for(const e of document.querySelectorAll(s))if(vis(e))compSet.add(e);
      const comp=compSet.size===1?[...compSet][0]:null;
      const scope=comp?(comp.closest('form')||comp.parentElement?.closest('form')||document):document;
      const collect=root=>{const found=new Set();for(const s of ${JSON.stringify(CHATGPT_SENDS)})for(const e of root.querySelectorAll(s))if(vis(e))found.add(e);return found};
      let found=collect(scope);
      if(found.size===0&&scope!==document)found=collect(document);
      if(found.size!==1)return{ok:false,reason:'send_control_ambiguous'};
      const e=[...found][0];
      if(e.matches(':disabled')||e.getAttribute('aria-disabled')==='true')return{ok:false,reason:'send_control_disabled'};
      let r=e.getBoundingClientRect();
      if(r.top<0||r.bottom>window.innerHeight||r.left<0||r.right>window.innerWidth){
        try{e.scrollIntoView({block:'center',inline:'nearest'})}catch{}
        r=e.getBoundingClientRect();
      }
      if(r.width<=0||r.height<=0||r.bottom<=0||r.top>=window.innerHeight)return{ok:false,reason:'send_control_out_of_viewport'};
      const x=r.left+r.width/2,y=r.top+r.height/2;
      const hidden=document.visibilityState!=='visible';
      if(!hidden&&typeof document.elementFromPoint==='function'){
        const hit=document.elementFromPoint(x,y);
        if(hit&&hit!==e&&!e.contains(hit))return{ok:false,reason:'send_control_obstructed'};
      }
      return{ok:true,x,y,hidden};
    })()`,
  );
}
