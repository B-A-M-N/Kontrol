/**
 * Stage 1 ChatGPT draft preparation (fresh & bound conversations) with
 * discriminated observed-vs-expected draft provenance (B-007, Section 3 & 10).
 */
import type { CdpClient } from "../cdp-client.js";
import { CdpCommandError } from "../cdp-client.js";
import { observeComposerDraft } from "../draft-observation.js";
import { normalizePromptText, promptNormalizedSha256 } from "../prompt-digest.js";
import { reviewerConversationFingerprint, type BoundReviewerTarget } from "../target-binding.js";
import type { DraftPreparationResult, TurnBaseline } from "../turn-types.js";
import {
  inspectAndFocusComposer,
  locateActionableSendControl,
  verifyComposerContainsPrompt,
} from "./composer-observer.js";
import {
  evaluateChatGpt,
  inspectChatGptFreshHome,
  inspectChatGptPage,
  waitForBoundReady,
  waitForFreshHomeReady,
} from "./page-readiness.js";

function classifyNonEmptyComposerRejection(
  rawText: string,
  prompt: string,
  attemptId: string,
  allowExistingExactDraft?: boolean,
): { reuse: true } | { reuse: false; rejection: Extract<DraftPreparationResult, { status: "rejected" }> } {
  const observed = observeComposerDraft(rawText, prompt, attemptId);
  if (observed.kind === "foreign_draft") {
    return {
      reuse: false,
      rejection: {
        status: "rejected",
        reason: "foreign_draft_present",
        draftState: observed,
        observedDraft: observed,
        draftPresent: false,
        foreignDraftPresent: true,
      },
    };
  }
  if (observed.kind === "expected_draft") {
    if (allowExistingExactDraft === true) {
      return { reuse: true };
    }
    return {
      reuse: false,
      rejection: {
        status: "rejected",
        reason: "kontrol_draft_present",
        draftState: observed,
        observedDraft: observed,
        draftPresent: true,
        foreignDraftPresent: false,
      },
    };
  }
  if (observed.kind === "other_kontrol_draft") {
    return {
      reuse: false,
      rejection: {
        status: "rejected",
        reason: "other_kontrol_draft_present",
        draftState: observed,
        observedDraft: observed,
        draftPresent: false,
        foreignDraftPresent: false,
      },
    };
  }
  return {
    reuse: false,
    rejection: {
      status: "rejected",
      reason: "composer_not_empty",
      draftState: observed,
      observedDraft: observed,
      draftPresent: false,
      foreignDraftPresent: false,
    },
  };
}

export async function prepareChatGptFreshDraft(
  cdp: CdpClient,
  target: BoundReviewerTarget,
  input: {
    prompt: string;
    attemptId: string;
    allowExistingExactDraft?: boolean;
    hydrationTimeoutMs?: number;
  },
): Promise<DraftPreparationResult> {
  if (!input.prompt.trim() || Buffer.byteLength(input.prompt, "utf8") > 48_000) {
    return { status: "rejected", reason: "prompt_size_invalid", draftPresent: false };
  }
  const ready = await waitForFreshHomeReady(cdp, target, input.hydrationTimeoutMs ?? 0);
  if (ready.status !== "ready") {
    return { status: "rejected", reason: ready.status, draftPresent: false };
  }
  const preparation = await inspectAndFocusComposer(cdp, target.sessionId);
  let reusedExistingDraft = false;
  if (!preparation.ok) {
    if (preparation.reason === "composer_not_empty" && typeof preparation.text === "string") {
      const classified = classifyNonEmptyComposerRejection(
        preparation.text,
        input.prompt,
        input.attemptId,
        input.allowExistingExactDraft,
      );
      if (!classified.reuse) return classified.rejection;
      reusedExistingDraft = true;
    } else {
      return { status: "rejected", reason: preparation.reason ?? "composer_unavailable", draftPresent: false };
    }
  }

  if (!reusedExistingDraft) {
    try {
      await cdp.send("Input.insertText", { text: input.prompt }, target.sessionId);
    } catch (error) {
      return {
        status: error instanceof CdpCommandError && error.effectUncertain ? "uncertain" : "rejected",
        reason: "text_insertion_failed",
        draftPresent: false,
      };
    }
    const verified = await verifyComposerContainsPrompt(cdp, target.sessionId, input.prompt);
    if (!verified) {
      return { status: "rejected", reason: "prompt_text_verification_failed", draftPresent: false };
    }
  }

  const preSendCheck = await inspectChatGptFreshHome(cdp, target);
  if (preSendCheck.status !== "ready") {
    return { status: "rejected", reason: preSendCheck.status, draftPresent: true };
  }

  const send = await locateActionableSendControl(cdp, target.sessionId);
  if (!send.ok || !Number.isFinite(send.x) || !Number.isFinite(send.y)) {
    return { status: "rejected", reason: send.reason ?? "send_control_ambiguous", draftPresent: true };
  }

  const promptSha256 = promptNormalizedSha256(input.prompt);
  return {
    status: "prepared",
    draft: {
      attemptId: input.attemptId,
      promptText: input.prompt,
      promptSha256,
      isFresh: true,
      conversationUrl: preSendCheck.homeUrl,
      conversationKey: "",
      ...(target.projectKey ? { projectKey: target.projectKey } : {}),
      preparedAt: new Date().toISOString(),
      reusedExistingDraft,
    },
  };
}

export async function prepareChatGptBoundDraft(
  cdp: CdpClient,
  target: BoundReviewerTarget,
  input: {
    prompt: string;
    attemptId: string;
    expectedConversationKey: string;
    baseline: TurnBaseline;
    allowExistingExactDraft?: boolean;
    hydrationTimeoutMs?: number;
  },
): Promise<DraftPreparationResult> {
  if (!input.prompt.trim() || Buffer.byteLength(input.prompt, "utf8") > 48_000) {
    return { status: "rejected", reason: "prompt_size_invalid", draftPresent: false };
  }
  const ready = await waitForBoundReady(cdp, target, input.expectedConversationKey, input.hydrationTimeoutMs ?? 0);
  if (ready.status !== "ready" && ready.status !== "generation_active") {
    return { status: "rejected", reason: ready.status, draftPresent: false };
  }
  if (input.baseline.conversationKey !== ready.conversationKey) {
    return { status: "rejected", reason: "baseline_conversation_mismatch", draftPresent: false };
  }
  const expectedNormalized = normalizePromptText(input.prompt);
  const prior = await evaluateChatGpt<{ found: boolean; exact: boolean; count?: number }>(
    cdp,
    target.sessionId,
    `(() => {
      const users=[...document.querySelectorAll('[data-message-author-role="user"]')];
      const matches=users.filter(e=>(e.innerText||'').includes(${JSON.stringify(input.attemptId)}));
      if(!matches.length)return{found:false,exact:false,count:users.length};
      const text=(matches[matches.length-1].innerText||'').replace(/\\r\\n?/g,'\\n').trim();
      return{found:true,exact:text===${JSON.stringify(expectedNormalized)},count:users.length};
    })()`,
  );
  if (prior.found) {
    if (!prior.exact) {
      return { status: "uncertain", reason: "attempt_id_already_present_with_unmatched_prompt" };
    }
    const now = new Date().toISOString();
    const fingerprint = reviewerConversationFingerprint(ready.conversationKey, target.projectKey);
    return {
      status: "already_accepted",
      submission: {
        status: "accepted",
        submittedAt: now,
        conversationKey: ready.conversationKey,
        conversationUrl: ready.conversationUrl,
        conversationFingerprint: fingerprint,
        acceptanceDiagnostic: "accepted",
        acceptanceEvidence: {
          conversationUrl: ready.conversationUrl,
          conversationKey: ready.conversationKey,
          conversationFingerprint: fingerprint,
          attemptId: input.attemptId,
          promptSha256: promptNormalizedSha256(input.prompt),
          userMessageCount: prior.count ?? input.baseline.userMessageCount + 1,
          observedAt: now,
          verifiedBy: "dom_user_message_attempt_match",
        },
      },
    };
  }
  if (ready.status !== "ready") {
    return { status: "rejected", reason: ready.status, draftPresent: false };
  }

  const preparation = await inspectAndFocusComposer(cdp, target.sessionId);
  let reusedExistingDraft = false;
  if (!preparation.ok) {
    if (preparation.reason === "composer_not_empty" && typeof preparation.text === "string") {
      const classified = classifyNonEmptyComposerRejection(
        preparation.text,
        input.prompt,
        input.attemptId,
        input.allowExistingExactDraft,
      );
      if (!classified.reuse) return classified.rejection;
      reusedExistingDraft = true;
    } else {
      return { status: "rejected", reason: preparation.reason ?? "composer_unavailable", draftPresent: false };
    }
  }

  if (!reusedExistingDraft) {
    try {
      await cdp.send("Input.insertText", { text: input.prompt }, target.sessionId);
    } catch (error) {
      return {
        status: error instanceof CdpCommandError && error.effectUncertain ? "uncertain" : "rejected",
        reason: "text_insertion_failed",
        draftPresent: false,
      };
    }
    const verified = await verifyComposerContainsPrompt(cdp, target.sessionId, input.prompt);
    if (!verified) {
      return { status: "rejected", reason: "prompt_text_verification_failed", draftPresent: false };
    }
  }

  const preSendCheck = await inspectChatGptPage(cdp, target, input.expectedConversationKey);
  if (preSendCheck.status !== "ready") {
    return { status: "rejected", reason: preSendCheck.status, draftPresent: true };
  }
  if (preSendCheck.conversationKey !== input.expectedConversationKey) {
    return { status: "rejected", reason: "wrong_conversation", draftPresent: true };
  }

  const send = await locateActionableSendControl(cdp, target.sessionId);
  if (!send.ok || !Number.isFinite(send.x) || !Number.isFinite(send.y)) {
    return { status: "rejected", reason: send.reason ?? "send_control_ambiguous", draftPresent: true };
  }

  return {
    status: "prepared",
    draft: {
      attemptId: input.attemptId,
      promptText: input.prompt,
      promptSha256: promptNormalizedSha256(input.prompt),
      isFresh: false,
      conversationUrl: preSendCheck.conversationUrl,
      conversationKey: preSendCheck.conversationKey,
      ...(target.projectKey ? { projectKey: target.projectKey } : {}),
      baseline: input.baseline,
      preparedAt: new Date().toISOString(),
      reusedExistingDraft,
    },
  };
}
