/**
 * Stage 2 ChatGPT authorized submission transport (Section 2 & 10).
 *
 * Enforces the unified submission contract for BOTH fresh and bound turns:
 *  1. Re-verify exact destination identity.
 *  2. Mandatory final composer content revalidation against `draft.promptText`
 *     immediately before crossing the submission boundary (closes TOCTOU gap).
 *  3. Activate hidden/background tab if needed (`Page.bringToFront`), then
 *     locate the unique, enabled, unobstructed, composer-scoped Send control.
 *  4. Commit irreversible `onBeforeSend` boundary strictly AFTER all checks.
 *  5. Dispatch full trusted mouse sequence (`mouseMoved` -> `mousePressed`
 *     with `buttons: 1` -> `mouseReleased` with `buttons: 0`) identically for
 *     fresh and bound turns.
 *  6. Independently observe exact acceptance evidence.
 */
import type { CdpClient } from "../cdp-client.js";
import { CdpCommandError } from "../cdp-client.js";
import type { BoundReviewerTarget } from "../target-binding.js";
import type { PreparedPromptDraft, PromptSubmission } from "../turn-types.js";
import { observeChatGptBoundAcceptance, observeChatGptFreshAcceptance } from "./acceptance-observer.js";
import { inspectComposerDraft, locateActionableSendControl } from "./composer-observer.js";
import { inspectChatGptFreshHome, inspectChatGptPage } from "./page-readiness.js";

export async function dispatchChatGptPreparedDraft(
  cdp: CdpClient,
  target: BoundReviewerTarget,
  input: {
    draft: PreparedPromptDraft;
    onBeforeSend?: () => Promise<void> | void;
    conversationTimeoutMs?: number;
  },
): Promise<PromptSubmission> {
  const { draft } = input;

  // 1. Re-verify destination identity.
  if (draft.isFresh) {
    const check = await inspectChatGptFreshHome(cdp, target);
    if (check.status !== "ready") {
      return { status: "rejected", reason: check.status, draftPresent: true };
    }
  } else {
    const check = await inspectChatGptPage(cdp, target, draft.conversationKey);
    if (check.status !== "ready") {
      return { status: "rejected", reason: check.status, draftPresent: true };
    }
    if (check.conversationKey !== draft.conversationKey) {
      return { status: "rejected", reason: "wrong_conversation", draftPresent: true };
    }
  }

  // 2. Mandatory final composer content revalidation immediately before Send (Section 2 TOCTOU closure).
  const finalComposer = await inspectComposerDraft(cdp, target.sessionId, draft.promptText, draft.attemptId);
  if (finalComposer.kind === "empty") {
    return {
      status: "rejected",
      reason: "composer_empty_before_send",
      observedDraft: finalComposer,
      draftPresent: false,
      foreignDraftPresent: false,
    };
  }
  if (finalComposer.kind === "foreign_draft") {
    return {
      status: "rejected",
      reason: "foreign_draft_present",
      observedDraft: finalComposer,
      draftPresent: false,
      foreignDraftPresent: true,
    };
  }
  if (finalComposer.kind === "other_kontrol_draft") {
    return {
      status: "rejected",
      reason: "other_kontrol_draft_present",
      observedDraft: finalComposer,
      draftPresent: false,
      foreignDraftPresent: false,
    };
  }
  if (finalComposer.kind === "unavailable") {
    return {
      status: "rejected",
      reason: finalComposer.reason || "composer_unavailable",
      observedDraft: finalComposer,
      draftPresent: false,
    };
  }

  // 3. Locate actionable Send control; if target is hidden/background, bring to front and re-verify before sending.
  let send = await locateActionableSendControl(cdp, target.sessionId);
  if (send.ok && send.hidden) {
    await cdp.send("Page.bringToFront", {}, target.sessionId).catch(() => undefined);
    send = await locateActionableSendControl(cdp, target.sessionId);
    if (send.ok && send.hidden) {
      return {
        status: "rejected",
        reason: "target_hidden_before_send",
        observedDraft: finalComposer,
        draftPresent: true,
      };
    }
  }
  if (!send.ok || !Number.isFinite(send.x) || !Number.isFinite(send.y)) {
    return {
      status: "rejected",
      reason: send.reason ?? "send_control_ambiguous",
      observedDraft: finalComposer,
      draftPresent: true,
    };
  }

  // 4. Commit irreversible submission boundary strictly AFTER all pre-send verifications pass.
  await input.onBeforeSend?.();

  // 5. Unified trusted mouse event sequence for BOTH fresh and bound turns.
  try {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: send.x, y: send.y }, target.sessionId);
    await cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: send.x, y: send.y, button: "left", buttons: 1, clickCount: 1 },
      target.sessionId,
    );
    await cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x: send.x, y: send.y, button: "left", buttons: 0, clickCount: 1 },
      target.sessionId,
    );
  } catch (error) {
    return {
      status: "uncertain",
      reason: draft.isFresh
        ? "send_click_uncertain"
        : (error instanceof CdpCommandError ? "send_effect_uncertain" : "send_action_failed"),
      submissionInvoked: true,
      draftPresent: true,
    };
  }

  // 6. Independently observe standardized acceptance evidence.
  return draft.isFresh
    ? observeChatGptFreshAcceptance(cdp, target, draft, input.conversationTimeoutMs ?? 15_000)
    : observeChatGptBoundAcceptance(cdp, target, draft);
}
