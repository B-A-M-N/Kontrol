/**
 * Tool descriptor metadata: widget-kind gating and per-tool `_meta` assembly.
 *
 * Deliberate renderer entry points (`show_workspace_ui`, `show_changes`,
 * `open_approval_center`, `activate_review_thread`, `reattach_review_thread`)
 * always advertise the Workspace App renderer (`workspaceAppRenderToolDescriptorMeta`).
 *
 * Policy-gated execution tools (`bash`, `exec_command`, `write_stdin`, `write`,
 * `edit`, `apply_patch`) advertise `workspaceAppConditionalApprovalMeta()` when
 * widgets are enabled and effective policy can produce `approval_required`
 * (`policyCanAsk(config.policy)`). This allows hosts to mount the Workspace App
 * directly on a blocked tool result and hydrate the actionable approval card by
 * `approvalId` without asking the model to make a second `open_approval_center`
 * call. Routine read-only inspection tools (`read`, `grep`, `glob`, `ls`,
 * `poll_process`) never advertise the Workspace App renderer.
 */
import type { ServerConfig, WidgetMode } from "../config.js";
import { policyCanAsk } from "../policy.js";
import {
  workspaceAppCallableToolMeta,
  workspaceAppConditionalApprovalMeta,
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

const POLICY_GATED_EXECUTION_KINDS = new Set<ToolWidgetKind>(["shell", "write", "edit"]);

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
  if (config.widgets !== "off" && POLICY_GATED_EXECUTION_KINDS.has(kind) && policyCanAsk(config.policy)) {
    return {
      _meta: workspaceAppConditionalApprovalMeta(),
    };
  }
  if (!shouldAttachCallableWidgetMeta(config.widgets, kind)) return { _meta: {} };

  return {
    _meta: workspaceAppCallableToolMeta(),
  };
}

/** Only deliberate renderer entry points advertise the Workspace App resource. */
export function workspaceAppRenderToolDescriptorMeta(): ToolWidgetDescriptorMeta {
  return { _meta: workspaceAppRenderToolMeta() };
}
