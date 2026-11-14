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
  /** The workspace whose approval center is authoritative for this surface. */
  activeWorkspaceId: string | null;
  /** Approvals already visible on the current surface (avoid duplication). */
  visibleApprovalCount: number;
  /** Opens the matching approval center for the active workspace. */
  onOpen: (centerWorkSessionId: string) => void;
}

/** The active workspace's approval center view, when one exists. */
export function activeWorkspaceApprovalCenter(activeWorkspaceId: string | null | undefined) {
  if (!activeWorkspaceId) return undefined;
  return workSessionViews.get(approvalCenterId(activeWorkspaceId));
}

/** How many waiting operations the notification names before summarizing the rest. */
const MAX_NAMED_OPERATIONS = 3;

/**
 * A short human-readable list of the operations currently waiting: with several
 * pending approvals the reviewer must be able to tell WHICH operations are
 * blocked from the notice itself, without opening the center to find out.
 */
export function describePendingApprovals(center: WorkSessionViewState): string {
  const entries = [...center.policyApprovals.values()];
  const named = entries
    .slice(0, MAX_NAMED_OPERATIONS)
    .map((approval) => approval.title ?? approval.tool ?? approval.approvalId);
  const remaining = entries.length - named.length;
  return remaining > 0 ? `${named.join(", ")}, +${remaining} more` : named.join(", ");
}

/**
 * Should the notification render on this surface? False when there is no
 * active workspace, nothing is pending for it, or the surface already shows
 * the pending approvals itself.
 */
export function shouldRenderApprovalNotification(input: ApprovalNotificationInput): boolean {
  const center = activeWorkspaceApprovalCenter(input.activeWorkspaceId);
  if (!center || center.policyApprovals.size === 0) return false;
  return input.visibleApprovalCount === 0;
}

/**
 * Build the notification element, or null when nothing is pending. The
 * element carries the pending count in its dataset so incremental render
 * paths can skip identical rebuilds.
 */
export function renderApprovalNotification(input: ApprovalNotificationInput): HTMLElement | null {
  const center = activeWorkspaceApprovalCenter(input.activeWorkspaceId);
  if (!center || !shouldRenderApprovalNotification(input)) return null;
  const count = center.policyApprovals.size;
  const operations = describePendingApprovals(center);
  const gate = element("div", {
    className: "session-notice warning approval-gate",
    role: "alert",
  });
  gate.dataset.approvalCount = String(count);
  // A stable fingerprint of what the notice currently says: renderers reuse an
  // identical node instead of rebuilding it (a rebuild steals keyboard focus
  // mid-interaction), while a changed operation set does force a rebuild.
  gate.dataset.approvalOperations = operations;
  // The cache identity MUST include the canonical approval-center identity.
  // Two workspaces can report the same count and the same operation names;
  // reusing a node across that boundary would keep the previous workspace's
  // onOpen selection (and focus key), so the click would open — or fail to
  // open — the wrong workspace's approval center.
  gate.dataset.approvalCenterId = center.workSessionId;
  const review = element("button", {
    className: "notice-action approval-gate-action",
    type: "button",
    text: `Needs approval — ${count} pending operation${count === 1 ? "" : "s"}`,
    ariaLabel: `Open workspace approvals: ${operations}`,
  });
  review.dataset.focusKey = `approval-gate:${center.workSessionId}`;
  review.addEventListener("click", () => input.onOpen(center.workSessionId));
  gate.append(
    element("span", {
      className: "approval-gate-message",
      text: `A direct MCP operation is blocked and waiting for your decision: ${operations}.`,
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
function noticeMatches(notice: HTMLElement | null, count: number, operations: string, centerId: string): boolean {
  if (!notice) return false;
  return notice.dataset.approvalCount === String(count)
    && notice.dataset.approvalOperations === operations
    && notice.dataset.approvalCenterId === centerId;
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
  const center = activeWorkspaceApprovalCenter(input.activeWorkspaceId);
  const shouldRender = Boolean(center && center.policyApprovals.size > 0)
    && input.visibleApprovalCount === 0;
  const existing = noticeNodes.get(container) ?? null;
  if (!shouldRender || !center) {
    existing?.remove();
    noticeNodes.delete(container);
    return false;
  }
  const operations = describePendingApprovals(center);
  const reusable = noticeMatches(existing, center.policyApprovals.size, operations, center.workSessionId) ? existing : null;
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
