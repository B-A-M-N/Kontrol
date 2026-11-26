/**
 * ChatGPT response generation & bounded partial-text observation
 * (Section 10 decomposition from `chatgpt-page-driver.ts`).
 */
import { createHash } from "node:crypto";
import type { CdpClient } from "../cdp-client.js";
import type { BoundReviewerTarget } from "../target-binding.js";
import type { GenerationState, TurnBaseline } from "../turn-types.js";
import { CHATGPT_STOPS, evaluateChatGpt, inspectChatGptPage } from "./page-readiness.js";

export interface PartialResponseObservation {
  state: GenerationState;
  assistantMessageCount: number;
  attemptPresent: boolean;
  textSha256?: string;
  textPrefix?: string;
  capturedAt: string;
}

export const PARTIAL_TEXT_PREFIX_LIMIT = 4000;

const BLOCKED_READINESS = new Set([
  "login_required",
  "verification_required",
  "identity_provider_rejected",
  "identity_provider_unsupported_browser",
  "session_expired",
  "authentication_handoff_failed",
  "wrong_conversation",
]);

export async function observeChatGptGeneration(
  cdp: CdpClient,
  target: BoundReviewerTarget,
  baseline: TurnBaseline,
  attemptId?: string,
): Promise<GenerationState> {
  const ready = await inspectChatGptPage(cdp, target, baseline.conversationKey);
  if (BLOCKED_READINESS.has(ready.status)) return "blocked";
  if (ready.status === "browser_transport_failed" || ready.status === "browser_disconnected") return "unknown";
  if (ready.status === "generation_active") return "generating";
  if (ready.status !== "ready") return "not_started";
  const state = await evaluateChatGpt<{ assistants: number; generating: boolean; attemptPresent: boolean }>(
    cdp,
    target.sessionId,
    `(() => {
      // partial-assistant-text capture: page-visible evidence for one attempt
      const users=[...document.querySelectorAll('[data-message-author-role="user"]')],last=users[users.length-1];
      return {assistants:document.querySelectorAll('[data-message-author-role="assistant"]').length,
        generating:${JSON.stringify(CHATGPT_STOPS)}.some(s=>[...document.querySelectorAll(s)].some(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'})),
        attemptPresent:${attemptId ? `(last?.innerText||'').includes(${JSON.stringify(attemptId)})` : "true"}};
    })()`,
  );
  if (!state.attemptPresent) return "unknown";
  if (state.generating) return "generating";
  return state.assistants > baseline.assistantMessageCount ? "finished" : "not_started";
}

export async function observeChatGptPartialResponse(
  cdp: CdpClient,
  target: BoundReviewerTarget,
  baseline: TurnBaseline,
  attemptId: string,
): Promise<PartialResponseObservation> {
  const capturedAt = new Date().toISOString();
  const state = await observeChatGptGeneration(cdp, target, baseline, attemptId);
  if (state !== "generating" && state !== "finished") {
    return { state, assistantMessageCount: baseline.assistantMessageCount, attemptPresent: state !== "unknown", capturedAt };
  }
  const observed = await evaluateChatGpt<{ attemptPresent: boolean; assistantCount: number; lastText: string }>(
    cdp,
    target.sessionId,
    `(() => {
      // partial-assistant-text capture: page-visible evidence for one attempt
      const users=[...document.querySelectorAll('[data-message-author-role="user"]')],last=users[users.length-1];
      const assistants=[...document.querySelectorAll('[data-message-author-role="assistant"]')];
      const captured=assistants.length?(assistants[assistants.length-1].innerText||'').slice(0,${PARTIAL_TEXT_PREFIX_LIMIT * 2}):'';
      return {attemptPresent:${JSON.stringify(attemptId)}?(last?.innerText||'').includes(${JSON.stringify(attemptId)}):true,
        assistantCount:assistants.length,lastText:captured};
    })()`,
  );
  if (!observed.attemptPresent) {
    return { state: "unknown", assistantMessageCount: observed.assistantCount, attemptPresent: false, capturedAt };
  }
  const textPrefix = observed.lastText.slice(0, PARTIAL_TEXT_PREFIX_LIMIT);
  return {
    state,
    assistantMessageCount: observed.assistantCount,
    attemptPresent: true,
    textSha256: createHash("sha256").update(textPrefix).digest("hex"),
    textPrefix,
    capturedAt,
  };
}

export async function waitForChatGptGeneration(
  cdp: CdpClient,
  target: BoundReviewerTarget,
  baseline: TurnBaseline,
  attemptId: string,
  phase: "start" | "finish",
  timeoutMs = 30 * 60_000,
): Promise<GenerationState> {
  const ready = await inspectChatGptPage(cdp, target, baseline.conversationKey);
  if (BLOCKED_READINESS.has(ready.status)) return "blocked";
  if (ready.status === "browser_transport_failed" || ready.status === "browser_disconnected") return "unknown";
  const expression = `new Promise(resolve => {
    const baseline=${JSON.stringify(baseline)}, attempt=${JSON.stringify(attemptId)}, phase=${JSON.stringify(phase)};
    const visible=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'};
    const inspect=()=>{const users=[...document.querySelectorAll('[data-message-author-role="user"]')],last=users[users.length-1];
      if(!(last?.innerText||'').includes(attempt))return 'unknown';
      const generating=${JSON.stringify(CHATGPT_STOPS)}.some(s=>[...document.querySelectorAll(s)].some(visible));
      const finished=document.querySelectorAll('[data-message-author-role="assistant"]').length>baseline.assistantMessageCount;
      if(phase==='start')return generating?'generating':finished?'finished':null;
      return finished&&!generating?'finished':null;
    };
    const initial=inspect();if(initial)return resolve(initial);
    let done=false;const finish=value=>{if(done)return;done=true;observer.disconnect();clearTimeout(timer);resolve(value)};
    const observer=new MutationObserver(()=>{const state=inspect();if(state)finish(state)});
    observer.observe(document.body,{childList:true,subtree:true,attributes:true,characterData:true});
    const timer=setTimeout(()=>finish('unknown'),${Math.max(1000, Math.min(timeoutMs, 30 * 60_000))});
  })`;
  try {
    return await evaluateChatGpt<GenerationState>(
      cdp,
      target.sessionId,
      expression,
      Math.min(timeoutMs, 30 * 60_000) + 2_000,
      true,
    );
  } catch {
    return "unknown";
  }
}
