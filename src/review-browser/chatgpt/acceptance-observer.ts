/**
 * Post-submission ChatGPT acceptance observer with bounded, redacted
 * diagnostic distinctions (K-002, Section 8 & 10).
 *
 * Acceptance NEVER relies on composer disappearance or URL navigation alone:
 * exact normalized user-message DOM observation + canonical conversation URL
 * are strictly required.
 */
import type { CdpClient } from "../cdp-client.js";
import { normalizePromptText } from "../prompt-digest.js";
import {
  canonicalReviewerConversation,
  reviewerConversationFingerprint,
  type BoundReviewerTarget,
} from "../target-binding.js";
import type {
  AcceptanceDiagnosticKind,
  PreparedPromptDraft,
  PromptAcceptanceEvidence,
  PromptSubmission,
} from "../turn-types.js";
import { inspectComposerDraft } from "./composer-observer.js";
import { evaluateChatGpt, inspectChatGptPage } from "./page-readiness.js";

async function detectPostSendHostError(cdp: CdpClient, sessionId: string): Promise<boolean> {
  try {
    return Boolean(await evaluateChatGpt<boolean>(
      cdp,
      sessionId,
      `(() => {
        const alerts=[...document.querySelectorAll('[role="alert"], .text-token-text-error, [data-testid*="error" i]')];
        return alerts.some(e=>{const r=e.getBoundingClientRect();const t=(e.innerText||'').trim();return r.width>0&&r.height>0&&t.length>0});
      })()`,
      2_000,
    ));
  } catch {
    return false;
  }
}

async function classifyFreshUncertaintyDiagnostic(
  cdp: CdpClient,
  target: BoundReviewerTarget,
  draft: PreparedPromptDraft,
  sawCanonicalUrl: boolean,
): Promise<{
  reason: string;
  diagnostic: AcceptanceDiagnosticKind;
  draftPresent: boolean;
}> {
  if (await detectPostSendHostError(cdp, target.sessionId)) {
    return { reason: "host_submission_error", diagnostic: "host_submission_error", draftPresent: false };
  }
  const postDraft = await inspectComposerDraft(cdp, target.sessionId, draft.promptText, draft.attemptId);
  if (postDraft.kind === "expected_draft") {
    return {
      reason: sawCanonicalUrl ? "fresh_prompt_acceptance_not_observed" : "fresh_conversation_url_unconfirmed",
      diagnostic: "draft_remains_visible",
      draftPresent: true,
    };
  }
  if (sawCanonicalUrl) {
    return {
      reason: "fresh_prompt_acceptance_not_observed",
      diagnostic: "conversation_missing_expected_message",
      draftPresent: false,
    };
  }
  return {
    reason: "fresh_conversation_url_unconfirmed",
    diagnostic: "composer_empty_no_conversation",
    draftPresent: false,
  };
}

export async function observeChatGptFreshAcceptance(
  cdp: CdpClient,
  target: BoundReviewerTarget,
  draft: PreparedPromptDraft,
  conversationTimeoutMs = 15_000,
): Promise<PromptSubmission> {
  const expectedNormalized = normalizePromptText(draft.promptText);
  const deadline = Date.now() + conversationTimeoutMs;
  let sawCanonicalUrl = false;
  let sawMatchedMessageWithoutCanonicalUrl = false;

  while (Date.now() < deadline) {
    try {
      const observed = await evaluateChatGpt<{
        href: string;
        userMessageCount: number;
        matchedPrompt: boolean;
      }>(
        cdp,
        target.sessionId,
        `(() => {
          const items=[...document.querySelectorAll('[data-message-author-role="user"]')];
          const expected=${JSON.stringify(expectedNormalized)};
          const matched=items.some(e=>(e.innerText||'').replace(/\\r\\n?/g,'\\n').trim()===expected);
          return { href: location.href, userMessageCount: items.length, matchedPrompt: matched };
        })()`,
      );
      if (observed.userMessageCount > 0 && observed.matchedPrompt) {
        sawMatchedMessageWithoutCanonicalUrl = true;
      }
      try {
        const canonical = canonicalReviewerConversation(observed.href);
        if (target.projectKey && canonical.projectKey !== target.projectKey) {
          return {
            status: "uncertain",
            reason: "project_conversation_mismatch",
            submissionInvoked: true,
            acceptanceDiagnostic: "expected_message_binding_incomplete",
          };
        }
        sawCanonicalUrl = true;
        if (observed.userMessageCount > 0 && observed.matchedPrompt) {
          const now = new Date().toISOString();
          const conversationFingerprint = reviewerConversationFingerprint(canonical.key, canonical.projectKey);
          const acceptanceEvidence: PromptAcceptanceEvidence = {
            conversationUrl: canonical.url,
            conversationKey: canonical.key,
            conversationFingerprint,
            attemptId: draft.attemptId,
            promptSha256: draft.promptSha256,
            userMessageCount: observed.userMessageCount,
            observedAt: now,
            verifiedBy: "dom_user_message_exact",
          };
          return {
            status: "accepted",
            submittedAt: now,
            conversationUrl: canonical.url,
            conversationKey: canonical.key,
            conversationFingerprint,
            acceptanceEvidence,
            acceptanceDiagnostic: "accepted",
          };
        }
      } catch {
        /* still transitioning from https://chatgpt.com/ or /g/<proj>/project to /c/<id> */
      }
    } catch {
      return {
        status: "uncertain",
        reason: "browser_transport_failed",
        submissionInvoked: true,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  if (sawMatchedMessageWithoutCanonicalUrl && !sawCanonicalUrl) {
    return {
      status: "uncertain",
      reason: "fresh_conversation_url_unconfirmed",
      submissionInvoked: true,
      acceptanceDiagnostic: "expected_message_binding_incomplete",
    };
  }

  const diag = await classifyFreshUncertaintyDiagnostic(cdp, target, draft, sawCanonicalUrl);
  return {
    status: "uncertain",
    reason: diag.reason,
    submissionInvoked: true,
    draftPresent: diag.draftPresent,
    acceptanceDiagnostic: diag.diagnostic,
  };
}

export async function observeChatGptBoundAcceptance(
  cdp: CdpClient,
  target: BoundReviewerTarget,
  draft: PreparedPromptDraft,
): Promise<PromptSubmission> {
  const expectedNormalized = normalizePromptText(draft.promptText);
  const baselineCount = draft.baseline?.userMessageCount ?? 0;
  try {
    const observed = await evaluateChatGpt<{ accepted: boolean; count: number } | boolean>(
      cdp,
      target.sessionId,
      `new Promise(resolve=>{
        const expected=${JSON.stringify(expectedNormalized)};
        const check=()=>{
          const items=[...document.querySelectorAll('[data-message-author-role="user"]')];
          const last=items[items.length-1];
          const ok=items.length>${baselineCount}&&(last?.innerText||'').replace(/\\r\\n?/g,'\\n').trim()===expected;
          return { accepted: ok, count: items.length };
        };
        const initial=check();if(initial.accepted)return resolve(initial);
        const observer=new MutationObserver(()=>{const r=check();if(r.accepted){observer.disconnect();resolve(r)}});
        observer.observe(document.body,{childList:true,subtree:true,characterData:true});
        setTimeout(()=>{observer.disconnect();resolve(check())},8000);
      })`,
      10_000,
      true,
    );
    const after = await inspectChatGptPage(cdp, target, draft.conversationKey);
    if (after.status !== "ready" && after.status !== "generation_active") {
      return {
        status: "uncertain",
        reason: after.status,
        submissionInvoked: true,
        acceptanceDiagnostic: after.status === "connector_authorization_required" || after.status === "verification_required" || after.status === "login_required"
          ? "operator_action_required"
          : undefined,
      };
    }
    const accepted = typeof observed === "boolean" ? observed : Boolean(observed?.accepted);
    if (!accepted) {
      const hostError = await detectPostSendHostError(cdp, target.sessionId);
      const postDraft = hostError ? undefined : await inspectComposerDraft(cdp, target.sessionId, draft.promptText, draft.attemptId);
      return {
        status: "uncertain",
        reason: hostError ? "host_submission_error" : "prompt_acceptance_not_observed",
        submissionInvoked: true,
        draftPresent: postDraft?.kind === "expected_draft",
        acceptanceDiagnostic: hostError
          ? "host_submission_error"
          : postDraft?.kind === "expected_draft"
            ? "draft_remains_visible"
            : "conversation_missing_expected_message",
      };
    }
    const now = new Date().toISOString();
    const fingerprint = reviewerConversationFingerprint(after.conversationKey, target.projectKey);
    const userMessageCount = typeof observed === "object" && observed && typeof observed.count === "number"
      ? observed.count
      : baselineCount + 1;
    const acceptanceEvidence: PromptAcceptanceEvidence = {
      conversationUrl: after.conversationUrl,
      conversationKey: after.conversationKey,
      conversationFingerprint: fingerprint,
      attemptId: draft.attemptId,
      promptSha256: draft.promptSha256,
      userMessageCount,
      observedAt: now,
      verifiedBy: "dom_user_message_exact",
    };
    return {
      status: "accepted",
      submittedAt: now,
      conversationKey: after.conversationKey,
      conversationUrl: after.conversationUrl,
      conversationFingerprint: fingerprint,
      acceptanceEvidence,
      acceptanceDiagnostic: "accepted",
    };
  } catch {
    return { status: "uncertain", reason: "post_send_observation_unavailable", submissionInvoked: true };
  }
}
