/**
 * Thin compatibility facade for the canonical ReviewerTurnDispatcher.
 * Implementation lives in `src/review-browser/dispatch/`.
 */
export { createReviewerTurnDispatcher } from "./dispatch/dispatcher.js";
export type {
  ReviewerTurnDispatcher,
  ReviewerTurnDispatcherInput,
} from "./dispatch/types.js";
export {
  AUTH_FAILURES,
  BINDING_RECOVERY_FAILURES,
  classifyBrowserRejection,
  DRAFT_CONFLICT_FAILURES,
  RETRYABLE_BROWSER_FAILURES,
  type BrowserFailureCategory,
} from "./dispatch/failure-classifier.js";
