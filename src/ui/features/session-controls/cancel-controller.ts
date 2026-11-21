/**
 * Cancel work session controller: confirmation-gated cancellation with
 * clientMutationId idempotency and AmbiguousMutationError reconciliation.
 */
import { AmbiguousMutationError, callServerToolChecked, getStructuredContent } from "../../server-tool-call.js";
import { getFeedbackHost } from "../feedback-host.js";
import type { WorkSessionViewState } from "../../session-view-types.js";

export type CancelUiState = "idle" | "confirming" | "submitting" | "outcome_unknown";

const cancelStateBySession = new Map<string, CancelUiState>();

export function getCancelState(workSessionId: string): CancelUiState {
  return cancelStateBySession.get(workSessionId) ?? "idle";
}

export function requestCancelConfirmation(workSessionId: string): void {
  cancelStateBySession.set(workSessionId, "confirming");
  getFeedbackHost().scheduleRender();
}

export function abortCancelConfirmation(workSessionId: string): void {
  cancelStateBySession.set(workSessionId, "idle");
  getFeedbackHost().scheduleRender();
}

export async function submitCancelSession(view: WorkSessionViewState): Promise<void> {
  const host = getFeedbackHost();
  if (!host.uiMutationsAllowed()) return;
  const workSessionId = view.workSessionId;
  cancelStateBySession.set(workSessionId, "submitting");
  host.scheduleRender();
  try {
    const result = await callServerToolChecked({
      name: "cancel_work_session",
      arguments: { sessionId: workSessionId, clientMutationId: host.newClientMutationId() },
    });
    const receipt = getStructuredContent<{ status?: string }>(result);
    view.status = receipt?.status ?? view.status;
    cancelStateBySession.set(workSessionId, "idle");
    view.notice = {
      tone: "info",
      message: receipt?.status === "cancelling"
        ? "Cancellation requested; waiting for worker confirmation."
        : "Session cancelled.",
    };
  } catch (err) {
    if (err instanceof AmbiguousMutationError) {
      cancelStateBySession.set(workSessionId, "outcome_unknown");
      view.notice = { tone: "warning", message: "Cancel outcome is unknown after a connection interruption. Refresh session state before retrying." };
    } else {
      cancelStateBySession.set(workSessionId, "idle");
      view.notice = { tone: "error", message: `Could not cancel session: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  host.scheduleRender();
}
