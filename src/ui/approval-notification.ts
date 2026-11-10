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
  const gate = element("div", {
    className: "session-notice warning approval-gate",
    role: "alert",
  });
  gate.dataset.approvalCount = String(count);
  const review = element("button", {
    className: "notice-action approval-gate-action",
    type: "button",
    text: `Needs approval — ${count} pending operation${count === 1 ? "" : "s"}`,
    ariaLabel: "Open workspace approvals",
  });
  review.dataset.focusKey = `approval-gate:${center.workSessionId}`;
  review.addEventListener("click", () => input.onOpen(center.workSessionId));
  gate.append(
    element("span", {
      className: "approval-gate-message",
      text: "A direct MCP operation is blocked and waiting for your decision.",
    }),
    review,
  );
  return gate;
}
