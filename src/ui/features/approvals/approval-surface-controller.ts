/**
 * Bounded conditional-approval surface controller for Workspace App.
 *
 * Extracted from `src/ui/workspace-app.tsx` so `ApprovalRequired` ingestion,
 * immediate hydration/mounting on policy-gated execution results, and minimal
 * nonintrusive rendering of ordinary successful executions belong to the
 * approvals subsystem rather than ad-hoc branches in the Workspace App root.
 */
import type { ToolName, ToolResultCard } from "../../card-types.js";
import { approvalCenterId } from "../../approval-center.js";
import { ensureWorkSessionView, mergePendingApproval } from "../../session-views.js";

const CONDITIONAL_APPROVAL_EXECUTION_TOOLS = new Set<ToolName>([
  "bash",
  "exec_command",
  "write_stdin",
  "write",
  "edit",
  "apply_patch",
]);

export function isConditionalApprovalExecutionTool(tool: ToolName): boolean {
  return CONDITIONAL_APPROVAL_EXECUTION_TOOLS.has(tool);
}

/**
 * Ordinary successful executions of policy-gated tools (`bash`, `write`, `edit`,
 * etc.) advertise conditional-approval renderer metadata so the host can mount
 * the approval surface when blocked, while staying minimal/nonintrusive when
 * the command succeeds without requiring approval.
 */
export function isMinimalConditionalExecutionCard(card: ToolResultCard): boolean {
  return isConditionalApprovalExecutionTool(card.tool)
    && card.status !== "approval_required"
    && card.status !== "denied"
    && card.status !== "error"
    && card.summary?.running !== true;
}

export interface ApprovalRequiredMountHost {
  surfaceNewDirectApproval(workspaceId: string, approvalId: string): void;
  rehydrateWorkspaceApprovals(workspaceId: string): void;
  getSelectedWorkSessionId(): string | null;
}

/**
 * Ingest an `approval_required` tool result directly into the workspace's
 * approval center and start authoritative rehydration. Returns `{ mountedDirectApproval: true }`
 * when the approval center is active so the host renders the actionable approval
 * card immediately instead of falling through to a duplicate generic tool card.
 */
export function handleApprovalRequiredToolResult(
  tool: ToolName,
  structured: Partial<ToolResultCard>,
  workspaceId: string | undefined,
  host: ApprovalRequiredMountHost,
): { handled: boolean; mountedDirectApproval: boolean } {
  if (structured.status !== "approval_required" || !workspaceId) {
    return { handled: false, mountedDirectApproval: false };
  }
  const approvalId = (structured as { approvalId?: string }).approvalId;
  if (typeof approvalId !== "string" || approvalId.length === 0) {
    return { handled: false, mountedDirectApproval: false };
  }
  const centerId = approvalCenterId(workspaceId);
  const center = ensureWorkSessionView(centerId, workspaceId, "");
  mergePendingApproval(center, {
    approvalId,
    workspaceId,
    workspaceSessionId: workspaceId,
    kind: (structured as { kind?: string }).kind,
    title: (structured as { title?: string }).title,
    tool,
    path: structured.path,
    command: (structured as { command?: string }).command,
    origin: "direct_mcp",
  }, workspaceId);
  host.surfaceNewDirectApproval(workspaceId, approvalId);
  host.rehydrateWorkspaceApprovals(workspaceId);
  return {
    handled: true,
    mountedDirectApproval: host.getSelectedWorkSessionId() === centerId,
  };
}
