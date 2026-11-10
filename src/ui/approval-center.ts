export const APPROVAL_CENTER_PREFIX = "__approval_center__:";
// P0.4: the approval center is workspace-scoped. One global pseudo-session
// would let workspace A's direct approvals render under workspace B after a
// reconnect re-tagged the shared view's workspaceSessionId.
export function approvalCenterId(workspaceId: string | null | undefined): string {
  return `${APPROVAL_CENTER_PREFIX}${workspaceId ?? ""}`;
}
export function isApprovalCenterId(workSessionId: string | null | undefined): boolean {
  return typeof workSessionId === "string" && workSessionId.startsWith(APPROVAL_CENTER_PREFIX);
}

/**
 * The single selection-validity rule shared by hydration, rendering, and
 * navigation. A selection belongs to a workspace when it is one of that
 * workspace's own approval centers; any other pseudo-session, another
 * workspace's view, or a missing selection does not. Centralizing this
 * predicate is what keeps asynchronous hydration (B.1/B.6) from needing its
 * own copy of the rule and silently dropping a live approval-center
 * selection.
 */
export function isSelectionValidForWorkspace(
  workSessionId: string | null | undefined,
  workspaceId: string | null | undefined,
): boolean {
  if (!workSessionId) return false;
  if (isApprovalCenterId(workSessionId)) return workSessionId === approvalCenterId(workspaceId);
  return true;
}
