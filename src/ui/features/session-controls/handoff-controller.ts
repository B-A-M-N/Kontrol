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

/** Called when a durable transfer reaches a settled state. */
export function clearHandoffSessionState(workSessionId: string): void {
  handoffStateBySession.delete(workSessionId);
}

export function openHandoffPanel(workSessionId: string): void {
  handoffStateBySession.set(workSessionId, "open");
  getFeedbackHost().scheduleRender();
}

export function closeHandoffPanel(workSessionId: string): void {
  handoffStateBySession.set(workSessionId, "idle");
  getFeedbackHost().scheduleRender();
}

export interface DispatchableAgent {
  name: string;
  role: string;
  alive: boolean;
  healthy: boolean;
  dispatchable: boolean;
  probeNote?: string;
}

/**
 * Reuse the same authoritative data source as the main Send surface. Only
 * currently dispatchable role=agent peers are offered; the server still
 * performs the authoritative health check at submit time because availability
 * can change between render and click. No silent fallback destination.
 */
export async function discoverDispatchableAgents(): Promise<DispatchableAgent[]> {
  const result = await callServerToolChecked({ name: "discover_agents", arguments: {} });
  const agents = getStructuredContent<{ agents?: DispatchableAgent[] }>(result)?.agents;
  if (!Array.isArray(agents)) throw new Error("Agent discovery returned no authoritative registered-agent list.");
  return agents.filter((agent) => agent.role === "agent" && agent.dispatchable);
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
    view.reviewerActions = undefined;
    view.reviewerActionsStale = true;
    await host.hydrateWorkSessionSnapshot(view);
    view.notice = {
      tone: "info",
      message: receipt?.status === "unchanged"
        ? `Session is already assigned to ${toAgent}.`
        : receipt?.transferId
          ? `Handoff to ${receipt.toAgent ?? toAgent} requested. Transfer ${receipt.transferId} completes when the next continuation is dispatched and the destination accepts it.`
          : `Handoff to ${receipt?.toAgent ?? toAgent} requested.`,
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

/**
 * Authoritative recovery for an ambiguous handoff request. The durable
 * transfer projection is the proof of what was recorded; never resend the
 * mutation. A present transfer confirms the request; absence means no
 * authoritative proof, so the unknown state is retained.
 */
export async function reconcileHandoffSession(view: WorkSessionViewState): Promise<void> {
  const host = getFeedbackHost();
  if (!host.getApp() || !host.uiMutationsAllowed()) return;
  const workSessionId = view.workSessionId;
  handoffStateBySession.set(workSessionId, "submitting");
  host.scheduleRender();
  try {
    await host.hydrateWorkSessionSnapshot(view);
    if (view.handoffTransfer) {
      handoffStateBySession.set(workSessionId, "idle");
      view.notice = {
        tone: "info",
        message: `Authoritative transfer ${view.handoffTransfer.transferId} to ${view.handoffTransfer.toAgent} is ${view.handoffTransfer.state}.`,
      };
    } else {
      handoffStateBySession.set(workSessionId, "outcome_unknown");
      view.notice = {
        tone: "warning",
        message: "No durable handoff transfer is confirmed. Keep this control paused and refresh again before retrying.",
      };
    }
  } catch (error) {
    handoffStateBySession.set(workSessionId, "outcome_unknown");
    view.notice = {
      tone: "warning",
      message: `Handoff state refresh failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  host.scheduleRender();
}
