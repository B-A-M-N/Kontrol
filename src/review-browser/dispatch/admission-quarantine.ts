import type { DispatchOutboxEvent, OutboxClaim } from "../../dispatch-outbox.js";
import type { ReviewerJobClaim } from "../../review-thread/reviewer-job-store.js";
import type { ReviewerTurnDispatcherInput } from "./types.js";

/**
 * Shared K166-33 admission quarantine guard for the browser reviewer turn
 * dispatcher. Suspends outbox delivery (and transitions any claimed turn job
 * to `blocked_browser`) whenever the target work session's admission is not
 * eligible for execution.
 */
export function quarantineEventIfAdmissionIneligible(
  input: ReviewerTurnDispatcherInput,
  event: DispatchOutboxEvent,
  eventClaim: OutboxClaim,
  retryDelayMs = 60_000,
): boolean {
  const workSessionId = typeof event.payload.workSessionId === "string"
    ? event.payload.workSessionId
    : typeof event.payload.sessionId === "string"
      ? event.payload.sessionId
      : undefined;
  if (!workSessionId || !input.checkAdmissionEligibility) return false;
  try {
    const admElig = input.checkAdmissionEligibility(workSessionId);
    if (admElig.allowed) return false;
    input.outbox.markSuspended(eventClaim, `admission_quarantined:${admElig.reason}: ${admElig.detail}`);
    return true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    input.outbox.markFailed(eventClaim, `admission_eligibility_check_failed:${msg}`, retryDelayMs);
    return true;
  }
}

export function quarantineTurnClaimIfAdmissionIneligible(
  input: ReviewerTurnDispatcherInput,
  turnClaim: ReviewerJobClaim,
  profileId: string,
  browserGeneration: number,
  eventClaim: OutboxClaim,
): boolean {
  if (!input.checkAdmissionEligibility) return false;
  const admElig = input.checkAdmissionEligibility(turnClaim.workSessionId);
  if (admElig.allowed) return false;
  input.jobs.transition({
    attemptId: turnClaim.attemptId,
    leaseToken: turnClaim.leaseToken,
    profileId,
    browserGeneration,
    nextStatus: "blocked_browser",
    errorCode: `admission_quarantined:${admElig.reason}`,
  });
  input.outbox.markSuspended(eventClaim, `admission_quarantined:${admElig.reason}: ${admElig.detail}`);
  return true;
}
