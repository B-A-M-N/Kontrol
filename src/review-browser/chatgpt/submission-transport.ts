/**
 * Stage 2 ChatGPT authorized submission transport (K-148-004, K-148-005, K-149-004).
 *
 * Strictly ordered preflight sequence:
 *  1. Bring target forward if hidden and ensure Send control is in viewport.
 *  2. Re-verify exact destination conversation / fresh home identity.
 *  3. Collect composer digest, unique composer identity, associated Send-control
 *     geometry, and `elementFromPoint` hit-test in ONE final observation.
 *  4. Commit irreversible `onBeforeSend`, then immediately revalidate the DOM
 *     before dispatching CDP mouse events (aborting with `submissionInvoked: false`
 *     if mutated during `onBeforeSend`).
 *  5. Dispatch trusted mouse sequence and independently observe acceptance.
 */
import type { CdpClient } from "../cdp-client.js";
import { CdpCommandError } from "../cdp-client.js";
import type { BoundReviewerTarget } from "../target-binding.js";
import type { PreparedPromptDraft, PromptSubmission } from "../turn-types.js";
import { observeChatGptBoundAcceptance, observeChatGptFreshAcceptance } from "./acceptance-observer.js";
import { locateActionableSendControl, observeFinalPreSendSnapshot } from "./composer-observer.js";
import { inspectChatGptFreshHome, inspectChatGptPage } from "./page-readiness.js";

function rejectFromSnapshot(
  snapshot: Awaited<ReturnType<typeof observeFinalPreSendSnapshot>>,
  submissionInvoked?: false,
): PromptSubmission | undefined {
  const c = snapshot.observedDraft;
  const base = submissionInvoked === false ? { submissionInvoked: false as const } : {};
  if (c.kind === "empty") return { status: "rejected", reason: "composer_empty_before_send", observedDraft: c, draftPresent: false, foreignDraftPresent: false, ...base };
  if (c.kind === "foreign_draft") return { status: "rejected", reason: "foreign_draft_present", observedDraft: c, draftPresent: false, foreignDraftPresent: true, ...base };
  if (c.kind === "other_kontrol_draft") return { status: "rejected", reason: "other_kontrol_draft_present", observedDraft: c, draftPresent: false, foreignDraftPresent: false, ...base };
  if (c.kind === "unavailable") return { status: "rejected", reason: c.reason || "composer_unavailable", observedDraft: c, draftPresent: false, ...base };
  if (snapshot.hidden) return { status: "rejected", reason: "target_hidden_before_send", observedDraft: c, draftPresent: true, ...base };
  if (!snapshot.ok || !Number.isFinite(snapshot.x) || !Number.isFinite(snapshot.y)) {
    return { status: "rejected", reason: snapshot.reason ?? "send_control_ambiguous", observedDraft: c, draftPresent: true, ...base };
  }
  return undefined;
}

function submissionDestination(draft: PreparedPromptDraft) {
  if (!draft.isFresh) return { kind: "bound_conversation" as const, conversationKey: draft.conversationKey };
  const url = new URL(draft.conversationUrl || "https://chatgpt.com/");
  if (draft.projectKey) return { kind: "fresh_project" as const, projectKey: draft.projectKey, projectUrl: draft.conversationUrl || url.href };
  return { kind: "fresh_provider_home" as const, expectedOrigin: url.origin, expectedRoute: url.pathname };
}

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
    await locateActionableSendControl(cdp, target.sessionId, { allowScrollIntoView: true }).catch(() => undefined);
  }

  // 2. Re-verify exact destination identity AFTER tab activation and scroll.
  if (draft.isFresh) {
    const check = await inspectChatGptFreshHome(cdp, target);
    if (check.status !== "ready") return { status: "rejected", reason: check.status, draftPresent: true };
  } else {
    const check = await inspectChatGptPage(cdp, target, draft.conversationKey);
    if (check.status !== "ready") return { status: "rejected", reason: check.status, draftPresent: true };
    if (check.conversationKey !== draft.conversationKey) return { status: "rejected", reason: "wrong_conversation", draftPresent: true };
  }

  // 3. Final atomic page observation immediately before persisting `onBeforeSend` (K-148-004).
  const expectedDestination = submissionDestination(draft);
  const snapshot = await observeFinalPreSendSnapshot(cdp, target.sessionId, draft.promptText, draft.attemptId, expectedDestination);
  const preRejection = rejectFromSnapshot(snapshot);
  if (preRejection) return preRejection;

  // 4. Commit irreversible submission boundary, then revalidate immediately before CDP mouse dispatch (K-149-004).
  await input.onBeforeSend?.();
  const postBoundary = await observeFinalPreSendSnapshot(cdp, target.sessionId, draft.promptText, draft.attemptId, expectedDestination);
  const postRejection = rejectFromSnapshot(postBoundary, false);
  if (postRejection) return postRejection;

  // 5. Unified trusted mouse event sequence with ZERO unrelated intermediate browser ops.
  const clickX = postBoundary.x!;
  const clickY = postBoundary.y!;
  try {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: clickX, y: clickY }, target.sessionId);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: clickX, y: clickY, button: "left", buttons: 1, clickCount: 1 }, target.sessionId);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: clickX, y: clickY, button: "left", buttons: 0, clickCount: 1 }, target.sessionId);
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
