/**
 * Authoritative policy-approval hydration and generation-fenced reconciliation.
 * Extracted mechanically from src/ui/session-hydration.ts preserving exact
 * deletion fencing, workspace-switch fencing, and recovery-state semantics.
 */
import { approvalCenterId, isApprovalCenterId } from "../approval-center.js";
import {
  approvalGenerationOf,
  ensureWorkSessionView,
  mergePendingApproval,
  workSessionViews,
} from "../session-views.js";
import type { PendingApprovalRecord } from "../session-view-types.js";
import { callServerToolChecked, getStructuredContent } from "../server-tool-call.js";
import { getHydrationHost } from "./hydration-host.js";

export function reconcileAuthoritativeApprovals(
  pending: PendingApprovalRecord[],
  serverApprovalIds: Set<string>,
  workspaceId: string,
  options: { allowDeletions: boolean } = { allowDeletions: true },
): void {
  const host = getHydrationHost();
  const center = workSessionViews.get(approvalCenterId(workspaceId));
  if (center) {
    for (const approvalId of [...center.policyApprovals.keys()]) {
      if (!serverApprovalIds.has(approvalId)) {
        if (!options.allowDeletions) continue;
        center.policyApprovals.delete(approvalId);
        // An approval the server no longer lists can never be "new" again;
        // drop its attention-delivery record so the set cannot grow unboundedly.
        host.approvalAttentionDelivered.delete(approvalId);
      }
    }
    center.pendingApprovalCount = center.policyApprovals.size;
  }
  for (const view of workSessionViews.values()) {
    if (isApprovalCenterId(view.workSessionId) && view !== center) continue;
    if (view.workspaceSessionId !== workspaceId) continue;
    let changed = false;
    for (const approvalId of [...view.policyApprovals.keys()]) {
      if (!serverApprovalIds.has(approvalId)) {
        if (!options.allowDeletions) continue;
        view.policyApprovals.delete(approvalId);
        changed = true;
      }
    }
    if (changed) view.pendingApprovalCount = view.policyApprovals.size;
    view.pendingApprovalCount = Math.max(view.pendingApprovalCount, pending.filter(
      (approval) => approval.workSessionId === view.workSessionId,
    ).length);
  }
}

/**
 * Merge one authoritative pending-approval listing into the workspace's
 * views: drop rows the server no longer lists (only when allowDeletions is
 * true), then merge each row into its owning work-session view or the
 * workspace approval center.
 */
export function mergeAuthoritativeApprovals(
  pending: PendingApprovalRecord[],
  workspaceId: string,
  options: { allowDeletions: boolean } = { allowDeletions: true },
): void {
  const serverApprovalIds = new Set(pending.map((approval) => approval.approvalId));
  reconcileAuthoritativeApprovals(pending, serverApprovalIds, workspaceId, options);
  for (const approval of pending) {
    const target = approval.workSessionId
      ? ensureWorkSessionView(approval.workSessionId, approval.workspaceSessionId ?? workspaceId, "")
      : ensureWorkSessionView(approvalCenterId(workspaceId), workspaceId, "");
    mergePendingApproval(target, approval, workspaceId);
  }
}

export function clearApprovalRecoveryUnavailable(workspaceId: string): void {
  for (const view of workSessionViews.values()) {
    if (view.workspaceSessionId !== workspaceId) continue;
    for (const approval of view.policyApprovals.values()) {
      approval.approvalRecoveryUnavailable = false;
      approval.recoveryError = undefined;
    }
  }
}

export function markApprovalRecoveryUnavailable(workspaceId: string, message: string): void {
  for (const view of workSessionViews.values()) {
    if (view.workspaceSessionId !== workspaceId) continue;
    for (const approval of view.policyApprovals.values()) {
      if (!approval.options?.length) {
        approval.approvalRecoveryUnavailable = true;
        approval.recoveryError = message;
      }
    }
  }
}

export async function rehydrateWorkspaceApprovals(workspaceId: string): Promise<void> {
  const host = getHydrationHost();
  if (!host.getApp() || host.getActiveWorkspaceId() !== workspaceId) return;
  const generationAtRequest = approvalGenerationOf(workspaceId);
  host.setApprovalRecoveryState("recovering");
  host.scheduleRender();
  try {
    const approvalResult = await callServerToolChecked({
      name: "list_pending_approvals",
      arguments: { workspaceId },
    });
    if (!host.getApp() || host.getActiveWorkspaceId() !== workspaceId) return;
    const pending = getStructuredContent<{ approvals?: PendingApprovalRecord[] }>(approvalResult)?.approvals ?? [];
    // The listing is stale when a local approval change happened while it was
    // in flight: it may still merge newer rows, but it may not erase them.
    const allowDeletions = approvalGenerationOf(workspaceId) === generationAtRequest;
    mergeAuthoritativeApprovals(pending, workspaceId, { allowDeletions });
    clearApprovalRecoveryUnavailable(workspaceId);
    host.setApprovalRecoveryState("healthy");
    host.scheduleRender();
  } catch (approvalError) {
    // A delayed failure belongs to the workspace that requested it. Branding
    // the workspace the reviewer switched to would hide the real state.
    if (!host.getApp() || host.getActiveWorkspaceId() !== workspaceId) return;
    const message = approvalError instanceof Error ? approvalError.message : String(approvalError);
    markApprovalRecoveryUnavailable(workspaceId, message);
    host.setApprovalRecoveryState(/forbidden|reviewer authority|requires reviewer/i.test(message)
      ? "forbidden"
      : host.connected()
        ? "degraded"
        : "disconnected");
    host.scheduleRender();
  }
}
