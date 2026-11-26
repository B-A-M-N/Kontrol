/**
 * Stage 2 ChatGPT authorized submission transport (K-148-004, K-148-005).
 *
 * Strictly ordered preflight sequence (minimizing the TOCTOU window between
 * final observation and CDP mouse dispatch, while explicitly modeling the
 * residual externally-controlled-DOM race after `onBeforeSend`):
 *  1. Bring target forward (`Page.bringToFront`) if hidden/background.
 *  2. Verify exact destination conversation / fresh home identity.
 *  3. Establish Send-control viewport readiness (scrollIntoView if needed).
 *  4. Collect composer digest, unique composer identity, structurally associated
 *     Send-control geometry, and `elementFromPoint` hit-test evidence in ONE
 *     final page observation (`observeFinalPreSendSnapshot`).
 *  5. Validate that observation strictly and persist the irreversible
 *     `onBeforeSend` dispatch boundary.
 *  6. Dispatch unified trusted mouse sequence (`mouseMoved` -> `mousePressed`
 *     with `buttons: 1` -> `mouseReleased` with `buttons: 0`) with ZERO
 *     unrelated intermediate browser operations. Any post-boundary failure
 *     preserves uncertainty and NEVER authorizes automatic retry.
 */
import type { CdpClient } from "../cdp-client.js";
import { CdpCommandError } from "../cdp-client.js";
import type { BoundReviewerTarget } from "../target-binding.js";
import type { PreparedPromptDraft, PromptSubmission } from "../turn-types.js";
import { observeChatGptBoundAcceptance, observeChatGptFreshAcceptance } from "./acceptance-observer.js";
import { locateActionableSendControl, observeFinalPreSendSnapshot } from "./composer-observer.js";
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

  // 1. Check Send-control viewport & visibility readiness; bring hidden tab forward BEFORE final verification.
  const initialSend = await locateActionableSendControl(cdp, target.sessionId, { allowScrollIntoView: true });
  if (initialSend.ok && initialSend.hidden) {
    await cdp.send("Page.bringToFront", {}, target.sessionId).catch(() => undefined);
    // Re-scroll if bringing tab forward affected layout.
    await locateActionableSendControl(cdp, target.sessionId, { allowScrollIntoView: true }).catch(() => undefined);
  }

  // 2. Re-verify exact destination identity AFTER tab activation and scroll.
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

  // 3. ONE final atomic page observation collecting composer digest, unique
  //    composer identity, associated Send-control geometry, and hit-test evidence
  //    immediately before persisting `onBeforeSend` (K-148-004).
  const snapshot = await observeFinalPreSendSnapshot(cdp, target.sessionId, draft.promptText, draft.attemptId);
  const finalComposer = snapshot.observedDraft;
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
  if (snapshot.hidden) {
    return {
      status: "rejected",
      reason: "target_hidden_before_send",
      observedDraft: finalComposer,
      draftPresent: true,
    };
  }
  if (!snapshot.ok || !Number.isFinite(snapshot.x) || !Number.isFinite(snapshot.y)) {
    return {
      status: "rejected",
      reason: snapshot.reason ?? "send_control_ambiguous",
      observedDraft: finalComposer,
      draftPresent: true,
    };
  }

  // 4. Commit irreversible submission boundary strictly AFTER final observation passes.
  //    Note: because the browser DOM is externally controlled, a residual race
  //    remains between this boundary and CDP mouse dispatch; any failure or
  //    unexpected state after this line MUST preserve `status: "uncertain"`
  //    and never authorize an automatic retry.
  await input.onBeforeSend?.();

  // 5. Unified trusted mouse event sequence with ZERO unrelated intermediate browser ops.
  const clickX = snapshot.x!;
  const clickY = snapshot.y!;
  try {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: clickX, y: clickY }, target.sessionId);
    await cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: clickX, y: clickY, button: "left", buttons: 1, clickCount: 1 },
      target.sessionId,
    );
    await cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x: clickX, y: clickY, button: "left", buttons: 0, clickCount: 1 },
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
