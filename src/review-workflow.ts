/**
 * Thin backward-compatible facade for Kontrol's authoritative review workflow.
 *
 * Implementation lives in cohesive modules under `src/review-workflow/`:
 * - `types.ts` — shared input/output contracts, errors, and action validation
 * - `workspace-boundary.ts` — workspace mutation lock and approval lease fencing
 * - `review-claim-authority.ts` — route/claim verification
 * - `submission-service.ts` — atomic review submission, handoff, and outbox enqueue
 * - `submission-provenance.ts` — audited unknown-provenance reassessment
 * - `feedback-service.ts` — atomic feedback, handoff settlement, continuation, and terminal events
 * - `cancellation-service.ts` — durable cancellation & terminal finalization
 * - `service.ts` — ReviewWorkflowService composition
 */
export { createReviewWorkflowService } from "./review-workflow/service.js";
export {
  DEFAULT_CHANGES_REQUESTED_ACTIONS,
  TERMINAL_STATUSES,
  VALID_ACTION_CLASSES,
  WorkflowError,
  type CancelSessionInput,
  type PreparedOriginTransfer,
  type ProvideFeedbackInput,
  type ProvideFeedbackResult,
  type ReassessUnknownProvenanceInput,
  type ReassessUnknownProvenanceResult,
  type ReviewInvocationOrigin,
  type ReviewWorkflowDeps,
  type ReviewWorkflowService,
  type SubmissionOriginBinding,
  type SubmitForReviewInput,
  type SubmitForReviewProducerClaim,
  type SubmitForReviewResult,
  type WorkflowVerdict,
} from "./review-workflow/types.js";
