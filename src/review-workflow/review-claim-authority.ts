/**
 * ReviewClaimAuthority — single authority for validating a reviewer's active
 * claim on a review route + handoff before and inside the atomic feedback
 * commit transaction.
 *
 * Eliminates duplicate preflight/transaction revalidation drift inside
 * `src/review-workflow.ts` while enforcing:
 *  - route must not be disabled or closed
 *  - handoff must be `claimed`, unexpired, and bound to exact `route.routeEpoch`
 *  - caller's `reviewerOwnerContextId` and `reviewerPrincipalId` must match the claim
 *  - paused routes may only finish an already-claimed handoff
 *  - ordinary `review_loop` routes enforce the terminal round budget before
 *    accepting `changes_requested`
 */
import type { ReviewHandoff, ReviewRoute, ReviewRouteStore } from "../review-handoff/route-store.js";

export interface ValidatedReviewClaim {
  route: ReviewRoute;
  handoff: ReviewHandoff;
  routeEpoch: number;
  handoffRevision: number;
}

export interface ReviewClaimValidationInput {
  reviewRoutes?: ReviewRouteStore;
  invocationOrigin?: "authenticated_reviewer" | "internal_supervisor" | "reviewer_tool";
  sessionId: string;
  submissionId: string;
  reviewEpoch: number;
  reviewerOwnerContextId?: string;
  reviewerPrincipalId?: string;
  verdict: "approve" | "reject" | "changes_requested";
  phase: "preflight" | "commit";
}

export type ReviewClaimErrorFactory = (message: string, code: "conflict", status: 409) => Error;

export function requireCurrentReviewClaim(
  input: ReviewClaimValidationInput,
  makeError: ReviewClaimErrorFactory,
): ValidatedReviewClaim | undefined {
  if (!input.reviewRoutes || input.invocationOrigin === "internal_supervisor") {
    return undefined;
  }
  const route = input.reviewRoutes.getRouteBySession(input.sessionId);
  if (!route) {
    return undefined;
  }
  if (route.status === "disabled" || route.status === "closed") {
    throw makeError(
      input.phase === "commit"
        ? "Review routing was disabled or closed before feedback commit."
        : "Review routing is disabled or closed; this handoff cannot accept feedback.",
      "conflict",
      409,
    );
  }
  const handoff = input.reviewRoutes.getHandoffBySubmission(
    input.sessionId,
    input.submissionId,
    input.reviewEpoch,
  );
  if (
    !handoff
    || handoff.status !== "claimed"
    || !handoff.claimExpiresAt
    || Date.parse(handoff.claimExpiresAt) <= Date.now()
  ) {
    throw makeError(
      input.phase === "commit"
        ? "Review routing conflict: stale claim at feedback commit."
        : "Review routing conflict: feedback requires the current reviewer claim for the exact submission and route epoch.",
      "conflict",
      409,
    );
  }
  if (handoff.routeEpoch !== route.routeEpoch) {
    throw makeError(
      input.phase === "commit"
        ? "Review routing conflict: stale handoff at feedback commit."
        : "Review routing conflict: the claimed handoff belongs to a superseded route epoch.",
      "conflict",
      409,
    );
  }
  if (
    !input.reviewerOwnerContextId
    || !input.reviewerPrincipalId
    || handoff.claimedByOwnerContextId !== input.reviewerOwnerContextId
    || handoff.claimedByPrincipalId !== input.reviewerPrincipalId
  ) {
    throw makeError(
      input.phase === "commit"
        ? "Review routing conflict: this reviewer did not claim the handoff."
        : "Review routing conflict: feedback requires the current reviewer claim for the exact submission and route epoch.",
      "conflict",
      409,
    );
  }
  if (route.status === "paused" && !handoff.claimedAt) {
    throw makeError(
      "Review routing is paused; only an already-claimed review may finish.",
      "conflict",
      409,
    );
  }
  // N-round terminal-edge enforcement: on the final review round of an
  // ordinary review_loop route, reject changes_requested BEFORE creating
  // a continuation so Kontrol never dispatches work whose submission
  // would be immediately rejected for budget exhaustion.
  if (
    input.verdict === "changes_requested"
    && route.purpose === "review_loop"
    && route.admittedReviewRounds >= route.maxReviewRounds
  ) {
    throw makeError(
      `review_round_budget_exhausted: Review round budget reached (${route.admittedReviewRounds}/${route.maxReviewRounds}). Approve, reject, or explicitly extend maxReviewRounds before requesting changes.`,
      "conflict",
      409,
    );
  }
  return {
    route,
    handoff,
    routeEpoch: handoff.routeEpoch,
    handoffRevision: handoff.revision,
  };
}
