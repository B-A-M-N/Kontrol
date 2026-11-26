import type { App } from "@modelcontextprotocol/ext-apps";

export type ToolName =
  | "open_workspace"
  | "show_workspace_ui"
  | "show_changes"
  | "acknowledge_changes"
  | "apply_patch"
  | "exec_command"
  | "write_stdin"
  | "read"
  | "write"
  | "edit"
  | "grep"
  | "glob"
  | "ls"
  | "bash"
  | "poll_process"
  | "submit_for_review"
  | "submit_to_coding_agent"
  | "activate_review_thread"
  | "reattach_review_thread"
  | "open_approval_center"
  | "list_peer_status"
  | "ingress_management"
  | "list_participants"
  | "inspect_participant"
  | "approve_participant_enrollment"
  | "grant_participant_capabilities"
  | "revoke_participant";

export type HostContext = NonNullable<ReturnType<App["getHostContext"]>>;

export type PatchOperation = "add" | "update" | "delete" | "move";

export interface AgentToolEvent {
  tool: string;
  path?: string;
  summary?: string;
  success: boolean;
  createdAt: string;
}

export interface ToolResultCard {
  tool: ToolName;
  workspaceId?: string;
  path?: string;
  root?: string;
  status?: string;
  runId?: string;
  reviewThreadId?: string;
  workSessionId?: string;
  output?: string;
  agentStatus?: string;
  toolEvents?: AgentToolEvent[];
  summary?: Record<string, unknown>;
  files?: Array<{
    path?: string;
    previousPath?: string;
    operation?: PatchOperation;
    type?: string;
    additions?: number;
    removals?: number;
  }>;
  payload?: ToolPayload;
  agentsFiles?: Array<{
    path?: string;
    content?: string;
  }>;
  availableAgentsFiles?: Array<{
    path?: string;
  }>;
  skills?: Array<{
    name?: string;
    description?: string;
    path?: string;
  }>;
  skillDiagnostics?: unknown[];
  instruction?: string;
}

export interface ToolContent {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface ToolPayload {
  content?: ToolContent[];
  diff?: string;
  patch?: string;
}

export function isToolName(value: unknown): value is ToolName {
  return (
    value === "open_workspace" ||
    value === "show_workspace_ui" ||
    value === "show_changes" ||
    value === "acknowledge_changes" ||
    value === "apply_patch" ||
    value === "exec_command" ||
    value === "write_stdin" ||
    value === "read" ||
    value === "write" ||
    value === "edit" ||
    value === "grep" ||
    value === "glob" ||
    value === "ls" ||
    value === "bash" ||
    value === "poll_process" ||
    value === "submit_for_review" ||
    value === "submit_to_coding_agent" ||
    value === "activate_review_thread" ||
    value === "reattach_review_thread" ||
    value === "open_approval_center" ||
    value === "list_peer_status" ||
    value === "ingress_management" ||
    value === "list_participants" ||
    value === "inspect_participant" ||
    value === "approve_participant_enrollment" ||
    value === "grant_participant_capabilities" ||
    value === "revoke_participant"
  );
}

export function isReadTool(tool: ToolName): boolean {
  return tool === "read";
}

export function isWriteTool(tool: ToolName): boolean {
  return tool === "write";
}

export function isEditTool(tool: ToolName): boolean {
  return tool === "edit";
}

export function isPatchTool(tool: ToolName): boolean {
  return tool === "apply_patch";
}

export function isSearchTool(tool: ToolName): boolean {
  return tool === "grep" || tool === "glob";
}

export function isShellTool(tool: ToolName): boolean {
  return tool === "bash" || tool === "poll_process" || tool === "exec_command" || tool === "write_stdin";
}

export function isReviewTool(tool: ToolName): boolean {
  return tool === "show_changes" || tool === "acknowledge_changes" || tool === "submit_for_review";
}

export function isToolResultCard(value: unknown): value is Omit<ToolResultCard, "tool"> {
  return Boolean(value && typeof value === "object");
}

/** A card produced by submit_to_coding_agent — represents a dispatched CLI run. */
export function isAgentRunCard(value: unknown): value is ToolResultCard {
  return isToolResultCard(value) && (value as ToolResultCard).tool === "submit_to_coding_agent";
}

export function payloadText(payload: ToolPayload | undefined): string {
  return (
    payload?.content
      ?.map((item) => {
        if (item.type === "text") return item.text ?? "";
        return `[${item.mimeType ?? "image"} image payload]`;
      })
      .filter(Boolean)
      .join("\n\n") ?? ""
  );
}

export function summaryNumber(
  summary: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = summary?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function isExpandableCard(card: ToolResultCard): boolean {
  if (card.tool === "open_workspace") {
    return (
      Number(card.summary?.agentsFiles ?? 0) > 0 ||
      Number(card.summary?.skills ?? 0) > 0 ||
      Number(card.summary?.skillDiagnostics ?? 0) > 0 ||
      Boolean(card.agentsFiles?.length) ||
      Boolean(card.availableAgentsFiles?.length) ||
      Boolean(card.skills?.length) ||
      Boolean(card.skillDiagnostics?.length)
    );
  }

  if (isReviewTool(card.tool)) return Boolean(card.files?.length || card.payload?.patch);
  if (isPatchTool(card.tool)) return Boolean(card.payload?.patch);

  return Boolean(card.payload);
}
