/** Review feedback DOM views (legacy tool-card and work-session submission). */
import type { ToolResultCard } from "../../card-types.js";
import { element, stableDomId } from "../../ui-dom.js";
import type { ReviewSubmissionView, WorkSessionViewState } from "../../session-view-types.js";
import { getFeedbackHost } from "../feedback-host.js";
import {
  legacyFeedbackState,
  legacyReviewKey,
  reconcileFeedbackOutcome,
  reconcileLegacyFeedbackOutcome,
  submitFeedbackForSession,
  submitFeedbackForSubmission,
} from "./feedback-controller.js";

export function renderFeedbackFormForSession(sessionId: string, card: ToolResultCard): HTMLElement {
  const host = getFeedbackHost();
  const container = element("div", { className: "feedback-form" });
  const textareaId = stableDomId(`legacy-feedback-${legacyReviewKey(card)}`);
  const label = element("label", { className: "feedback-label", text: "Review feedback", htmlFor: textareaId });
  const textarea = document.createElement("textarea");
  textarea.className = "feedback-textarea";
  textarea.id = textareaId;
  textarea.dataset.focusKey = `legacy-feedback:${legacyReviewKey(card)}`;
  textarea.placeholder = "Tell the agent what to fix, or leave blank for a clean approve/reject.";
  textarea.rows = 3;

  const state = legacyFeedbackState.get(legacyReviewKey(card)) ?? { submitted: false, submitting: false };
  if (state.error) {
    container.append(element("div", { className: "feedback-error", text: state.error }));
  }
  if (state.outcomeUnknown) {
    const refresh = element("button", { className: "notice-action", type: "button", text: "Refresh review status", disabled: state.submitting || !host.uiMutationsAllowed() });
    refresh.addEventListener("click", () => { void reconcileLegacyFeedbackOutcome(sessionId, card); });
    container.append(element("div", { className: "feedback-error", text: "Feedback outcome is unknown after a connection interruption. Refresh before trying again." }), refresh);
  }

  const buttonRow = element("div", { className: "feedback-buttons" });
  const makeButton = (verdict: string, text: string, cls: string): HTMLButtonElement => {
    const btn = element("button", { className: `feedback-btn ${cls}`, type: "button", text });
    if (state.submitting || state.outcomeUnknown || !host.uiMutationsAllowed()) btn.disabled = true;
    btn.addEventListener("click", () => {
      void submitFeedbackForSession(sessionId, card, verdict, textarea.value.trim() || undefined);
    });
    return btn;
  };

  buttonRow.append(
    makeButton("approve", "Approve", "approve"),
    makeButton("changes_requested", "Request Changes", "changes"),
    makeButton("reject", "Reject", "reject"),
  );

  container.append(label, textarea, buttonRow);
  return container;
}

export function renderFeedbackSubmittedGlobal(): HTMLElement {
  return element("div", { className: "feedback-submitted", text: "Feedback submitted. The waiting agent has been notified." });
}

export function renderFeedbackFormForSubmission(view: WorkSessionViewState, submission: ReviewSubmissionView): HTMLElement {
  const host = getFeedbackHost();
  const container = element("div", { className: "feedback-form" });
  const textareaId = stableDomId(`feedback-${submission.submissionId}`);
  const label = element("label", { className: "feedback-label", text: "Review feedback", htmlFor: textareaId });
  const textarea = document.createElement("textarea");
  textarea.className = "feedback-textarea";
  textarea.id = textareaId;
  textarea.dataset.focusKey = `feedback:${submission.submissionId}`;
  textarea.placeholder = "Tell the agent what to fix, or leave blank for a clean approve/reject.";
  textarea.rows = 3;

  const submissionId = submission.submissionId;
  const state = view.feedbackStateBySubmission.get(submissionId);
  const isSubmitting = state === "submitting";
  const isError = state === "error";
  const outcomeUnknown = state === "outcome_unknown";
  const hasIncompleteCoverage = submission.coverage?.status === "incomplete";
  const hasUnknownCoverage = submission.coverage?.status === "unknown";
  const acceptCoverageId = stableDomId(`accept-coverage-${submission.submissionId}`);
  const acceptCoverage = document.createElement("input");
  acceptCoverage.type = "checkbox";
  acceptCoverage.id = acceptCoverageId;
  acceptCoverage.className = "coverage-accept-checkbox";
  const coverageWarning = element("div", { className: "feedback-error coverage-warning" });
  if (hasIncompleteCoverage) {
    coverageWarning.append(
      element("div", {
        text: `⚠ Incomplete checkpoint coverage: this diff does not represent mutations in ${submission.coverage!.uncoveredPaths.join(", ")}. `
          + `Review these paths out-of-band before approving (${submission.coverage!.reasons.join("; ")}).`,
      }),
    );
  } else if (hasUnknownCoverage) {
    coverageWarning.append(
      element("div", {
        text: "⚠ Checkpoint coverage is unknown. This submission cannot be approved until it is resubmitted with a successful coverage assessment.",
      }),
    );
  }
  const acceptLabel = element("label", { className: "coverage-accept-label", htmlFor: acceptCoverageId });
  const acceptText = element("span", {
    text: "I reviewed the listed paths out-of-band and accept the incomplete checkpoint coverage.",
  });
  acceptLabel.append(acceptCoverage, acceptText);

  if (isError && view.feedbackErrorBySubmission.get(submissionId)) {
    container.append(element("div", { className: "feedback-error", text: view.feedbackErrorBySubmission.get(submissionId) ?? "" }));
  }
  if (hasIncompleteCoverage) {
    container.append(coverageWarning, acceptLabel);
  } else if (hasUnknownCoverage) {
    container.append(coverageWarning);
  }
  if (outcomeUnknown) {
    container.append(element("div", { className: "feedback-error", text: "Feedback outcome is unknown after a connection interruption. Refresh authoritative session state before trying again." }));
    const refresh = element("button", { className: "notice-action", type: "button", text: "Refresh session state", disabled: !host.uiMutationsAllowed() });
    refresh.addEventListener("click", () => { void reconcileFeedbackOutcome(view, submissionId); });
    container.append(refresh);
  }

  const buttonRow = element("div", { className: "feedback-buttons" });
  const authorityFor = (verdict: string) => verdict === "approve"
    ? view.reviewerActions?.approve
    : verdict === "changes_requested" ? view.reviewerActions?.requestChanges : view.reviewerActions?.reject;
  const baseDisabled = (verdict: string): boolean => {
    const action = authorityFor(verdict);
    const missionApprovalBlocked = verdict === "approve"
      && Boolean(view.mission)
      && view.missionCapabilities?.canApprove !== true;
    return action?.enabled !== true
      || missionApprovalBlocked
      || isSubmitting
      || outcomeUnknown
      || view.reviewerActionsStale === true
      || !host.uiMutationsAllowed();
  };
  const makeButton = (verdict: string, text: string, cls: string): HTMLButtonElement => {
    const btn = element("button", { className: `feedback-btn ${cls}`, type: "button", text });
    const action = authorityFor(verdict);
    btn.disabled = baseDisabled(verdict);
    if (action?.reason && !action.enabled) btn.title = action.reason;
    if (verdict === "approve" && (hasIncompleteCoverage || hasUnknownCoverage)) {
      btn.disabled = true;
      acceptCoverage.addEventListener("change", () => {
        btn.disabled = !acceptCoverage.checked || baseDisabled("approve");
      });
    }
    btn.addEventListener("click", () => {
      void submitFeedbackForSubmission(view, submission, verdict, textarea.value.trim() || undefined, verdict === "approve" && hasIncompleteCoverage ? acceptCoverage.checked : false);
    });
    return btn;
  };

  buttonRow.append(
    makeButton("approve", view.mission ? "Check Mission Approval" : "Approve", "approve"),
    makeButton("changes_requested", "Request Changes", "changes"),
    makeButton("reject", "Reject", "reject"),
  );

  const decisionReasons = [...new Set([view.reviewerActions?.approve, view.reviewerActions?.requestChanges, view.reviewerActions?.reject]
    .filter((action) => action && !action.enabled && action.reason)
    .map((action) => action!.reason!))];
  if (decisionReasons.length) {
    container.append(element("div", { className: "feedback-authority-note muted", text: decisionReasons.join(" ") }));
  }

  container.append(label, textarea, buttonRow);
  return container;
}

export function renderFeedbackSubmitted(view: WorkSessionViewState): HTMLElement {
  return element("div", { className: "feedback-submitted", text: view.feedbackMessage ?? "Feedback submitted. The waiting agent has been notified." });
}
