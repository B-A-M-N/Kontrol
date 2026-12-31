/**
 * Session lifecycle controls for ordinary reviewed work sessions:
 * Cancel, Hand Off next continuation, and review-route Pause/Resume/
 * Configure/Disable. These exist for every nonterminal session. Mission
 * controls (supervisor, criteria, etc.) remain in mission-panel.ts and render
 * only when view.mission is present.
 */
import { element } from "../../ui-dom.js";
import type { WorkSessionViewState } from "../../session-view-types.js";
import { getFeedbackHost } from "../feedback-host.js";
import {
  abortCancelConfirmation,
  getCancelState,
  reconcileCancelSession,
  requestCancelConfirmation,
  submitCancelSession,
} from "./cancel-controller.js";
import {
  closeHandoffPanel,
  discoverDispatchableAgents,
  getHandoffState,
  openHandoffPanel,
  reconcileHandoffSession,
  submitHandoffSession,
} from "./handoff-controller.js";
import { renderReviewRoutePanel } from "../review-route/review-route-view.js";
import { getReviewRouteUiState } from "../review-route/review-route-controller.js";

const HANDOFF_STATE_LABELS: Record<NonNullable<WorkSessionViewState["handoffTransfer"]>["state"], string> = {
  requested: "Requested",
  quiescing_source: "Waiting for source worker to quiesce",
  destination_ready: "Destination accepted transfer",
  committed: "Complete",
  retry_safe: "Safe to retry",
  reconciliation_required: "Reconciliation required",
  blocked: "Blocked",
  aborted: "Transfer aborted (source unfrozen)",
};

export function renderSessionControls(container: HTMLElement, view: WorkSessionViewState): void {
  const host = getFeedbackHost();
  const actions = view.reviewerActions;
  const stale = view.reviewerActionsStale === true;
  const mutationsAllowed = host.uiMutationsAllowed() && !stale;
  const cancelEnabled = (actions?.cancel.enabled ?? false) && !stale;
  const handoffEnabled = (actions?.handoff.enabled ?? false) && !stale;
  const handoffBlockReason = actions?.handoff.reason;
  const hasRouteControls = view.reviewLoop !== undefined
    || (actions?.configureReviewRoute?.enabled === true)
    || (actions?.pauseReviewRoute?.enabled === true)
    || (actions?.resumeReviewRoute?.enabled === true);
  const hasHandoffTransfer = view.handoffTransfer !== undefined;

  const hasControls = cancelEnabled || handoffEnabled || hasRouteControls || hasHandoffTransfer;
  if (!hasControls && view.status !== "cancelling") {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.hidden = false;

  const stateKey = [
    cancelEnabled,
    getCancelState(view.workSessionId),
    handoffEnabled,
    getHandoffState(view.workSessionId),
    hasRouteControls,
    getReviewRouteUiState(view.workSessionId),
    view.status,
    view.reviewLoop?.status,
    view.reviewLoop?.revision,
    view.handoffTransfer?.transferId,
    view.handoffTransfer?.state,
    stale,
  ].join(":");

  if (container.dataset.stateKey === stateKey) return;
  container.dataset.stateKey = stateKey;
  container.replaceChildren();

  container.append(element("div", { className: "session-controls-header", text: "Session controls" }));
  if (stale) {
    container.append(element("div", {
      className: "session-control-status muted",
      text: "Refreshing authoritative session controls…",
    }));
  }

  // Cancel controls
  const cancelState = getCancelState(view.workSessionId);
  if (view.status === "cancelling") {
    container.append(element("div", { className: "session-control-status muted", text: "Cancellation in progress — waiting for worker confirmation." }));
  } else if (cancelEnabled) {
    if (cancelState === "confirming") {
      const confirmMsg = element("div", { className: "session-control-confirm-msg", text: "Cancel this session? The worker will be stopped and no further changes will be integrated." });
      const confirmBtn = element("button", { className: "feedback-btn reject", type: "button", text: "Confirm Cancel", disabled: !mutationsAllowed });
      const abortBtn = element("button", { className: "feedback-btn", type: "button", text: "Keep Session", disabled: !mutationsAllowed });
      confirmBtn.addEventListener("click", () => { void submitCancelSession(view); });
      abortBtn.addEventListener("click", () => abortCancelConfirmation(view.workSessionId));
      container.append(confirmMsg, confirmBtn, abortBtn);
    } else if (cancelState === "outcome_unknown") {
      container.append(element("div", { className: "session-control-status warning", text: "Cancel outcome unknown — reconcile authoritative state before retrying." }));
      const refresh = element("button", { className: "notice-action", type: "button", text: "Refresh cancellation state", disabled: !mutationsAllowed });
      refresh.addEventListener("click", () => { void reconcileCancelSession(view); });
      container.append(refresh);
    } else {
      const cancelBtn = element("button", { className: "session-control-btn", type: "button", text: "Cancel Session", disabled: cancelState === "submitting" || !mutationsAllowed });
      cancelBtn.addEventListener("click", () => requestCancelConfirmation(view.workSessionId));
      container.append(cancelBtn);
    }
  }

  // Handoff controls — target agent is selected from healthy dispatchable peers.
  const handoffState = getHandoffState(view.workSessionId);
  if (handoffEnabled) {
    if (handoffState === "open" || handoffState === "submitting") {
      const selectWrap = element("div", { className: "session-control-agent-select" });
      const label = element("label", { className: "feedback-label", text: "Hand off next continuation to" });
      const select = document.createElement("select");
      select.className = "session-control-input";
      select.setAttribute("aria-label", "Target agent for handoff");
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "Discovering dispatchable agents…";
      select.append(placeholder);
      selectWrap.append(label, select);
      const reasonInput = document.createElement("textarea");
      reasonInput.className = "session-control-textarea";
      reasonInput.rows = 2;
      reasonInput.placeholder = "Reason for handoff (optional)";
      reasonInput.setAttribute("aria-label", "Handoff reason");
      const handoffBtn = element("button", { className: "feedback-btn approve", type: "button", text: "Hand off next continuation", disabled: true });
      const cancelHandoffBtn = element("button", { className: "feedback-btn", type: "button", text: "Cancel", disabled: handoffState === "submitting" || !mutationsAllowed });
      handoffBtn.addEventListener("click", () => {
        const agent = select.value;
        if (!agent) { select.focus(); return; }
        void submitHandoffSession(view, agent, reasonInput.value);
      });
      cancelHandoffBtn.addEventListener("click", () => closeHandoffPanel(view.workSessionId));
      container.append(
        element("div", { className: "session-controls-header", text: "Hand Off" }),
        selectWrap,
        element("label", { className: "feedback-label", text: "Reason (optional)" }),
        reasonInput,
        handoffBtn,
        cancelHandoffBtn,
      );
      void discoverDispatchableAgents().then((agents) => {
        select.replaceChildren();
        if (agents.length === 0) {
          const none = document.createElement("option");
          none.value = "";
          none.textContent = "No dispatchable agents available";
          select.append(none);
          handoffBtn.disabled = true;
          return;
        }
        for (const agent of agents) {
          const option = document.createElement("option");
          option.value = agent.name;
          option.textContent = agent.name;
          select.append(option);
        }
        handoffBtn.disabled = handoffState === "submitting" || !mutationsAllowed;
      }).catch((error: unknown) => {
        select.replaceChildren();
        const failed = document.createElement("option");
        failed.value = "";
        failed.textContent = "Agent discovery failed";
        select.append(failed);
        handoffBtn.disabled = true;
        container.append(element("div", {
          className: "session-control-status warning",
          text: `Could not discover dispatchable agents: ${error instanceof Error ? error.message : String(error)}`,
        }));
      });
    } else if (handoffState === "outcome_unknown") {
      container.append(element("div", { className: "session-control-status warning", text: "Handoff outcome unknown — reconcile authoritative state before retrying." }));
      const refresh = element("button", { className: "notice-action", type: "button", text: "Refresh state", disabled: !mutationsAllowed });
      refresh.addEventListener("click", () => { void reconcileHandoffSession(view); });
      container.append(refresh);
    } else {
      const handoffOpenBtn = element("button", { className: "session-control-btn", type: "button", text: "Hand off next continuation…", disabled: !mutationsAllowed });
      handoffOpenBtn.addEventListener("click", () => openHandoffPanel(view.workSessionId));
      container.append(handoffOpenBtn);
    }
  } else if (handoffBlockReason) {
    container.append(element("div", { className: "session-control-status muted", text: `Hand Off unavailable: ${handoffBlockReason}` }));
  }

  // Durable handoff transfer progression (independent of transient toasts).
  const transfer = view.handoffTransfer;
  if (transfer) {
    container.append(element("div", {
      className: "session-control-status",
      text: `Handoff to ${transfer.toAgent} — ${HANDOFF_STATE_LABELS[transfer.state]}${transfer.detail ? ` (${transfer.detail})` : ""}`,
    }));
  }

  // Review routing (Configure / Enable / Disable / Pause / Resume).
  if (hasRouteControls) {
    const routePanel = element("div", { className: "review-route-panel" });
    renderReviewRoutePanel(routePanel, view);
    container.append(routePanel);
  }
}
