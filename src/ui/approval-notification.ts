/**
 * Shared pending-approval notification (P0.3 / Phase B.2).
 *
 * A direct MCP approval must be discoverable on EVERY current Kontrol
 * surface — work-session views, generic tool cards, panel surfaces, and the
 * empty state — not only on the approval center itself. The visibility
 * decision and the rendered control live here once so no surface can drift
 * into its own copy of the rule (B.6), and so the action always opens the
 * matching workspace approval center (B.4).
 *
 * The notification never steals reviewer input focus: it is an always-
 * rendered alert whose only control is a real button (B.3), and automatic
 * selection of the center remains the approval-attention state machine's
 * decision (approval-attention.ts), not this module's.
 */
import { element } from "./ui-dom.js";
import { approvalCenterId } from "./approval-center.js";
import { workSessionViews } from "./session-views.js";
import type { WorkSessionViewState } from "./session-view-types.js";

export interface ApprovalNotificationInput {
  /** The workspace whose pending approvals are authoritative for this surface. */
  activeWorkspaceId: string | null;
  /** Retained for caller compatibility; pending approvals are never suppressed merely because a card exists lower on the surface. */
  visibleApprovalCount?: number;
  /** Opens the matching approval center for the active workspace. */
  onOpen: (centerWorkSessionId: string) => void;
  /** When the currently selected session itself holds a pending approval, clicking the gate focuses that card directly. */
  selectedSessionApprovalId?: string;
  /** Scrolls to and focuses the exact approval card on the current surface. */
  onReviewApproval?: (approvalId: string) => void;
}

/** The active workspace's approval center view, when one exists. */
export function activeWorkspaceApprovalCenter(activeWorkspaceId: string | null | undefined) {
  if (!activeWorkspaceId) return undefined;
  return workSessionViews.get(approvalCenterId(activeWorkspaceId));
}

/** All pending approvals across the active workspace (approval center + work sessions), deduped by approvalId. */
export function collectWorkspacePendingApprovals(activeWorkspaceId: string | null | undefined): Array<{ approvalId: string; title?: string; tool: string }> {
  if (!activeWorkspaceId) return [];
  const byId = new Map<string, { approvalId: string; title?: string; tool: string }>();
  const center = activeWorkspaceApprovalCenter(activeWorkspaceId);
  if (center) {
    for (const approval of center.policyApprovals.values()) {
      byId.set(approval.approvalId, approval);
    }
  }
  for (const view of workSessionViews.values()) {
    if (view.workspaceSessionId !== activeWorkspaceId) continue;
    for (const approval of view.policyApprovals.values()) {
      if (!byId.has(approval.approvalId)) byId.set(approval.approvalId, approval);
    }
  }
  return [...byId.values()];
}

/** How many waiting operations the notification names before summarizing the rest. */
const MAX_NAMED_OPERATIONS = 3;

/**
 * A short human-readable list of the operations currently waiting: with several
 * pending approvals the reviewer must be able to tell WHICH operations are
 * blocked from the notice itself, without opening the center to find out.
 */
export function describePendingApprovals(centerOrEntries: WorkSessionViewState | Array<{ approvalId: string; title?: string; tool: string }>): string {
  const entries = Array.isArray(centerOrEntries)
    ? centerOrEntries
    : [...centerOrEntries.policyApprovals.values()];
  const named = entries
    .slice(0, MAX_NAMED_OPERATIONS)
    .map((approval) => approval.title ?? approval.tool ?? approval.approvalId);
  const remaining = entries.length - named.length;
  return remaining > 0 ? `${named.join(", ")}, +${remaining} more` : named.join(", ");
}

/**
 * Should the notification render on this surface? True whenever the active
 * workspace has at least one pending human approval — never suppressed merely
 * because an approval card also exists farther down the page.
 */
export function shouldRenderApprovalNotification(input: ApprovalNotificationInput): boolean {
  return collectWorkspacePendingApprovals(input.activeWorkspaceId).length > 0;
}

/**
 * Build the notification element, or null when nothing is pending. The
 * element carries the pending count in its dataset so incremental render
 * paths can skip identical rebuilds.
 */
export function renderApprovalNotification(input: ApprovalNotificationInput): HTMLElement | null {
  if (!input.activeWorkspaceId) return null;
  const pending = collectWorkspacePendingApprovals(input.activeWorkspaceId);
  if (pending.length === 0) return null;
  const centerId = approvalCenterId(input.activeWorkspaceId);
  const count = pending.length;
  const operations = describePendingApprovals(pending);
  const isInSessionTarget = Boolean(input.selectedSessionApprovalId && input.onReviewApproval);
  const actionMode = isInSessionTarget ? `review:${input.selectedSessionApprovalId}` : `open:${centerId}`;
  const gate = element("div", {
    className: "session-notice warning approval-gate",
    role: "alert",
  });
  gate.dataset.approvalCount = String(count);
  // A stable fingerprint of what the notice currently says: renderers reuse an
  // identical node instead of rebuilding it (a rebuild steals keyboard focus
  // mid-interaction), while a changed operation set does force a rebuild.
  gate.dataset.approvalOperations = operations;
  // The cache identity MUST include the canonical approval-center identity and action mode.
  gate.dataset.approvalCenterId = centerId;
  gate.dataset.approvalActionMode = actionMode;
  const review = element("button", {
    className: "notice-action approval-gate-action",
    type: "button",
    text: isInSessionTarget
      ? `Review approval — ${count} pending operation${count === 1 ? "" : "s"}`
      : `Needs approval — ${count} pending operation${count === 1 ? "" : "s"}`,
    ariaLabel: isInSessionTarget
      ? `Review pending approval: ${operations}`
      : `Open workspace approvals: ${operations}`,
  });
  review.dataset.focusKey = isInSessionTarget
    ? `approval-gate:review:${input.selectedSessionApprovalId}`
    : `approval-gate:${centerId}`;
  review.addEventListener("click", () => {
    if (isInSessionTarget && input.selectedSessionApprovalId && input.onReviewApproval) {
      input.onReviewApproval(input.selectedSessionApprovalId);
    } else {
      input.onOpen(centerId);
    }
  });
  gate.append(
    element("span", {
      className: "approval-gate-message",
      text: isInSessionTarget
        ? `Needs approval — an operation in this session is waiting for your decision: ${operations}.`
        : `An operation is blocked and waiting for your approval: ${operations}.`,
    }),
    review,
  );
  return gate;
}

/**
 * Per-container notice nodes. The key is the container element itself, so the
 * one notice an app owns survives that app's re-renders — a re-render rebuilds
 * the shell's children, not the persistent root — while a NEW app instance (a
 * new document, a fresh callback closure) never inherits a stale node whose
 * onOpen would select a center in the previous app.
 */
const noticeNodes = new WeakMap<HTMLElement, HTMLElement>();

/** A stable fingerprint of what the notice must currently say. */
function noticeMatches(notice: HTMLElement | null, count: number, operations: string, centerId: string, actionMode: string): boolean {
  if (!notice) return false;
  return notice.dataset.approvalCount === String(count)
    && notice.dataset.approvalOperations === operations
    && notice.dataset.approvalCenterId === centerId
    && notice.dataset.approvalActionMode === actionMode;
}

/**
 * Render the shared pending-approval notification into `container`, reusing
 * the existing node when it already says the same thing. Rebuilding an
 * identical notice steals keyboard focus mid-interaction (the real-browser
 * approval gate exercises exactly this); a changed count or operation set
 * forces the rebuild. `placement` decides where the notice sits.
 */
export function renderApprovalNotificationInto(
  container: HTMLElement,
  input: ApprovalNotificationInput,
  placement: "append" | "prepend" = "append",
): boolean {
  const pending = collectWorkspacePendingApprovals(input.activeWorkspaceId);
  const existing = noticeNodes.get(container) ?? null;
  if (!input.activeWorkspaceId || pending.length === 0) {
    existing?.remove();
    noticeNodes.delete(container);
    return false;
  }
  const centerId = approvalCenterId(input.activeWorkspaceId);
  const operations = describePendingApprovals(pending);
  const isInSessionTarget = Boolean(input.selectedSessionApprovalId && input.onReviewApproval);
  const actionMode = isInSessionTarget ? `review:${input.selectedSessionApprovalId}` : `open:${centerId}`;
  const reusable = noticeMatches(existing, pending.length, operations, centerId, actionMode) ? existing : null;
  if (reusable) {
    const positioned = placement === "prepend"
      ? container.firstElementChild === reusable
      : container.lastElementChild === reusable;
    if (reusable.parentElement !== container || !positioned) {
      reusable.remove();
      if (placement === "prepend") container.prepend(reusable);
      else container.append(reusable);
    }
    return true;
  }
  existing?.remove();
  const notice = renderApprovalNotification(input);
  if (!notice) {
    noticeNodes.delete(container);
    return false;
  }
  noticeNodes.set(container, notice);
  if (placement === "prepend") container.prepend(notice);
  else container.append(notice);
  return true;
}
