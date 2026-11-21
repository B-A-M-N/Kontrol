/**
 * Review feedback + policy approval facade — re-exports the cleanly separated
 * review and approval feature domains (src/ui/features/review/* and
 * src/ui/features/approvals/*).
 */
export { setFeedbackHost, type FeedbackHost } from "./features/feedback-host.js";
export {
  legacyFeedbackState,
  legacyReviewKey,
  reconcileFeedbackOutcome,
  reconcileLegacyFeedbackOutcome,
  reviewCardFromSubmission,
  submitFeedbackForSession,
  submitFeedbackForSubmission,
} from "./features/review/feedback-controller.js";
export {
  renderFeedbackFormForSession,
  renderFeedbackFormForSubmission,
  renderFeedbackSubmitted,
  renderFeedbackSubmittedGlobal,
} from "./features/review/feedback-view.js";
export {
  parseApprovalPresentation,
  parsePolicyApprovalOptions,
} from "./features/approvals/approval-presentation.js";
export {
  describeDecisionOutcome,
  describeTerminalOutcome,
  reconcilePolicyApproval,
  submitPolicyApproval,
} from "./features/approvals/approval-controller.js";
export {
  renderApprovalCenterCard,
  renderPolicyApproval,
} from "./features/approvals/approval-card.js";
export { renderPolicyGrants } from "./features/approvals/grant-view.js";
