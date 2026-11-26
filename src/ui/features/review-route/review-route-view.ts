/**
 * Review routing view: configure / enable / disable / pause / resume, with no
 * Mission Control dependency. Ordinary reviewed tasks use this surface.
 */
import { element, stableDomId } from "../../ui-dom.js";
import type { WorkSessionViewState } from "../../session-view-types.js";
import { getFeedbackHost } from "../feedback-host.js";
import {
  getReviewRouteUiState,
  reconcileReviewRoute,
  submitExternalInvocationRecovery,
  submitReviewRouteMutation,
} from "./review-route-controller.js";

const configPanelBySession = new Map<string, boolean>();

export function isReviewRouteConfigOpen(workSessionId: string): boolean {
  return configPanelBySession.get(workSessionId) ?? false;
}

function setConfigOpen(workSessionId: string, open: boolean): void {
  configPanelBySession.set(workSessionId, open);
  getFeedbackHost().scheduleRender();
}

function deliveryLabel(transport?: string): string {
  if (transport === "native_cdp") return "Native CDP";
  if (transport === "manual") return "Manual";
  return "MCP App";
}

function select(labelText: string, id: string, options: Array<{ value: string; label: string }>, value: string): { label: HTMLLabelElement; select: HTMLSelectElement } {
  const label = element("label", { className: "feedback-label", text: labelText, htmlFor: id });
  const node = document.createElement("select");
  node.id = id;
  node.className = "session-control-input";
  for (const option of options) {
    const el = document.createElement("option");
    el.value = option.value;
    el.textContent = option.label;
    node.append(el);
  }
  node.value = value;
  return { label, select: node };
}

/** Full configuration surface. Shown for both "no route" and "existing route". */
function renderConfigPanel(view: WorkSessionViewState, disabled: boolean): HTMLElement {
  const panel = element("div", { className: "review-route-config" });
  const route = view.reviewLoop;
  const enabledId = stableDomId(`review-route-enabled-${view.workSessionId}`);
  const enabledLabel = element("label", { className: "feedback-label", text: "Enabled", htmlFor: enabledId });
  const enabled = document.createElement("input");
  enabled.type = "checkbox";
  enabled.id = enabledId;
  enabled.checked = route?.status !== "paused";
  if (disabled) enabled.disabled = true;

  const delivery = select("Delivery", stableDomId(`review-route-delivery-${view.workSessionId}`), [
    { value: "mcp_app", label: "MCP App" },
    { value: "native_cdp", label: "Native CDP" },
    { value: "manual", label: "Manual" },
  ], route?.deliveryTransport ?? "mcp_app");
  const mode = select("Mode", stableDomId(`review-route-mode-${view.workSessionId}`), [
    { value: "persistent_project_thread", label: "Persistent project thread" },
    { value: "persistent_session_thread", label: "Persistent session thread" },
    { value: "isolated_review", label: "Isolated review" },
    { value: "pinned_conversation", label: "Pinned conversation" },
  ], route?.mode ?? "isolated_review");
  const roundsId = stableDomId(`review-route-rounds-${view.workSessionId}`);
  const roundsLabel = element("label", { className: "feedback-label", text: "Max rounds (1–10)", htmlFor: roundsId });
  const rounds = document.createElement("input");
  rounds.type = "number";
  rounds.id = roundsId;
  rounds.min = "1";
  rounds.max = "10";
  rounds.value = String(route?.maxReviewRounds ?? 3);
  rounds.className = "session-control-input";
  if (disabled) rounds.disabled = true;

  const profileId = stableDomId(`review-route-profile-${view.workSessionId}`);
  const profileLabel = element("label", { className: "feedback-label", text: "Browser profile", htmlFor: profileId });
  const profile = document.createElement("input");
  profile.type = "text";
  profile.id = profileId;
  profile.className = "session-control-input";
  profile.placeholder = "Reviewer-owned browser profile id";
  profile.value = route?.browserProfileId ?? "";
  const profileGroup = element("div", { className: "review-route-profile-group" });
  profileGroup.append(profileLabel, profile);
  const syncProfileVisibility = (): void => {
    profileGroup.hidden = delivery.select.value !== "native_cdp";
  };
  delivery.select.addEventListener("change", syncProfileVisibility);
  syncProfileVisibility();

  if (disabled) {
    delivery.select.disabled = true;
    mode.select.disabled = true;
    profile.disabled = true;
  }

  const save = element("button", {
    className: "feedback-btn approve",
    type: "button",
    text: route ? "Save routing" : "Enable routing",
    disabled: disabled,
  });
  const cancel = element("button", { className: "feedback-btn", type: "button", text: "Cancel", disabled });
  save.addEventListener("click", () => {
    const maxRounds = Math.min(10, Math.max(1, Number(rounds.value) || 3));
    const transport = delivery.select.value;
    void submitReviewRouteMutation(view, {
      name: "configure_review_loop",
      args: {
        enabled: enabled.checked,
        mode: mode.select.value,
        deliveryTransport: transport,
        ...(transport === "native_cdp" && profile.value.trim() ? { browserProfileId: profile.value.trim() } : {}),
        maxReviewRounds: maxRounds,
        ...(route?.revision !== undefined ? { expectedRevision: route.revision } : {}),
      },
      expected: enabled.checked ? "active" : "disabled",
      successMessage: enabled.checked ? "Review routing configured." : "Review routing disabled.",
      ambiguousMessage: "Review routing configuration outcome is unknown. Refresh authoritative status before retrying.",
    });
    setConfigOpen(view.workSessionId, false);
  });
  cancel.addEventListener("click", () => setConfigOpen(view.workSessionId, false));

  panel.append(
    element("div", { className: "session-controls-header", text: "Configure routing" }),
    enabledLabel, enabled,
    delivery.label, delivery.select,
    mode.label, mode.select,
    roundsLabel, rounds,
    profileGroup,
    save, cancel,
  );
  return panel;
}

export function renderReviewRoutePanel(container: HTMLElement, view: WorkSessionViewState): void {
  const host = getFeedbackHost();
  const route = view.reviewLoop;
  const routeState = getReviewRouteUiState(view.workSessionId);
  const submitting = routeState === "submitting";
  const outcomeUnknown = routeState === "outcome_unknown";
  const canConfigure = view.reviewerActions?.configureReviewRoute?.enabled ?? false;
  const pauseAction = view.reviewerActions?.pauseReviewRoute;
  const resumeAction = view.reviewerActions?.resumeReviewRoute;
  const allowed = host.uiMutationsAllowed();

  container.replaceChildren();
  container.append(element("div", { className: "session-controls-header", text: "Review routing" }));

  if (routeState === "outcome_unknown") {
    container.append(element("div", { className: "session-control-status warning", text: "Review routing outcome unknown — reconcile authoritative state before retrying." }));
    const refresh = element("button", { className: "notice-action", type: "button", text: "Refresh state", disabled: !allowed });
    refresh.addEventListener("click", () => { void reconcileReviewRoute(view); });
    container.append(refresh);
  }

  if (!route) {
    container.append(element("div", { className: "session-control-status muted", text: "Manual review" }));
    if (canConfigure && allowed && !submitting && !outcomeUnknown) {
      const configureBtn = element("button", { className: "session-control-btn", type: "button", text: "Configure routing", disabled: submitting });
      configureBtn.addEventListener("click", () => setConfigOpen(view.workSessionId, true));
      container.append(configureBtn);
    }
    if (isReviewRouteConfigOpen(view.workSessionId)) container.append(renderConfigPanel(view, submitting || !allowed));
    return;
  }

  const status = route.status === "paused" ? "Paused" : "Active";
  container.append(element("div", {
    className: "session-control-status",
    text: `${status} · ${deliveryLabel(route.deliveryTransport)} · ${route.mode} · ${route.completedReviewRounds} / ${route.maxReviewRounds} rounds`,
  }));

  if (!outcomeUnknown && allowed) {
    if (pauseAction?.enabled) {
      const pauseBtn = element("button", {
        className: "session-control-btn",
        type: "button",
        text: "Pause",
        disabled: submitting,
      });
      pauseBtn.addEventListener("click", () => {
        void submitReviewRouteMutation(view, {
          name: "pause_review_loop",
          // Use the server-owned precondition, not a locally cached revision.
          args: { expectedRevision: pauseAction.expectedRevision },
          expected: "paused",
          successMessage: "Review routing paused.",
          ambiguousMessage: "Pause outcome is unknown; reconcile authoritative routing state before retrying.",
        });
      });
      container.append(pauseBtn);
    }
    if (resumeAction?.enabled) {
      const resumeBtn = element("button", {
        className: "session-control-btn",
        type: "button",
        text: "Resume",
        disabled: submitting,
      });
      resumeBtn.addEventListener("click", () => {
        void submitReviewRouteMutation(view, {
          name: "resume_review_loop",
          args: { expectedRevision: resumeAction.expectedRevision },
          expected: "active",
          successMessage: "Review routing resumed.",
          ambiguousMessage: "Resume outcome is unknown; reconcile authoritative routing state before retrying.",
        });
      });
      container.append(resumeBtn);
    }
    if (canConfigure) {
      const configureBtn = element("button", { className: "session-control-btn", type: "button", text: "Configure", disabled: submitting });
      configureBtn.addEventListener("click", () => setConfigOpen(view.workSessionId, true));
      const disableBtn = element("button", {
        className: "feedback-btn reject",
        type: "button",
        text: "Disable",
        disabled: submitting,
      });
      disableBtn.addEventListener("click", () => {
        void submitReviewRouteMutation(view, {
          name: "configure_review_loop",
          args: {
            enabled: false,
            mode: route.mode,
            deliveryTransport: route.deliveryTransport ?? "mcp_app",
            maxReviewRounds: route.maxReviewRounds,
            ...(route.revision !== undefined ? { expectedRevision: route.revision } : {}),
          },
          expected: "disabled",
          successMessage: "Review routing disabled.",
          ambiguousMessage: "Disable outcome is unknown; reconcile authoritative routing state before retrying.",
        });
      });
      container.append(configureBtn, disableBtn);
    }
  }

  if (isReviewRouteConfigOpen(view.workSessionId)) container.append(renderConfigPanel(view, submitting || !allowed));

  // K-WAKE-R5-018: Authoritative external reviewer invocation lifecycle projection.
  // Explicitly distinguishes trigger acceptance (`accepted`) from authenticated
  // reviewer pickup (`picked_up`), inspection (`inspecting`), settlement (`settled`),
  // and uncertain/blocked recovery states — never displays green completion on HTTP 200.
  if (route.enrollmentId || (route.externalInvocations && route.externalInvocations.length > 0)) {
    const extSection = element("div", { className: "external-reviewer-lifecycle" });
    extSection.append(element("div", {
      className: "session-controls-header",
      text: `External reviewer · ${route.reviewerTransport ?? "isolated_invocation"}${route.enrollmentId ? ` (${route.enrollmentId})` : ""}`,
    }));
    const invs = route.externalInvocations ?? [];
    if (invs.length === 0) {
      extSection.append(element("div", {
        className: "session-control-status muted",
        text: "Awaiting worker submission to admit external invocation.",
      }));
    }
    for (const inv of invs) {
      const stageLabel =
        inv.state === "pending" ? "Awaiting pickup"
          : inv.state === "dispatched" ? "Trigger dispatched — awaiting pickup"
            : inv.state === "accepted" ? "Trigger accepted — awaiting authenticated pickup"
              : inv.state === "picked_up" ? "Claimed by authenticated reviewer"
                : inv.state === "inspecting" ? "Inspecting canonical packet & snapshot"
                  : inv.state === "settled" ? "Canonical verdict committed"
                    : inv.state === "uncertain" ? "Uncertain — operator reconciliation required"
                      : inv.state;
      const toneClass = inv.state === "settled"
        ? "session-control-status"
        : (inv.state === "uncertain" || inv.state.startsWith("blocked_"))
          ? "session-control-status warning"
          : "session-control-status muted";
      const card = element("div", { className: "external-invocation-card" });
      card.append(element("div", {
        className: toneClass,
        text: `${inv.resourceKind ?? "review"} (${inv.invocationId}) · ${stageLabel}`,
      }));
      if (inv.blockerReason || inv.blockerCode) {
        card.append(element("div", {
          className: "session-control-status warning",
          text: `Blocker: ${inv.blockerReason ?? inv.blockerCode}`,
        }));
      }
      if (inv.pickupDeadlineAt && (inv.state === "pending" || inv.state === "accepted")) {
        card.append(element("div", {
          className: "session-control-status muted",
          text: `Pickup deadline: ${inv.pickupDeadlineAt}`,
        }));
      }
      if (allowed && inv.availableActions && inv.availableActions.length > 0) {
        const actionsRow = element("div", { className: "external-invocation-actions" });
        for (const action of inv.availableActions) {
          const btn = element("button", {
            className: "session-control-btn",
            type: "button",
            text: action.replace(/_/g, " "),
          });
          btn.addEventListener("click", () => {
            void submitExternalInvocationRecovery(
              view,
              inv.invocationId,
              action,
              action === "confirm_absent_and_retry" ? "Operator confirmed absence via Workspace App." : undefined,
            );
          });
          actionsRow.append(btn);
        }
        card.append(actionsRow);
      }
      extSection.append(card);
    }
    container.append(extSection);
  }
}
