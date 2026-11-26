/**
 * Composition root for the authoritative Kontrol review workflow service.
 */
import { createCancellationService } from "./cancellation-service.js";
import { createFeedbackService } from "./feedback-service.js";
import { createSubmissionProvenanceService } from "./submission-provenance.js";
import { createSubmissionService } from "./submission-service.js";
import type { ReviewWorkflowDeps, ReviewWorkflowService } from "./types.js";

export function createReviewWorkflowService(deps: ReviewWorkflowDeps): ReviewWorkflowService {
  const submitForReview = createSubmissionService(deps);
  const provideFeedback = createFeedbackService(deps);
  const reassessUnknownProvenance = createSubmissionProvenanceService(deps);
  const {
    cancelSession,
    finalizeCancellation,
    reconcileCancellationIntents,
    acknowledgeParticipantCancellation,
  } = createCancellationService(deps);

  return {
    submitForReview,
    provideFeedback,
    reassessUnknownProvenance,
    cancelSession,
    finalizeCancellation,
    reconcileCancellationIntents,
    acknowledgeParticipantCancellation,
  };
}
