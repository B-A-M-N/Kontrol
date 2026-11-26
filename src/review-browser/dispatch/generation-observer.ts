/**
 * Supervise one generation phase with evidence instead of a blind wait.
 * Renews the attempt lease on each iteration, captures recoverable partial
 * assistant text, and exits cleanly if authenticated settlement already
 * committed while observing (D10) or if the lease was fenced/shutdown.
 */
import type { ReviewerJobClaim, ReviewerJobStore } from "../../review-thread/reviewer-job-store.js";
import type { ProviderTurnHandle } from "../provider-driver.js";
import type { TurnBaseline } from "../turn-types.js";

export type SupervisedGenerationOutcome =
  | "generating"
  | "finished"
  | "blocked"
  | "unknown"
  | "fenced"
  | "already_settled";

export async function superviseGeneration(options: {
  turn: ProviderTurnHandle;
  conversationUrl: string;
  conversationKey: string;
  expectedProjectId?: string;
  jobs: ReviewerJobStore;
  profileId: string;
  browserGeneration: number;
  claim: ReviewerJobClaim;
  baseline: TurnBaseline;
  phase: "start" | "finish";
  deadlineMs: number;
  intervalMs: number;
  isShutdown: () => boolean;
}): Promise<SupervisedGenerationOutcome> {
  const startedAt = Date.now();
  for (;;) {
    if (options.isShutdown()) return "fenced";
    const currentAttempt = options.jobs.getAttempt?.(options.claim.attemptId);
    if (currentAttempt && (currentAttempt.status === "settled" || currentAttempt.status === "feedback_committed")) {
      return "already_settled";
    }
    try {
      options.jobs.renewLease({
        attemptId: options.claim.attemptId,
        leaseToken: options.claim.leaseToken,
        profileId: options.profileId,
        browserGeneration: options.browserGeneration,
      });
    } catch {
      const rechecked = options.jobs.getAttempt?.(options.claim.attemptId);
      if (rechecked && (rechecked.status === "settled" || rechecked.status === "feedback_committed")) {
        return "already_settled";
      }
      return "fenced";
    }
    let observed;
    try {
      observed = await options.turn.driver.observeGeneration({
        context: options.turn.context,
        conversationUrl: options.conversationUrl,
        expectedConversationKey: options.conversationKey,
        ...(options.expectedProjectId ? { expectedProjectId: options.expectedProjectId } : {}),
        baseline: options.baseline,
        attemptId: options.claim.attemptId,
      });
    } catch {
      observed = undefined;
    }
    if (observed?.textPrefix !== undefined && observed.textSha256 !== undefined) {
      try {
        options.jobs.recordPartialObservation({
          attemptId: options.claim.attemptId,
          leaseToken: options.claim.leaseToken,
          profileId: options.profileId,
          browserGeneration: options.browserGeneration,
          textPrefix: observed.textPrefix,
          textSha256: observed.textSha256,
          provenance: `${options.turn.provider}-dom`,
        });
      } catch {
        const rechecked = options.jobs.getAttempt?.(options.claim.attemptId);
        if (rechecked && (rechecked.status === "settled" || rechecked.status === "feedback_committed")) {
          return "already_settled";
        }
        return "fenced";
      }
    }
    const state = observed?.state ?? "unknown";
    if (options.phase === "start" && (state === "generating" || state === "finished" || state === "blocked")) return state;
    if (options.phase === "finish" && (state === "finished" || state === "blocked")) return state;
    if (Date.now() - startedAt >= options.deadlineMs) return "unknown";
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs));
  }
}
