/**
 * Review feedback controller: submission-scoped and legacy tool-card feedback
 * submission, idempotent clientMutationId handling, AmbiguousMutationError /
 * outcome_unknown reconciliation, and mission-specific approve_supervised_work.
 */
import type { ToolResultCard } from "../../card-types.js";
import {
  AmbiguousMutationError,
  callServerToolChecked,
  getStructuredContent,
} from "../../server-tool-call.js";
import { ensureWorkSessionView } from "../../session-views.js";
import type {
  MissionPacketView,
  ReviewSubmissionView,
  WorkSessionViewState,
} from "../../session-view-types.js";
import { getFeedbackHost } from "../feedback-host.js";

export const legacyFeedbackState = new Map<string, { submitted: boolean; submitting: boolean; outcomeUnknown?: boolean; error?: string }>();

export function legacyReviewKey(card: ToolResultCard): string {
  return String(card.summary?.submissionId ?? `${card.summary?.sessionId ?? "unknown"}:${card.tool}`);
}

export function reviewCardFromSubmission(submission: ReviewSubmissionView, sessionId: string): ToolResultCard {
  return {
    tool: "submit_for_review",
    workSessionId: sessionId,
    summary: {
      submissionId: submission.submissionId,
      submissionNumber: submission.submissionNumber,
      reviewEpoch: submission.reviewEpoch,
      diffSha256: submission.diffSha256,
      additions: submission.additions,
      removals: submission.removals,
    },
    files: submission.files.map((file) => ({
      path: file.path,
      previousPath: file.previousPath,
      operation: file.operation === "add" || file.operation === "update" || file.operation === "delete" || file.operation === "move"
        ? file.operation
        : undefined,
      type: file.type,
      additions: file.additions,
      removals: file.removals,
    })),
    payload: { patch: submission.patch },
  };
}

export async function submitFeedbackForSession(sessionId: string, card: ToolResultCard, verdict: string, comments?: string): Promise<void> {
  const host = getFeedbackHost();
  if (!sessionId || !host.getApp() || !host.uiMutationsAllowed()) return;
  if (verdict === "changes_requested" && !comments?.trim()) {
    legacyFeedbackState.set(legacyReviewKey(card), { submitted: false, submitting: false, error: "Request Changes requires concrete instructions for the agent." });
    host.scheduleRender();
    return;
  }
  const key = legacyReviewKey(card);
  legacyFeedbackState.set(key, { submitted: false, submitting: true });
  host.scheduleRender();
  try {
    await callServerToolChecked({
      name: "provide_review_feedback",
      arguments: {
        sessionId,
        submissionId: typeof card.summary?.submissionId === "string" ? card.summary.submissionId : undefined,
        diffSha256: typeof card.summary?.diffSha256 === "string" ? card.summary.diffSha256 : undefined,
        reviewEpoch: typeof card.summary?.reviewEpoch === "number" ? card.summary.reviewEpoch : undefined,
        verdict,
        comments,
        clientMutationId: host.newClientMutationId(),
      },
    });
    legacyFeedbackState.set(key, { submitted: true, submitting: false });
    host.scheduleRender();
  } catch (err) {
    legacyFeedbackState.set(key, {
      submitted: false,
      submitting: false,
      outcomeUnknown: err instanceof AmbiguousMutationError,
      error: err instanceof AmbiguousMutationError
        ? "Feedback outcome is unknown after a connection interruption. Refresh authoritative review state before trying again."
        : "Failed to submit feedback: " + (err instanceof Error ? err.message : String(err)),
    });
    host.scheduleRender();
  }
}

export async function reconcileLegacyFeedbackOutcome(sessionId: string, card: ToolResultCard): Promise<void> {
  const host = getFeedbackHost();
  const key = legacyReviewKey(card);
  const current = legacyFeedbackState.get(key) ?? { submitted: false, submitting: false, outcomeUnknown: true };
  legacyFeedbackState.set(key, { ...current, submitting: true });
  host.render();
  try {
    const view = ensureWorkSessionView(sessionId, host.getActiveWorkspaceId() ?? "", "");
    await host.hydrateWorkSessionSnapshot(view);
    const expectedSubmissionId = typeof card.summary?.submissionId === "string" ? card.summary.submissionId : undefined;
    if (expectedSubmissionId && view.latestFeedback?.submissionId === expectedSubmissionId) {
      legacyFeedbackState.set(key, { submitted: true, submitting: false });
    } else {
      legacyFeedbackState.set(key, {
        submitted: false,
        submitting: false,
        outcomeUnknown: true,
        error: "Authoritative review state does not confirm this feedback yet. Keep the action paused and refresh again later.",
      });
    }
  } catch (error) {
    legacyFeedbackState.set(key, {
      submitted: false,
      submitting: false,
      outcomeUnknown: true,
      error: `Review reconciliation did not complete: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  host.render();
}

export interface OriginReassignmentInput {
  invitationId: string;
  toOriginId: string;
  expectedSourceGeneration: number;
  expectedDestinationGeneration: number;
  reason?: string;
}

export async function submitFeedbackForSubmission(
  view: WorkSessionViewState,
  submission: ReviewSubmissionView,
  verdict: string,
  comments?: string,
  acceptIncompleteCoverage = false,
  originReassignment?: OriginReassignmentInput,
): Promise<void> {
  const host = getFeedbackHost();
  if (!host.getApp()) return;
  if (!host.uiMutationsAllowed()) return;
  const submissionId = submission.submissionId;
  if (verdict === "changes_requested" && !comments?.trim()) {
    view.feedbackStateBySubmission.set(submissionId, "error");
    view.feedbackErrorBySubmission.set(submissionId, "Request Changes requires concrete instructions for the agent.");
    host.render();
    return;
  }
  view.feedbackStateBySubmission.set(submissionId, "submitting");
  view.feedbackErrorBySubmission.delete(submissionId);
  host.render();
  try {
    if (verdict === "approve" && view.mission) {
      const result = await callServerToolChecked({
        name: "approve_supervised_work",
        arguments: { workSessionId: view.workSessionId, comments, clientMutationId: host.newClientMutationId() },
      });
      const approval = getStructuredContent<{ approved?: boolean; reasons?: string[]; packet?: MissionPacketView }>(result);
      if (!approval?.approved) {
        throw new Error(approval?.reasons?.join("; ") || "Mission approval remains blocked.");
      }
      if (approval.packet) view.mission = approval.packet;
    } else {
      await callServerToolChecked({
        name: "provide_review_feedback",
        arguments: {
          sessionId: view.workSessionId,
          submissionId,
          diffSha256: submission.diffSha256,
          reviewEpoch: submission.reviewEpoch,
          verdict,
          comments,
          ...(verdict === "changes_requested" && originReassignment ? { handoff: originReassignment } : {}),
          ...(verdict === "approve" && submission.coverage?.status === "incomplete" ? { acceptIncompleteCoverage } : {}),
          clientMutationId: host.newClientMutationId(),
        },
      });
    }
    view.feedbackStateBySubmission.set(submissionId, "submitted");
    view.feedbackMessage = "Feedback submitted. The waiting agent has been notified.";
    // The verdict changes review authority. Never keep the pre-verdict action
    // projection alive; rehydrate it from the server.
    view.reviewerActions = undefined;
    view.reviewerActionsStale = true;
    await host.hydrateWorkSessionSnapshot(view);
  } catch (err) {
    view.feedbackStateBySubmission.set(submissionId, err instanceof AmbiguousMutationError ? "outcome_unknown" : "error");
    view.feedbackErrorBySubmission.set(
      submissionId,
      "Failed to submit feedback: " + (err instanceof Error ? err.message : String(err)),
    );
  }
  host.render();
}

export async function reconcileFeedbackOutcome(view: WorkSessionViewState, submissionId: string): Promise<void> {
  const host = getFeedbackHost();
  if (!host.getApp() || !host.uiMutationsAllowed()) return;
  try {
    await host.hydrateWorkSessionSnapshot(view);
    if (view.latestFeedback?.submissionId === submissionId) {
      view.feedbackStateBySubmission.set(submissionId, "submitted");
      view.feedbackErrorBySubmission.delete(submissionId);
    } else {
      view.feedbackStateBySubmission.set(submissionId, "outcome_unknown");
      view.feedbackErrorBySubmission.set(submissionId, "The session is refreshed, but this feedback outcome is still not authoritative. Do not submit again until the review state is confirmed.");
    }
  } catch (error) {
    view.feedbackStateBySubmission.set(submissionId, "outcome_unknown");
    view.feedbackErrorBySubmission.set(submissionId, `Review state refresh failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  host.render();
}
