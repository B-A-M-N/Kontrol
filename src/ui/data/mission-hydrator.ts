/**
 * Mission packet hydration — loads the full inspect_supervised_work packet
 * into view.mission. Preserves exact MissionPacketView / missionLoading /
 * missionError semantics.
 */
import type { MissionPacketView, WorkSessionViewState } from "../session-view-types.js";
import { callServerToolChecked, getStructuredContent } from "../server-tool-call.js";
import { getHydrationHost } from "./hydration-host.js";

export async function refreshMission(view: WorkSessionViewState): Promise<void> {
  const host = getHydrationHost();
  if (!host.getApp()) return;
  try {
    const result = await callServerToolChecked({
      name: "inspect_supervised_work",
      arguments: { workSessionId: view.workSessionId },
    });
    const content = getStructuredContent<{ packet?: MissionPacketView }>(result);
    if (content?.packet?.mission) {
      view.mission = content.packet;
      view.missionLoading = false;
      view.missionError = undefined;
      host.scheduleRender();
    } else {
      view.missionLoading = false;
      view.missionError = "No supervision packet was returned.";
      host.scheduleRender();
    }
  } catch (error) {
    view.missionLoading = false;
    view.missionError = error instanceof Error ? error.message : String(error);
    host.scheduleRender();
  }
}
