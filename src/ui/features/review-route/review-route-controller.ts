/**
 * Review-route controller: recoverable configure / pause / resume mutations.
 * Each operation models idle -> submitting -> outcome_unknown, carries a
 * stable clientMutationId, consumes the authoritative revision/epoch on
 * success, and reconciles an ambiguous completion with get_review_loop_status
 * instead of blindly resending.
 */
import { AmbiguousMutationError, callServerToolChecked, getStructuredContent } from "../../server-tool-call.js";
import { getFeedbackHost } from "../feedback-host.js";
import type { ExternalInvocationProjection, WorkSessionViewState } from "../../session-view-types.js";

export type ReviewRouteUiState = "idle" | "submitting" | "outcome_unknown";

const routeUiStateBySession = new Map<string, ReviewRouteUiState>();
const expectedBySession = new Map<string, "active" | "paused" | "disabled">();

export function getReviewRouteUiState(workSessionId: string): ReviewRouteUiState {
  return routeUiStateBySession.get(workSessionId) ?? "idle";
}

export interface ReviewLoopStatus {
  routeId?: string;
  configured?: boolean;
  status?: string;
  mode?: string;
  revision?: number;
  routeEpoch?: number;
  completedReviewRounds?: number;
  admittedReviewRounds?: number;
  maxReviewRounds?: number;
  deliveryTransport?: string;
  browserProfileId?: string;
  reviewerTransport?: string;
  invocationMode?: string;
  enrollmentId?: string;
  externalInvocations?: ExternalInvocationProjection[];
}

/** Apply an authoritative route projection to the view. */
export function applyReviewLoopStatus(view: WorkSessionViewState, status: ReviewLoopStatus): void {
  if (status.configured === false) {
    view.reviewLoop = undefined;
    return;
  }
  if (!status.status && !status.revision && !view.reviewLoop) return;
  view.reviewLoop = {
    ...view.reviewLoop,
    routeId: status.routeId ?? view.reviewLoop?.routeId ?? "",
    status: status.status ?? view.reviewLoop?.status ?? "unknown",
    mode: status.mode ?? view.reviewLoop?.mode ?? "isolated_review",
    completedReviewRounds: status.completedReviewRounds ?? view.reviewLoop?.completedReviewRounds ?? 0,
    admittedReviewRounds: status.admittedReviewRounds ?? view.reviewLoop?.admittedReviewRounds ?? 0,
    maxReviewRounds: status.maxReviewRounds ?? view.reviewLoop?.maxReviewRounds ?? 3,
    ...(status.revision !== undefined ? { revision: status.revision } : {}),
    ...(status.routeEpoch !== undefined ? { routeEpoch: status.routeEpoch } : {}),
    ...(status.deliveryTransport ? { deliveryTransport: status.deliveryTransport } : {}),
    ...(status.browserProfileId ? { browserProfileId: status.browserProfileId } : {}),
    ...(status.reviewerTransport ? { reviewerTransport: status.reviewerTransport } : {}),
    ...(status.invocationMode ? { invocationMode: status.invocationMode } : {}),
    ...(status.enrollmentId ? { enrollmentId: status.enrollmentId } : {}),
    ...(Array.isArray(status.externalInvocations) ? { externalInvocations: status.externalInvocations } : {}),
  };
}

/** K-WAKE-R5-018: Invoke server-authorized recovery action for an external reviewer invocation. */
export async function submitExternalInvocationRecovery(
  view: WorkSessionViewState,
  invocationId: string,
  action: string,
  inspectionNote?: string,
): Promise<void> {
  const host = getFeedbackHost();
  if (!host.getApp() || !host.uiMutationsAllowed()) return;
  try {
    await callServerToolChecked({
      name: "reconcile_reviewer_invocation",
      arguments: {
        invocationId,
        action,
        ...(inspectionNote ? { inspectionNote } : {}),
      },
    });
    await reconcileReviewRouteStatus(view);
    view.notice = { tone: "info", message: `External invocation recovery (${action}) applied.` };
  } catch (error) {
    view.notice = {
      tone: "error",
      message: `External invocation recovery failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  host.scheduleRender();
}

/** Authoritative reconciliation probe. Never sends the original mutation. */
export async function reconcileReviewRouteStatus(
  view: WorkSessionViewState,
  expected?: "active" | "paused" | "disabled",
): Promise<boolean> {
  const host = getFeedbackHost();
  if (!host.getApp() || !host.uiMutationsAllowed()) return false;
  try {
    const result = await callServerToolChecked({
      name: "get_review_loop_status",
      arguments: { workSessionId: view.workSessionId },
    });
    const status = getStructuredContent<ReviewLoopStatus>(result);
    const confirmed = expected === "disabled"
      ? status?.configured === false
      : status?.configured !== false && (expected === undefined || status?.status === expected);
    if (status) applyReviewLoopStatus(view, status);
    return confirmed;
  } catch (error) {
    view.notice = {
      tone: "warning",
      message: `Review routing state could not be reconciled: ${error instanceof Error ? error.message : String(error)}`,
    };
    return false;
  }
}

export interface ReviewRouteMutation {
  name: "pause_review_loop" | "resume_review_loop" | "configure_review_loop";
  args: Record<string, unknown>;
  expected: "active" | "paused" | "disabled";
  successMessage: string;
  ambiguousMessage: string;
}

export async function submitReviewRouteMutation(view: WorkSessionViewState, mutation: ReviewRouteMutation): Promise<void> {
  const host = getFeedbackHost();
  if (!host.uiMutationsAllowed()) return;
  const workSessionId = view.workSessionId;
  routeUiStateBySession.set(workSessionId, "submitting");
  expectedBySession.set(workSessionId, mutation.expected);
  host.scheduleRender();
  try {
    const result = await callServerToolChecked({
      name: mutation.name,
      arguments: { workSessionId, ...mutation.args, clientMutationId: host.newClientMutationId() },
    });
    const receipt = getStructuredContent<ReviewLoopStatus>(result);
    if (receipt) applyReviewLoopStatus(view, receipt);
    routeUiStateBySession.set(workSessionId, "idle");
    expectedBySession.delete(workSessionId);
    // Never leave the prior projection alive after a successful control.
    view.reviewerActions = undefined;
    view.reviewerActionsStale = true;
    await host.hydrateWorkSessionSnapshot(view);
    view.notice = { tone: "info", message: mutation.successMessage };
  } catch (error) {
    if (error instanceof AmbiguousMutationError) {
      routeUiStateBySession.set(workSessionId, "outcome_unknown");
      const confirmed = await reconcileReviewRouteStatus(view, mutation.expected);
      if (confirmed) {
        routeUiStateBySession.set(workSessionId, "idle");
        expectedBySession.delete(workSessionId);
        view.reviewerActions = undefined;
        view.reviewerActionsStale = true;
        await host.hydrateWorkSessionSnapshot(view);
        view.notice = { tone: "info", message: mutation.successMessage };
      } else {
        view.notice = { tone: "warning", message: mutation.ambiguousMessage };
      }
    } else {
      routeUiStateBySession.set(workSessionId, "idle");
      expectedBySession.delete(workSessionId);
      view.notice = {
        tone: "error",
        message: `Could not update review routing: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  host.scheduleRender();
}

/** Manual retry of authoritative reconciliation from an outcome-unknown state. */
export async function reconcileReviewRoute(view: WorkSessionViewState): Promise<void> {
  const host = getFeedbackHost();
  if (!host.getApp() || !host.uiMutationsAllowed()) return;
  const workSessionId = view.workSessionId;
  routeUiStateBySession.set(workSessionId, "submitting");
  host.scheduleRender();
  const expected = expectedBySession.get(workSessionId);
  const confirmed = await reconcileReviewRouteStatus(view, expected);
  if (confirmed) {
    routeUiStateBySession.set(workSessionId, "idle");
    expectedBySession.delete(workSessionId);
    view.reviewerActions = undefined;
    view.reviewerActionsStale = true;
    await host.hydrateWorkSessionSnapshot(view);
    view.notice = { tone: "info", message: "Review routing state reconciled from authoritative status." };
  } else {
    routeUiStateBySession.set(workSessionId, "outcome_unknown");
    view.notice = {
      tone: "warning",
      message: "Review routing outcome is still not authoritative. Keep this control paused; refresh again before retrying.",
    };
  }
  host.scheduleRender();
}

export function clearReviewRouteState(workSessionId: string): void {
  routeUiStateBySession.delete(workSessionId);
  expectedBySession.delete(workSessionId);
}
