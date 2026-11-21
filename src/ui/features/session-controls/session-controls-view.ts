/**
 * Session lifecycle controls for ordinary reviewed work sessions:
 * Cancel, Hand Off, and review route Pause/Resume. These exist for
 * every nonterminal session. Mission controls (supervisor, criteria,
 * etc.) remain in mission-panel.ts and render only when view.mission
 * is present.
 */
import { callServerToolChecked } from "../../server-tool-call.js";
import { element } from "../../ui-dom.js";
import type { WorkSessionViewState } from "../../session-view-types.js";
import { getFeedbackHost } from "../feedback-host.js";
import {
  abortCancelConfirmation,
  getCancelState,
  requestCancelConfirmation,
  submitCancelSession,
} from "./cancel-controller.js";
import {
  closeHandoffPanel,
  getHandoffState,
  openHandoffPanel,
  submitHandoffSession,
} from "./handoff-controller.js";

export function renderSessionControls(container: HTMLElement, view: WorkSessionViewState): void {
  const host = getFeedbackHost();
  const actions = view.reviewerActions;
  const cancelEnabled = actions?.cancel.enabled ?? false;
  const handoffEnabled = actions?.handoff.enabled ?? false;
  const handoffBlockReason = actions?.handoff.reason;
  const pauseEnabled = actions?.pauseReviewRoute?.enabled ?? false;
  const resumeEnabled = actions?.resumeReviewRoute?.enabled ?? false;
  const hasRouteControls = actions?.pauseReviewRoute !== undefined || actions?.resumeReviewRoute !== undefined;

  const hasControls = cancelEnabled || handoffEnabled || hasRouteControls;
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
    pauseEnabled,
    resumeEnabled,
    view.status,
  ].join(":");

  if (container.dataset.stateKey === stateKey) return;
  container.dataset.stateKey = stateKey;
  container.replaceChildren();

  container.append(element("div", { className: "session-controls-header", text: "Session controls" }));

  // Cancel controls
  const cancelState = getCancelState(view.workSessionId);
  if (view.status === "cancelling") {
    container.append(element("div", { className: "session-control-status muted", text: "Cancellation in progress — waiting for worker confirmation." }));
  } else if (cancelEnabled) {
    if (cancelState === "confirming") {
      const confirmMsg = element("div", { className: "session-control-confirm-msg", text: "Cancel this session? The worker will be stopped and no further changes will be integrated." });
      const confirmBtn = element("button", { className: "feedback-btn reject", type: "button", text: "Confirm Cancel", disabled: !host.uiMutationsAllowed() });
      const abortBtn = element("button", { className: "feedback-btn", type: "button", text: "Keep Session", disabled: !host.uiMutationsAllowed() });
      confirmBtn.addEventListener("click", () => { void submitCancelSession(view); });
      abortBtn.addEventListener("click", () => abortCancelConfirmation(view.workSessionId));
      container.append(confirmMsg, confirmBtn, abortBtn);
    } else if (cancelState === "outcome_unknown") {
      container.append(element("div", { className: "session-control-status warning", text: "Cancel outcome unknown — refresh session state before retrying." }));
    } else {
      const cancelBtn = element("button", { className: "session-control-btn", type: "button", text: "Cancel Session", disabled: cancelState === "submitting" || !host.uiMutationsAllowed() });
      cancelBtn.addEventListener("click", () => requestCancelConfirmation(view.workSessionId));
      container.append(cancelBtn);
    }
  }

  // Handoff controls
  const handoffState = getHandoffState(view.workSessionId);
  if (handoffEnabled) {
    if (handoffState === "open" || handoffState === "submitting") {
      const toAgentInput = document.createElement("input");
      toAgentInput.type = "text";
      toAgentInput.className = "session-control-input";
      toAgentInput.placeholder = "Agent name (e.g. muse-code)";
      toAgentInput.setAttribute("aria-label", "Target agent for handoff");
      const reasonInput = document.createElement("textarea");
      reasonInput.className = "session-control-textarea";
      reasonInput.rows = 2;
      reasonInput.placeholder = "Reason for handoff (optional)";
      reasonInput.setAttribute("aria-label", "Handoff reason");
      const handoffBtn = element("button", { className: "feedback-btn approve", type: "button", text: "Hand Off", disabled: handoffState === "submitting" || !host.uiMutationsAllowed() });
      const cancelHandoffBtn = element("button", { className: "feedback-btn", type: "button", text: "Cancel", disabled: handoffState === "submitting" });
      handoffBtn.addEventListener("click", () => {
        const agent = toAgentInput.value.trim();
        if (!agent) { toAgentInput.focus(); return; }
        void submitHandoffSession(view, agent, reasonInput.value);
      });
      cancelHandoffBtn.addEventListener("click", () => closeHandoffPanel(view.workSessionId));
      container.append(
        element("div", { className: "session-controls-header", text: "Hand Off" }),
        element("label", { className: "feedback-label", text: "Target agent" }),
        toAgentInput,
        element("label", { className: "feedback-label", text: "Reason (optional)" }),
        reasonInput,
        handoffBtn,
        cancelHandoffBtn,
      );
    } else if (handoffState === "outcome_unknown") {
      container.append(element("div", { className: "session-control-status warning", text: "Handoff outcome unknown — refresh session state before retrying." }));
    } else {
      const handoffOpenBtn = element("button", { className: "session-control-btn", type: "button", text: "Hand Off…", disabled: !host.uiMutationsAllowed() });
      handoffOpenBtn.addEventListener("click", () => openHandoffPanel(view.workSessionId));
      container.append(handoffOpenBtn);
    }
  } else if (handoffBlockReason) {
    container.append(element("div", { className: "session-control-status muted", text: `Hand Off unavailable: ${handoffBlockReason}` }));
  }

  // Review route controls (Pause / Resume)
  if (hasRouteControls) {
    container.append(element("div", { className: "session-controls-header", text: "Review routing" }));
    if (pauseEnabled) {
      const pauseBtn = element("button", { className: "session-control-btn", type: "button", text: "Pause routing", disabled: !host.uiMutationsAllowed() });
      pauseBtn.addEventListener("click", () => {
        void callServerToolChecked({
          name: "pause_review_loop",
          arguments: {
            workSessionId: view.workSessionId,
            expectedRevision: view.reviewLoop?.revision,
            clientMutationId: host.newClientMutationId(),
          },
        }).then(() => {
          view.notice = { tone: "info", message: "Review routing paused." };
          host.scheduleRender();
        }).catch((err: unknown) => {
          view.notice = { tone: "error", message: `Could not pause routing: ${err instanceof Error ? err.message : String(err)}` };
          host.scheduleRender();
        });
      });
      container.append(pauseBtn);
    }
    if (resumeEnabled) {
      const resumeBtn = element("button", { className: "session-control-btn", type: "button", text: "Resume routing", disabled: !host.uiMutationsAllowed() });
      resumeBtn.addEventListener("click", () => {
        void callServerToolChecked({
          name: "resume_review_loop",
          arguments: {
            workSessionId: view.workSessionId,
            expectedRevision: view.reviewLoop?.revision,
            clientMutationId: host.newClientMutationId(),
          },
        }).then(() => {
          view.notice = { tone: "info", message: "Review routing resumed." };
          host.scheduleRender();
        }).catch((err: unknown) => {
          view.notice = { tone: "error", message: `Could not resume routing: ${err instanceof Error ? err.message : String(err)}` };
          host.scheduleRender();
        });
      });
      container.append(resumeBtn);
    }
  }
}
