/**
 * ChatGPT page readiness, authentication/verification detection, and baseline
 * capture (Section 10 decomposition from `chatgpt-page-driver.ts`).
 */
import type { CdpClient } from "../cdp-client.js";
import { BrowserReadinessError, type BrowserReadiness } from "../prompt-digest.js";
import { canonicalReviewerConversation, type BoundReviewerTarget } from "../target-binding.js";
import type { TurnBaseline } from "../turn-types.js";

export type FreshHomeReadiness =
  | { status: "ready"; homeUrl: string }
  | {
    status:
      | "login_required"
      | "verification_required"
      | "identity_provider_rejected"
      | "identity_provider_unsupported_browser"
      | "session_expired"
      | "authentication_handoff_failed"
      | "connector_authorization_required"
      | "composer_unavailable"
      | "wrong_conversation"
      | "navigation_unconfirmed"
      | "browser_transport_failed"
      | "browser_disconnected";
    detail?: string;
  };

export type AuthenticationFailure =
  | "login_required"
  | "identity_provider_unsupported_browser"
  | "verification_required"
  | "session_expired"
  | "authentication_handoff_failed";

export const CHATGPT_ORIGIN = "https://chatgpt.com";
export const CHATGPT_COMPOSERS = [
  "#prompt-textarea",
  "[data-testid='prompt-textarea']",
  "[contenteditable='true'][role='textbox']",
];
export const CHATGPT_SENDS = [
  "button[data-testid='send-button']",
  "button[aria-label='Send prompt']",
  "button[aria-label^='Send' i]",
];
export const CHATGPT_STOPS = [
  "button[data-testid='stop-button']",
  "button[aria-label*='Stop generating' i]",
];

export const INSPECT_PAGE_EXPR = `(() => {
  const url = location.href, parsed = new URL(url), path = parsed.pathname;
  if (parsed.hostname.toLowerCase() === 'accounts.google.com') return {status:'identity_provider_rejected'};
  if (!/(^|\\.)chatgpt\\.com$/i.test(parsed.hostname)) return {status:'wrong_conversation'};
  const body = (document.body?.innerText || '').toLowerCase();
  const visible = e => { const r=e.getBoundingClientRect(), s=getComputedStyle(e); return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden'; };
  const select = selectors => { const set=new Set(); for (const s of selectors) for (const e of document.querySelectorAll(s)) if (visible(e)) set.add(e); return [...set]; };
  if (/^\\/auth\\/(login|signin)|^\\/login/.test(path)) return {status:'login_required'};
  if (['insecure browser','unsupported browser','browser may not be secure'].some(x=>body.includes(x))) return {status:'identity_provider_unsupported_browser'};
  if (['session expired','your session has expired'].some(x=>body.includes(x))) return {status:'session_expired'};
  if (['verify you are human','security check','complete the captcha','unusual activity'].some(x=>body.includes(x)) || document.querySelector('iframe[src*="captcha"],iframe[title*="challenge" i]')) return {status:'verification_required'};
  if (['authorize connector','connect to','grant access to'].some(x=>body.includes(x)) && body.includes('kontrol')) return {status:'connector_authorization_required'};
  if (!url.startsWith('${CHATGPT_ORIGIN}/')) return {status:'wrong_conversation'};
  const projMatch=path.match(/^\\/g\\/(g-p-[A-Za-z0-9_-]{4,160})\\/c\\/([A-Za-z0-9_-]{8,160})\\/?$/);
  const convMatch=projMatch ? null : path.match(/^\\/c\\/([A-Za-z0-9_-]{8,160})\\/?$/);
  if (!projMatch && !convMatch) return {status:'login_required'};
  const conversation = projMatch
    ? {url:'https://chatgpt.com/g/'+projMatch[1]+'/c/'+projMatch[2], key:projMatch[2], projectKey:projMatch[1]}
    : {url:'https://chatgpt.com/c/'+convMatch[1], key:convMatch[1]};
  if (select(${JSON.stringify(CHATGPT_STOPS)}).length) return {status:'generation_active',...conversation};
  const composers=select(${JSON.stringify(CHATGPT_COMPOSERS)});
  if (composers.length!==1 || composers[0].matches(':disabled') || composers[0].getAttribute('aria-disabled')==='true') return {status:'composer_unavailable'};
  return {status:'ready',...conversation};
})()`;

export const INSPECT_FRESH_HOME_EXPR = `(() => {
  const url = location.href, parsed = new URL(url), path = parsed.pathname;
  if (parsed.hostname.toLowerCase() === 'accounts.google.com') return {status:'identity_provider_rejected'};
  if (!/(^|\\.)chatgpt\\.com$/i.test(parsed.hostname)) return {status:'wrong_conversation'};
  const body = (document.body?.innerText || '').toLowerCase();
  const visible = e => { const r=e.getBoundingClientRect(), s=getComputedStyle(e); return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden'; };
  const select = selectors => { const set=new Set(); for (const s of selectors) for (const e of document.querySelectorAll(s)) if (visible(e)) set.add(e); return [...set]; };
  if (/^\\/auth\\/(login|signin)|^\\/login/.test(path)) return {status:'login_required'};
  if (['insecure browser','unsupported browser','browser may not be secure'].some(x=>body.includes(x))) return {status:'identity_provider_unsupported_browser'};
  if (['session expired','your session has expired'].some(x=>body.includes(x))) return {status:'session_expired'};
  if (['verify you are human','security check','complete the captcha','unusual activity'].some(x=>body.includes(x)) || document.querySelector('iframe[src*="captcha"],iframe[title*="challenge" i]')) return {status:'verification_required'};
  if (['authorize connector','connect to','grant access to'].some(x=>body.includes(x)) && body.includes('kontrol')) return {status:'connector_authorization_required'};
  if (!url.startsWith('${CHATGPT_ORIGIN}/')) return {status:'wrong_conversation'};
  const composers=select(${JSON.stringify(CHATGPT_COMPOSERS)});
  if (composers.length!==1 || composers[0].matches(':disabled') || composers[0].getAttribute('aria-disabled')==='true') return {status:'composer_unavailable'};
  return {status:'ready', homeUrl: url};
})()`;

export async function evaluateChatGpt<T>(
  cdp: CdpClient,
  sessionId: string,
  expression: string,
  timeoutMs = 10_000,
  awaitPromise = false,
): Promise<T> {
  const result = await cdp.send<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise, userGesture: false },
    sessionId,
    timeoutMs,
  );
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text ?? "ChatGPT page evaluation failed.");
  }
  return result.result?.value as T;
}

export async function inspectChatGptFreshHome(
  cdp: CdpClient,
  target: BoundReviewerTarget,
): Promise<FreshHomeReadiness> {
  try {
    const value = await evaluateChatGpt<{ status: string; homeUrl?: string }>(
      cdp,
      target.sessionId,
      INSPECT_FRESH_HOME_EXPR,
    );
    if (value.status !== "ready") {
      return { status: value.status as Exclude<FreshHomeReadiness, { status: "ready" }>["status"] };
    }
    const observedUrl = value.homeUrl ?? `${CHATGPT_ORIGIN}/`;
    if (target.projectKey) {
      const { ChatGptProjectIdentityParserV1 } = await import("../chatgpt-identity.js");
      const parsed = ChatGptProjectIdentityParserV1.parseProject(observedUrl);
      if (!parsed || parsed.projectKey !== target.projectKey || parsed.conversationKey) {
        return { status: "wrong_conversation" };
      }
    } else {
      try {
        const u = new URL(observedUrl);
        if (u.pathname !== "/" && u.pathname !== "") {
          return { status: "wrong_conversation" };
        }
      } catch {
        return { status: "wrong_conversation" };
      }
    }
    return { status: "ready", homeUrl: observedUrl };
  } catch {
    return { status: "browser_transport_failed" };
  }
}

export async function inspectChatGptPage(
  cdp: CdpClient,
  target: BoundReviewerTarget,
  expectedKey = target.conversationKey,
): Promise<BrowserReadiness> {
  try {
    const value = await evaluateChatGpt<{ status: string; url?: string; key?: string }>(
      cdp,
      target.sessionId,
      INSPECT_PAGE_EXPR,
    );
    if (value.status === "generation_active") {
      const canonical = canonicalReviewerConversation(value.url ?? "");
      if (canonical.key !== value.key || canonical.key !== expectedKey || canonical.key !== target.conversationKey) {
        return { status: "wrong_conversation" };
      }
      if (target.projectKey && canonical.projectKey !== target.projectKey) {
        return { status: "wrong_conversation" };
      }
      return { status: "generation_active", conversationUrl: canonical.url, conversationKey: canonical.key };
    }
    if (value.status !== "ready") {
      return { status: value.status as Exclude<BrowserReadiness, { status: "ready" } | { status: "generation_active" }>["status"] };
    }
    const canonical = canonicalReviewerConversation(value.url ?? "");
    if (canonical.key !== expectedKey || canonical.key !== target.conversationKey) {
      return { status: "wrong_conversation" };
    }
    if (target.projectKey && canonical.projectKey !== target.projectKey) {
      return { status: "wrong_conversation" };
    }
    return { status: "ready", conversationUrl: canonical.url, conversationKey: canonical.key };
  } catch {
    return { status: "browser_transport_failed" };
  }
}

export async function waitForFreshHomeReady(
  cdp: CdpClient,
  target: BoundReviewerTarget,
  hydrationTimeoutMs = 0,
): Promise<FreshHomeReadiness> {
  let ready = await inspectChatGptFreshHome(cdp, target);
  const isTransientHydration = (status: FreshHomeReadiness["status"]) =>
    status === "composer_unavailable" || status === "browser_transport_failed";
  if (ready.status === "ready" || !isTransientHydration(ready.status) || hydrationTimeoutMs <= 0) {
    return ready;
  }
  const deadline = Date.now() + hydrationTimeoutMs;
  while (Date.now() < deadline && isTransientHydration(ready.status)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    ready = await inspectChatGptFreshHome(cdp, target);
  }
  return ready;
}

export async function waitForBoundReady(
  cdp: CdpClient,
  target: BoundReviewerTarget,
  expectedKey: string,
  hydrationTimeoutMs = 0,
): Promise<BrowserReadiness> {
  let ready = await inspectChatGptPage(cdp, target, expectedKey);
  const isTransientHydration = (status: BrowserReadiness["status"]) =>
    status === "composer_unavailable" || status === "browser_transport_failed";
  if (ready.status === "ready" || !isTransientHydration(ready.status) || hydrationTimeoutMs <= 0) {
    return ready;
  }
  const deadline = Date.now() + hydrationTimeoutMs;
  while (Date.now() < deadline && isTransientHydration(ready.status)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    ready = await inspectChatGptPage(cdp, target, expectedKey);
  }
  return ready;
}

export async function captureChatGptBaseline(
  cdp: CdpClient,
  target: BoundReviewerTarget,
): Promise<TurnBaseline> {
  const ready = await inspectChatGptPage(cdp, target);
  if (ready.status !== "ready") throw new BrowserReadinessError(ready.status);
  const counts = await evaluateChatGpt<{ userMessageCount: number; assistantMessageCount: number }>(
    cdp,
    target.sessionId,
    `(() => ({userMessageCount:document.querySelectorAll('[data-message-author-role="user"]').length,assistantMessageCount:document.querySelectorAll('[data-message-author-role="assistant"]').length}))()`,
  );
  return { conversationKey: ready.conversationKey, ...counts, capturedAt: new Date().toISOString() };
}
