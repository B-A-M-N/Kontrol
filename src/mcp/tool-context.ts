/**
 * Tool descriptor metadata: widget-kind gating and per-tool `_meta` assembly.
 *
 * Only deliberate renderer entry points (`show_workspace_ui`, `show_changes`,
 * `open_approval_center`, `activate_review_thread`, `reattach_review_thread`)
 * advertise the Workspace App renderer (`workspaceAppRenderToolDescriptorMeta`).
 * Routine execution and inspection tools (`bash`, `exec_command`, `poll_process`,
 * `read`, `write`, `edit`, etc.) return ordinary structured/text results (with
 * `approval_required` + `rendererAction: "open_approval_center"` when policy
 * asks) so hosts never try to mount a full App iframe on routine shell/poll calls.
 */
import type { ServerConfig, WidgetMode } from "../config.js";
import {
  workspaceAppCallableToolMeta,
  workspaceAppRenderToolMeta,
} from "../workspace-app-resource.js";

export type ToolWidgetKind =
  | "workspace"
  | "goal"
  | "read"
  | "write"
  | "edit"
  | "search"
  | "directory"
  | "shell"
  | "process_poll"
  | "show_changes";

interface ToolWidgetDescriptorMeta {
  _meta: Record<string, unknown>;
}

function shouldAttachCallableWidgetMeta(mode: WidgetMode, kind: ToolWidgetKind): boolean {
  switch (mode) {
    case "off":
      return false;
    case "changes":
      return kind === "show_changes";
    case "full":
      return true;
  }
}

export function toolWidgetDescriptorMeta(
  config: ServerConfig,
  kind: ToolWidgetKind,
): ToolWidgetDescriptorMeta {
  // Opening a workspace is a data/bootstrap operation. The dedicated
  // show_workspace_ui tool owns renderer selection for the workspace surface.
  if (kind === "workspace") return { _meta: {} };
  if (!shouldAttachCallableWidgetMeta(config.widgets, kind)) return { _meta: {} };

  return {
    _meta: workspaceAppCallableToolMeta(),
  };
}

/** Only deliberate renderer entry points advertise the Workspace App resource. */
export function workspaceAppRenderToolDescriptorMeta(): ToolWidgetDescriptorMeta {
  return { _meta: workspaceAppRenderToolMeta() };
}
