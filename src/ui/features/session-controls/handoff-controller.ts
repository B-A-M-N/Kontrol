/**
 * Handoff work session controller: agent selection, reason capture,
 * durable transfer state progression, and AmbiguousMutationError reconciliation.
 */
import { AmbiguousMutationError, callServerToolChecked, getStructuredContent } from "../../server-tool-call.js";
import { getFeedbackHost } from "../feedback-host.js";
import type { WorkSessionViewState } from "../../session-view-types.js";

export type HandoffUiState = "idle" | "open" | "submitting" | "outcome_unknown";

const handoffStateBySession = new Map<string, HandoffUiState>();

export function getHandoffState(workSessionId: string): HandoffUiState {
  return handoffStateBySession.get(workSessionId) ?? "idle";
}

export function openHandoffPanel(workSessionId: string): void {
  handoffStateBySession.set(workSessionId, "open");
  getFeedbackHost().scheduleRender();
}

export function closeHandoffPanel(workSessionId: string): void {
  handoffStateBySession.set(workSessionId, "idle");
  getFeedbackHost().scheduleRender();
}

export async function submitHandoffSession(
  view: WorkSessionViewState,
  toAgent: string,
  reason: string | undefined,
): Promise<void> {
  const host = getFeedbackHost();
  if (!host.uiMutationsAllowed()) return;
  const workSessionId = view.workSessionId;
  handoffStateBySession.set(workSessionId, "submitting");
  host.scheduleRender();
  try {
    const result = await callServerToolChecked({
      name: "handoff_work_session",
      arguments: {
        sessionId: workSessionId,
        toAgent,
        reason: reason?.trim() || undefined,
        clientMutationId: host.newClientMutationId(),
      },
    });
    const receipt = getStructuredContent<{ status?: string; toAgent?: string; transferId?: string }>(result);
    handoffStateBySession.set(workSessionId, "idle");
    view.notice = {
      tone: "info",
      message: receipt?.status === "unchanged"
        ? `Session is already assigned to ${toAgent}.`
        : receipt?.transferId
          ? `Transfer ${receipt.transferId} requested to ${receipt.toAgent ?? toAgent}. Source worker is being quiesced; handoff completes when destination accepts.`
          : `Handoff to ${receipt?.toAgent ?? toAgent} recorded.`,
    };
  } catch (err) {
    if (err instanceof AmbiguousMutationError) {
      handoffStateBySession.set(workSessionId, "outcome_unknown");
      view.notice = { tone: "warning", message: "Handoff outcome is unknown after a connection interruption. Refresh session state before retrying." };
    } else {
      handoffStateBySession.set(workSessionId, "idle");
      view.notice = { tone: "error", message: `Could not hand off session: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  host.scheduleRender();
}
