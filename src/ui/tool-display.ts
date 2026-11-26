/**
 * Tool-card display mapping (icon/title/label/tone) and plain-text payload
 * fallbacks. Extracted verbatim from ui/workspace-app.tsx (P1.4).
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
  isReviewTool,
  isSearchTool,
  isShellTool,
  isToolName,
  type PatchOperation,
  type ToolName,
  type ToolResultCard,
} from "./card-types.js";
import { getPatchDisplayParts } from "./patch-display.js";
import {
  agentIcon,
  editIcon,
  fileIcon,
  filePlusIcon,
  filesIcon,
  folderIcon,
  listIcon,
  reviewIcon,
  searchIcon,
  terminalIcon,
} from "./ui-dom.js";

export interface ToolDisplay {
  icon: string;
  title: string;
  label: string;
  tone: string;
}

export function workspacePayloadText(card: ToolResultCard): string {
  if (card.tool === "list_peer_status") return peerStatusPayloadText(card.summary);
  const agentsFiles = card.agentsFiles ?? [];
  const availableAgentsFiles = card.availableAgentsFiles ?? [];
  const skills = card.skills ?? [];
  const lines = [
    card.workspaceId ? `Workspace: ${card.workspaceId}` : undefined,
    card.root ? `Root: ${card.root}` : undefined,
    skills.length > 0
      ? `Skills: ${skills.map((skill) => skill.name ?? skill.path ?? "unnamed").join(", ")}`
      : "Skills: none",
    availableAgentsFiles.length > 0
      ? `Nested instructions: ${availableAgentsFiles.map((file) => file.path ?? "unknown").join(", ")}`
      : undefined,
    agentsFiles.length > 0
      ? `\n${formatAgentsFilesForPayload(agentsFiles)}`
      : "\nAGENTS.md: none loaded",
  ].filter((line): line is string => typeof line === "string");
  return lines.join("\n");
}

export function formatAgentsFilesForPayload(
  agentsFiles: NonNullable<ToolResultCard["agentsFiles"]>,
): string {
  return agentsFiles
    .map((file) => {
      const path = file.path ?? "AGENTS.md";
      const content = file.content?.trim();
      return content ? `${path}\n\n${content}` : `${path}\n\nNo content loaded.`;
    })
    .join("\n\n");
}

/** Compact honest summary for list_peer_status cards (consumer-only). */
function peerStatusPayloadText(summary: Record<string, unknown> | undefined): string {
  const data = (summary ?? {}) as {
    peer?: { enabled?: boolean; bindHost?: string; port?: number };
    peers?: Array<{ id?: string; capabilities?: string[] }>;
    jobs?: Array<{ status?: string; displayHint?: string; actorClass?: string }>;
    counts?: Record<string, number>;
  };
  const peer = data.peer ?? {};
  const lines = [
    `Peer listener: ${peer.enabled ? "enabled" : "disabled"}${peer.bindHost ? ` @ ${peer.bindHost}:${peer.port ?? "?"}` : ""}`,
    `Peers: ${(data.peers ?? []).map((entry) => `${entry.id ?? "?"} (${entry.capabilities?.length ?? 0} capabilities)`).join(", ") || "none"}`,
  ];
  const byStatus = new Map<string, string[]>();
  for (const job of data.jobs ?? []) {
    if (job.status === undefined) continue;
    const bucket = byStatus.get(job.status) ?? [];
    bucket.push(job.displayHint ?? job.actorClass ?? "");
    byStatus.set(job.status, bucket);
  }
  for (const [status, hints] of byStatus) {
    lines.push(`${status} x${hints.length}${hints[0] ? ` — ${hints[0]}` : ""}`);
  }
  if (byStatus.size === 0) lines.push("Jobs: none");
  return lines.join("\n");
}

export function getPatchToolDisplay(card: ToolResultCard, label: string): ToolDisplay {
  const display = getPatchDisplayParts(card);
  return {
    icon: patchIcon(display.iconOperation),
    title: display.title,
    label,
    tone: display.tone,
  };
}

export function patchIcon(operation: PatchOperation | undefined): string {
  if (operation === "add") return filePlusIcon();
  if (operation === "delete") return fileIcon();
  if (operation === "move") return filesIcon();
  return editIcon();
}

export function getToolDisplay(card: ToolResultCard): ToolDisplay {
  const label = getToolLabel(card);
  switch (card.tool) {
    case "open_workspace":
    case "show_workspace_ui":
      return { icon: folderIcon(), title: "Workspace", label, tone: "workspace" };
    case "read":
      return { icon: fileIcon(), title: "Read File", label, tone: "read" };
    case "write":
      return { icon: filePlusIcon(), title: "Write File", label, tone: "write" };
    case "edit":
      return { icon: editIcon(), title: "Edit File", label, tone: "edit" };
    case "apply_patch":
      return getPatchToolDisplay(card, label);
    case "grep":
      return { icon: searchIcon(), title: "Grep", label, tone: "search" };
    case "glob":
      return { icon: filesIcon(), title: "Glob", label, tone: "search" };
    case "ls":
      return { icon: listIcon(), title: "List Directory", label, tone: "directory" };
    case "bash":
      return { icon: terminalIcon(), title: "Bash", label, tone: "shell" };
    case "poll_process":
      return { icon: terminalIcon(), title: "Process Session", label, tone: "shell" };
    case "exec_command":
      return { icon: terminalIcon(), title: "Exec Command", label, tone: "shell" };
    case "write_stdin":
      return { icon: terminalIcon(), title: "Process Session", label, tone: "shell" };
    case "show_changes":
      return { icon: reviewIcon(), title: "Show Changes", label, tone: "review" };
    case "acknowledge_changes":
      return { icon: reviewIcon(), title: "Acknowledge Changes", label, tone: "review" };
    case "submit_for_review":
      return { icon: reviewIcon(), title: "Review Submission", label, tone: "review" };
    case "activate_review_thread":
      return { icon: reviewIcon(), title: "Activate Review Thread", label, tone: "review" };
    case "reattach_review_thread":
      return { icon: reviewIcon(), title: "Reattach Review Thread", label, tone: "review" };
    case "submit_to_coding_agent":
      return { icon: agentIcon(), title: "Coding Agent", label, tone: "agent" };
    case "open_approval_center":
      return { icon: reviewIcon(), title: "Approval Center", label, tone: "agent" };
    case "list_peer_status":
      return { icon: agentIcon(), title: "Peer Status", label, tone: "agent" };
    case "ingress_management":
      return { icon: agentIcon(), title: "Ingress Management", label, tone: "agent" };
    case "list_participants":
    case "inspect_participant":
    case "approve_participant_enrollment":
    case "grant_participant_capabilities":
    case "revoke_participant":
      return { icon: agentIcon(), title: "Federated Participants", label, tone: "agent" };
  }
}

export function getToolLabel(card: ToolResultCard): string {
  if (card.tool === "acknowledge_changes") {
    return card.summary?.acknowledged === true ? "Acknowledged displayed snapshot" : "Acknowledgement rejected";
  }
  if (isShellTool(card.tool)) {
    return String(card.summary?.command ?? card.summary?.sessionId ?? card.path ?? card.tool);
  }
  if (isReviewTool(card.tool)) {
    const count = Number(card.summary?.files ?? card.files?.length ?? 0);
    return count === 0 ? "No changes since last review" : `${count} changed ${count === 1 ? "file" : "files"}`;
  }
  if (card.path) return card.path;
  if (card.root) return card.root;
  if (isSearchTool(card.tool)) {
    return String(card.summary?.pattern ?? card.tool);
  }
  return card.tool;
}

export function toolNameFromMeta(result: CallToolResult): ToolName | undefined {
  const meta = result._meta as Record<string, unknown> | undefined;
  const tool = meta?.tool;
  return isToolName(tool) ? tool : undefined;
}

/**
 * Resolve a card's tool discriminator through the result envelope.
 *
 * `_meta.tool` is the preferred host-provided discriminator, but it is not
 * guaranteed to survive every connector. Structured content and the card
 * envelope are independent, schema-checked fallbacks; unrelated objects are
 * never rendered as a tool card merely because they are present.
 */
export function toolNameFromResult(
  result: CallToolResult,
  structuredContent: unknown,
  card?: { tool?: unknown },
): ToolName | undefined {
  return toolNameFromMeta(result)
    ?? (isToolName((structuredContent as { tool?: unknown } | undefined)?.tool)
      ? (structuredContent as { tool: ToolName }).tool
      : undefined)
    ?? (isToolName(card?.tool) ? card.tool : undefined);
}
