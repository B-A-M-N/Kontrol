/**
 * FeedbackResponseProjection — pure projections from the committed feedback
 * transaction state (decomposition ratchet); no I/O, no store access.
 */
import type { ReviewHandoff } from "../review-handoff/route-store.js";
import type { ProvideFeedbackInput, ProvideFeedbackResult } from "./types.js";

export interface CommittedFeedbackTxState {
  feedback: { id: string };
  feedbackEvent: { id: string };
  correlatedRun?: { runId?: string };
  continuationId?: string;
  createdContinuation?: { id: string };
  committedHandoff?: ReviewHandoff;
  committedWorkerHandoff?: ProvideFeedbackResult["workerHandoff"];
  settledFreshTargets: Array<{ profileId: string; targetId: string }>;
  settlementReceipt?: ProvideFeedbackResult["settlementReceipt"];
}

export interface FeedbackBeforeCommitPayload {
  feedbackId: string;
  status: string;
  verdict: ProvideFeedbackInput["verdict"];
  submissionId: string;
  handoffId?: string;
  routeId?: string;
  routeEpoch?: number;
  workerHandoff?: ProvideFeedbackResult["workerHandoff"];
}

export function buildBeforeCommitPayload(input: {
  feedback: { id: string };
  status: string;
  verdict: ProvideFeedbackInput["verdict"];
  submissionId: string;
  committedHandoff?: ReviewHandoff;
  committedWorkerHandoff?: ProvideFeedbackResult["workerHandoff"];
}): FeedbackBeforeCommitPayload {
  return {
    feedbackId: input.feedback.id,
    status: input.status,
    verdict: input.verdict,
    submissionId: input.submissionId,
    handoffId: input.committedHandoff?.id,
    routeId: input.committedHandoff?.routeId,
    routeEpoch: input.committedHandoff?.routeEpoch,
    workerHandoff: input.committedWorkerHandoff,
  };
}

export function buildFeedbackEventPayload(
  input: ProvideFeedbackInput,
  extra: {
    feedbackId: string;
    reviewedDiffHash: string;
    allowedNextActions?: string[];
    effectiveReviewerId?: string;
    acceptedCoveragePaths: string[];
  },
): Record<string, unknown> {
  return {
    feedbackId: extra.feedbackId,
    submissionId: input.submissionId,
    reviewedDiffHash: extra.reviewedDiffHash,
    verdict: input.verdict,
    comments: input.comments,
    requiredActions: input.requiredActions,
    allowedNextActions: extra.allowedNextActions,
    reviewerId: extra.effectiveReviewerId,
    invocationOrigin: input.invocationOrigin,
    ...(input.reviewerPrincipalId ? { reviewerPrincipalId: input.reviewerPrincipalId } : {}),
    ...(input.reviewerOwnerContextId ? { reviewerOwnerContextId: input.reviewerOwnerContextId } : {}),
    ...(input.actorKind ? { actorKind: input.actorKind } : {}),
    ...(extra.acceptedCoveragePaths.length > 0
      ? { acceptedIncompleteCoverage: true, uncoveredPaths: extra.acceptedCoveragePaths }
      : {}),
  };
}

export function buildTerminalFeedbackEventPayload(
  input: ProvideFeedbackInput,
  extra: { runId?: string; effectiveReviewerId?: string },
): Record<string, unknown> {
  return {
    runId: extra.runId,
    verdict: input.verdict,
    invocationOrigin: input.invocationOrigin,
    ...(extra.effectiveReviewerId ? { reviewerId: extra.effectiveReviewerId } : {}),
    ...(input.reviewerPrincipalId ? { reviewerPrincipalId: input.reviewerPrincipalId } : {}),
    ...(input.reviewerOwnerContextId ? { reviewerOwnerContextId: input.reviewerOwnerContextId } : {}),
    ...(input.actorKind ? { actorKind: input.actorKind } : {}),
  };
}

export function projectFeedbackResponse(
  input: Pick<ProvideFeedbackInput, "verdict" | "submissionId"> & { status: string },
  result: CommittedFeedbackTxState,
): ProvideFeedbackResult {
  return {
    status: input.status,
    verdict: input.verdict,
    submissionId: input.submissionId,
    feedbackId: result.feedback.id,
    runId: result.correlatedRun?.runId,
    continuationId: result.continuationId,
    feedbackEventId: result.feedbackEvent.id,
    handoffId: result.committedHandoff?.id,
    handoffRevision: result.committedHandoff?.revision,
    handoffStatus: result.committedHandoff?.status,
    ...(result.settlementReceipt ? { settlementReceipt: result.settlementReceipt } : {}),
    ...(result.committedWorkerHandoff ? { workerHandoff: result.committedWorkerHandoff } : {}),
  };
}
