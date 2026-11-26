/**
 * Graceful shutdown fencing for active browser turns (R-004).
 */
import type { MarkCompletedFn } from "./attempt-outcome-handler.js";
import {
  DISPATCH_LEASE_MS,
  type ActiveTurnState,
  type ReviewerTurnDispatcherInput,
} from "./types.js";

export function fenceActiveTurnsOnShutdown(
  input: ReviewerTurnDispatcherInput,
  activeTurns: Map<string, ActiveTurnState>,
  markCompleted: MarkCompletedFn,
): void {
  for (const current of activeTurns.values()) {
    try {
      input.jobs.transition({
        attemptId: current.claim.attemptId,
        leaseToken: current.claim.leaseToken,
        profileId: current.profileId,
        browserGeneration: current.generation,
        nextStatus: current.crossedDispatchBoundary ? "uncertain" : "blocked_browser",
        deliveryPhase: current.crossedDispatchBoundary
          ? "acceptance_uncertain"
          : (current.draftPrepared ? "draft_prepared" : undefined),
        draftPresent: current.draftPrepared,
        requeueMessage: !current.crossedDispatchBoundary && !current.draftPrepared,
        errorCode: current.crossedDispatchBoundary
          ? "shutdown_during_dispatch"
          : current.draftPrepared
            ? "shutdown_with_prepared_draft"
            : "shutdown_before_dispatch",
      });
    } catch {
      /* concurrent authoritative transition already fenced this attempt */
    }
    if (current.crossedDispatchBoundary) {
      markCompleted(current.eventClaim, current.eventClaim.eventId, current.claim.attemptId);
    } else if (current.draftPrepared) {
      input.outbox.markSuspended(current.eventClaim, "reviewer.browser_draft_preserved:shutdown_with_prepared_draft");
    } else {
      input.outbox.markFailed(current.eventClaim, "shutdown_before_dispatch", DISPATCH_LEASE_MS);
    }
    current.shutdownPersisted = true;
  }
}
