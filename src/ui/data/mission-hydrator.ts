/**
 * Mission packet hydration — loads the inspect_supervised_work packet and its
 * authoritative per-action capability projection into view.mission /
 * view.missionCapabilities.
 *
 * Strictly separates:
 * - mission exists
 * - mission packet is readable (canInspect)
 * - verification / continuation / approval are callable on the current connection
 * - transient transport failures (preserve already-loaded read-only packet while
 *   keeping mutation controls conservatively disabled) vs genuine authorization /
 *   capability / not-found errors.
 * - stale asynchronous responses across session switches or connection refreshes.
 */
import type { MissionPacketView, WorkSessionViewState } from "../session-view-types.js";
import { callServerToolChecked, getStructuredContent } from "../server-tool-call.js";
import { getHydrationHost } from "./hydration-host.js";

const UNKNOWN_TOOL_PATTERN = /\b(unknown tool|method not found)\b/i;
const UNAUTHORIZED_PATTERN = /\b(forbidden|unauthorized|not authorized|outside this connection's capability profile|requires a different role)\b/i;
const UNAVAILABLE_CAPABILITY_PATTERN = /\b(mission_surface_incomplete|mission_surface_unacknowledged|mission_surface_stale|mission_surface_unavailable|not available)\b/i;
const NOT_FOUND_PATTERN = /\b(session not found|not found)\b/i;

export type MissionHydrationErrorKind =
  | "unknown_tool"
  | "unauthorized"
  | "unavailable_capability"
  | "not_found"
  | "transport";

export function classifyMissionHydrationError(message: string): MissionHydrationErrorKind {
  if (UNKNOWN_TOOL_PATTERN.test(message)) return "unknown_tool";
  if (UNAUTHORIZED_PATTERN.test(message)) return "unauthorized";
  if (UNAVAILABLE_CAPABILITY_PATTERN.test(message)) return "unavailable_capability";
  if (NOT_FOUND_PATTERN.test(message)) return "not_found";
  return "transport";
}

/**
 * Invalidate stale mission mutation capabilities on connection change,
 * catalog change, or reconnect so unavailable controls never remain active.
 */
export function invalidateMissionCapabilities(
  view: WorkSessionViewState,
  reason = "Connection changed; refreshing authoritative mission capabilities.",
): void {
  view.missionRefreshSeq = (view.missionRefreshSeq ?? 0) + 1;
  if (view.missionCapabilities) {
    view.missionCapabilities = {
      ...view.missionCapabilities,
      canVerify: false,
      canContinue: false,
      canApprove: false,
      canPauseSupervisor: false,
      canResumeSupervisor: false,
      canRedriveSupervisor: false,
      reason,
    };
  }
  view.missionControlsAvailable = false;
  view.missionControlsUnavailableReason = reason;
}

export async function refreshMission(view: WorkSessionViewState): Promise<void> {
  const host = getHydrationHost();
  if (!host.getApp()) return;
  const requestSeq = (view.missionRefreshSeq ?? 0) + 1;
  view.missionRefreshSeq = requestSeq;
  const targetSessionId = view.workSessionId;

  try {
    const result = await callServerToolChecked({
      name: "inspect_supervised_work",
      arguments: { workSessionId: targetSessionId },
    });
    // Drop stale async response if a newer refresh, reconnect invalidation,
    // or session switch superseded this request.
    if (view.missionRefreshSeq !== requestSeq || view.workSessionId !== targetSessionId) return;

    const content = getStructuredContent<{
      packet?: MissionPacketView;
      capabilities?: WorkSessionViewState["missionCapabilities"];
    }>(result);
    if (content?.packet?.mission) {
      // Never assume successful inspection proves verify/continue/approve are
      // available; require explicit authoritative capabilities from the server.
      const capabilities: NonNullable<WorkSessionViewState["missionCapabilities"]> = content.capabilities ?? {
        missionExists: true,
        canInspect: true,
        canVerify: false,
        canContinue: false,
        canApprove: false,
        canPauseSupervisor: false,
        canResumeSupervisor: false,
        canRedriveSupervisor: false,
        reason: "This connection confirmed mission inspection only; verification, continuation, and approval capabilities are not confirmed.",
      };
      view.mission = content.packet;
      view.missionCapabilities = capabilities;
      view.missionControlsAvailable = Boolean(
        capabilities.canVerify || capabilities.canContinue || capabilities.canApprove,
      );
      view.missionControlsUnavailableReason = view.missionControlsAvailable
        ? undefined
        : (capabilities.reason ?? "Mission controls are unavailable on this connection surface.");
      view.missionLoading = false;
      view.missionError = undefined;
      view.missionErrorKind = undefined;
      host.scheduleRender();
    } else {
      view.mission = undefined;
      view.missionCapabilities = {
        missionExists: false,
        canInspect: false,
        canVerify: false,
        canContinue: false,
        canApprove: false,
        reason: "No supervision packet was returned.",
      };
      view.missionControlsAvailable = false;
      view.missionControlsUnavailableReason = "No supervision packet was returned.";
      view.missionLoading = false;
      view.missionError = "No supervision packet was returned.";
      view.missionErrorKind = "not_found";
      host.scheduleRender();
    }
  } catch (error) {
    if (view.missionRefreshSeq !== requestSeq || view.workSessionId !== targetSessionId) return;
    const message = error instanceof Error ? error.message : String(error);
    const kind = classifyMissionHydrationError(message);
    view.missionLoading = false;
    view.missionError = message;
    view.missionErrorKind = kind;

    if (kind === "transport") {
      // Transient transport failure: preserve already-loaded read-only packet
      // visibility while keeping mutation controls conservatively disabled until
      // the connection refreshes authoritative capabilities.
      if (view.missionCapabilities) {
        view.missionCapabilities = {
          ...view.missionCapabilities,
          canVerify: false,
          canContinue: false,
          canApprove: false,
          canPauseSupervisor: false,
          canResumeSupervisor: false,
          canRedriveSupervisor: false,
          reason: `Transient transport error (${message}); refresh to reconfirm mission controls.`,
        };
      }
      view.missionControlsAvailable = false;
      view.missionControlsUnavailableReason = undefined;
    } else if (kind === "not_found") {
      view.mission = undefined;
      view.missionCapabilities = {
        missionExists: false,
        canInspect: false,
        canVerify: false,
        canContinue: false,
        canApprove: false,
        reason: message,
      };
      view.missionControlsAvailable = false;
      view.missionControlsUnavailableReason = undefined;
    } else {
      // unknown_tool, unauthorized, unavailable_capability: fail closed and
      // clear any stale mission panel state.
      view.mission = undefined;
      view.missionCapabilities = {
        missionExists: true,
        canInspect: false,
        canVerify: false,
        canContinue: false,
        canApprove: false,
        reason: message,
      };
      view.missionControlsAvailable = false;
      view.missionControlsUnavailableReason = `Mission controls are unavailable on this connection surface (${message}). Open a full-surface reviewer connection to inspect, verify, continue, or approve this mission.`;
    }
    host.scheduleRender();
  }
}
