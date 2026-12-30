/**
 * Session-surface render components: the composed work-session view, session
 * switcher, approval gate banner, direct-approval attention surfacing,
 * open-message surface, activity timeline, agent submit bar, and the legacy
 * review card. Extracted verbatim from ui/workspace-app.tsx (P1.4); mutable
 * app state (selection, attention, agent bar, DOM caches) is reached through
 * an explicit host binding installed at boot.
 */
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
  isAgentRunCard,
  isReviewTool,
  summaryNumber,
  type ToolResultCard,
} from "./card-types.js";
import { element, agentIcon, iconSvg, stableDomId } from "./ui-dom.js";
import { humanizeStatus } from "./ui-format.js";
import { isLiveAgentSession, relativeSessionAge } from "./session-view-helpers.js";
import { sessionCategory } from "./session-view-helpers.js";
import { approvalCenterId, isApprovalCenterId } from "./approval-center.js";
import { renderApprovalNotificationInto } from "./approval-notification.js";
import { ensureWorkSessionView, workSessionViews } from "./session-views.js";
import type {
  AgentActivityEvent,
  PolicyApprovalView,
  ReviewSubmissionView,
  WorkSessionViewState,
} from "./session-view-types.js";
import { approvalAttentionDecision, initialApprovalAttentionState } from "./approval-attention.js";
import {
  getStructuredContent,
  AmbiguousMutationError,
} from "./server-tool-call.js";
import {
  currentPayloadContainerElement,
  ensureSurface,
  hasMountedPayload,
  renderPayloadIfNeeded,
  renderSummaryBadge,
  setPayloadContainer,
  unmountPayload,
} from "./payload-mount.js";
import {
  legacyFeedbackState,
  legacyReviewKey,
  renderFeedbackFormForSession,
  renderFeedbackFormForSubmission,
  renderFeedbackSubmitted,
  renderFeedbackSubmittedGlobal,
  renderPolicyApproval,
} from "./review-feedback.js";
import { eventLabel, renderAuditCoveragePanel, renderMissionPanel } from "./mission-panel.js";
import { disposeAgentTerminalPanels, renderAgentTerminalPanels } from "./agent-terminal-panel.js";
import {
  hydrateWorkSessionSnapshot,
  loadHistoricalPendingReviews,
  queueSessionRehydration,
} from "./session-hydration.js";
import { renderSessionControls } from "./features/session-controls/session-controls-view.js";
import { collectPendingHumanDecisions, renderDecisionCenterSummary } from "./features/decision-center/decision-center-view.js";
import type { ApprovalAttentionState } from "./approval-attention.js";
import type {
  LegacyReviewDom,
  WorkSessionDom,
} from "./session-view-types.js";
import type { ToolDisplay } from "./tool-display.js";
import { analyzeClipboardReference, containsChatGptReferenceMarker } from "./clipboard-parsing.js";

export interface SessionSurfaceHost {
  getApp(): App | null;
  scheduleRender(): void;
  uiMutationsAllowed(): boolean;
  newClientMutationId(): string;
  getActiveWorkspaceId(): string | null;
  getSelectedWorkSessionId(): string | null;
  setSelectedWorkSessionId(v: string | null): void;
  getApprovalAttention(): ApprovalAttentionState;
  setApprovalAttention(v: ApprovalAttentionState): void;
  getApprovalAttentionReturnSessionId(): string | null;
  setPendingApprovalReturnSessionId(v: string | null): void;
  approvalAttentionDelivered: Set<string>;
  getCurrentWorkSessionDom(): WorkSessionDom | null;
  setCurrentWorkSessionDom(v: WorkSessionDom | null): void;
  getCurrentLegacyReviewDom(): LegacyReviewDom | null;
  setCurrentLegacyReviewDom(v: LegacyReviewDom | null): void;
  replaceSurfaceChildren(...children: HTMLElement[]): void;
  appendSurface(child: HTMLElement): void;
  surfaceContains(el: HTMLElement): boolean;
  getExpanded(): boolean;
  setExpanded(v: boolean): void;
  getReviewFilesExpanded(): boolean;
  setReviewFilesExpanded(v: boolean): void;
  getAgentBar(): HTMLElement | null;
  setAgentBar(v: HTMLElement | null): void;
  messageMutationOutcomeUnknown: Set<string>;
  rehydrationPromise(): Promise<void> | null;
  reconnect(reason: unknown): Promise<void>;
  queueSessionRehydration(): void;
  callServerToolChecked(request: { name: string; arguments: Record<string, unknown> }): Promise<CallToolResult>;
  selectWorkSession(workSessionId: string): void;
  setSelectionAttention(workSessionId: string, isCenter: (id: string | null | undefined) => boolean): void;
  reviewerInputHasFocus(): boolean;
  getLastSuccessfulHydrationAt(): string | null;
  connected(): boolean;
  connectionState(): string;
  render(): void;
  historicalPendingReviewsLoaded(): boolean;
  historicalPendingReviewsLoading(): boolean;
  historicalPendingReviewsCursor(): { updatedAt: string; sessionId: string } | null;
  reviewCardFromSubmission(submission: ReviewSubmissionView, sessionId: string): ToolResultCard;
  getLastToolCard(): ToolResultCard | null;
  getErrorMessage(): string | null;
  setLastToolCard(v: ToolResultCard | null): void;
  setErrorMessage(v: string | null): void;
}

// Pre-boot renders (uiTestMode drives render paths before boot installs the
// real host) still need the surface attached to the document root.
function fallbackSurfaceRoot(): HTMLElement {
  return document.querySelector<HTMLElement>("#app") ?? document.body;
}

const unsetSurfaceHost: SessionSurfaceHost = new Proxy({} as SessionSurfaceHost, {
  get(_target, prop) {
    if (prop === "approvalAttentionDelivered" || prop === "messageMutationOutcomeUnknown") return new Set();
    if (prop === "getCurrentWorkSessionDom" || prop === "getCurrentLegacyReviewDom"
      || prop === "getAgentBar" || prop === "getSelectedWorkSessionId" || prop === "getActiveWorkspaceId"
      || prop === "getLastToolCard") return () => null;
    if (prop === "getApprovalAttention") return () => initialApprovalAttentionState;
    if (prop === "replaceSurfaceChildren") {
      return (...children: HTMLElement[]) => { fallbackSurfaceRoot().replaceChildren(...children); };
    }
    if (prop === "appendSurface") {
      return (child: HTMLElement) => { fallbackSurfaceRoot().append(child); };
    }
    if (prop === "surfaceContains") {
      return (el: HTMLElement) => fallbackSurfaceRoot().contains(el);
    }
    return () => undefined;
  },
});

let host: SessionSurfaceHost = unsetSurfaceHost;

export function setSessionSurfaceHost(next: SessionSurfaceHost): void {
  host = next;
}

export function renderWorkSessionView(view: WorkSessionViewState): void {
  const previousDom = host.getCurrentWorkSessionDom();
  ensureSurface(`session:${view.workSessionId}`);
  const dom = host.getCurrentWorkSessionDom() ?? createWorkSessionDom(view.workSessionId);
  host.setCurrentWorkSessionDom(dom);
  if (previousDom && previousDom !== dom) {
    // Workspace transition: the abandoned surface's terminal panels can never
    // be revisited through their own container. Dispose them now instead of
    // waiting for a later render to notice the detached host.
    disposeAgentTerminalPanels(previousDom.meta);
  }

  dom.titleStatus.textContent = isApprovalCenterId(view.workSessionId)
    ? "Approval Center"
    : view.title ?? "Coding agent task";
  dom.statusBadge.textContent = humanizeStatus(view.status);
  dom.meta.replaceChildren();
  const primaryMeta = element("div", {
    className: "agent-meta-primary",
    text: `${humanizeStatus(view.lifecycle ?? view.status)}${view.updatedAt ? ` · updated ${relativeSessionAge(view.updatedAt)}` : ""}`,
  });
  dom.meta.append(primaryMeta);
  if (view.execution) {
    const exec = view.execution;
    const identityParts = [
      exec.agentName,
      exec.provider,
      exec.model,
      `Attempt ${exec.attemptNumber} · ${humanizeStatus(exec.executionState)}`,
    ].filter((part): part is string => Boolean(part && part.trim().length > 0));
    dom.meta.append(element("div", {
      className: "agent-meta-row agent-execution-meta",
      text: identityParts.join(" · "),
    }));
  }
  if (view.lastHeartbeatAt) {
    const ageSeconds = Math.max(0, Math.round((Date.now() - Date.parse(view.lastHeartbeatAt)) / 1000));
    dom.meta.append(element("span", {
      className: `agent-meta-row heartbeat-status${isLiveAgentSession(view) ? " live" : " stale"}`,
      text: isLiveAgentSession(view) ? `● Agent connected · heartbeat ${ageSeconds}s ago` : `Last heartbeat · ${ageSeconds}s ago`,
    }));
  } else {
    dom.meta.append(element("span", {
      className: "agent-meta-row heartbeat-status stale",
      text: "Agent heartbeat unavailable",
    }));
  }
      const details = element("details", { className: "agent-details" });
  details.append(element("summary", { text: "Session details" }));
  if (view.workspaceSessionId) details.append(element("span", { className: "agent-meta-row", text: `workspace session: ${view.workspaceSessionId}` }));
  if (view.workSessionId) details.append(element("span", { className: "agent-meta-row", text: `work session: ${view.workSessionId}` }));
  if (view.runId) details.append(element("span", { className: "agent-meta-row", text: `run: ${view.runId}` }));
  if (view.lifecycle) details.append(element("span", { className: "agent-meta-row", text: `lifecycle: ${humanizeStatus(view.lifecycle)}` }));
  if (view.reviewLoop) {
    const review = view.reviewLoop;
    details.append(element("span", {
      className: "agent-meta-row review-route-status",
      text: `Review route · ${review.deliveryTransport ?? "MCP App"} · ${humanizeStatus(review.status)} · ${review.completedReviewRounds}/${review.maxReviewRounds} rounds`,
    }));
    if (review.browserProfileId) {
      details.append(element("span", { className: "agent-meta-row review-profile", text: `Reviewer browser profile · ${review.browserProfileId}` }));
    }
    if (review.conversation) {
      const conversation = review.conversation;
      details.append(element("span", {
        className: "agent-meta-row review-conversation",
        text: `Reviewer conversation · ${conversation.key ?? "unbound"} · ${humanizeStatus(conversation.bindingStatus ?? "unbound")}${conversation.bindingRevision ? ` · binding ${conversation.bindingRevision}` : ""}${conversation.browserGeneration ? ` · browser generation ${conversation.browserGeneration}` : ""}`,
      }));
    }
    if (review.deliveryMessage) {
      details.append(element("span", {
        className: `agent-meta-row review-message review-delivery-status ${review.browserAttempt?.status ?? review.deliveryMessage.status}`,
        text: `Review message · ${humanizeStatus(review.deliveryMessage.status)} · ${humanizeStatus(review.deliveryMessage.kind)} · ${review.deliveryMessage.messageId}`,
      }));
    }
    if (review.browserAttempt) {
      details.append(element("span", {
        className: `agent-meta-row review-browser-attempt ${review.browserAttempt.status}`,
        text: `Browser turn · ${humanizeStatus(review.browserAttempt.status)} · attempt ${review.browserAttempt.attemptNumber} · ${review.browserAttempt.attemptId}`,
      }));
    }
    if (review.browserAttempt?.errorCode) {
      details.append(element("span", {
        className: "agent-meta-row review-delivery-error",
        text: `Review delivery needs attention · ${review.browserAttempt.errorCode}`,
      }));
    }
  }
  for (const pty of view.agentPtys ?? []) {
    details.append(element("span", {
      className: `agent-meta-row agent-pty-status ${pty.status}`,
      text: `PTY · ${pty.agentName} · generation ${pty.processGeneration} · ${pty.status} · cursor ${pty.outputCursor} · ${pty.processSessionId}`,
    }));
  }
  dom.meta.append(details);
  // Live read-only transcripts live in their own module and stay visible
  // outside the collapsed details: the surface only hosts the container,
  // while each panel owns its viewer cursor and fetch.
  renderAgentTerminalPanels(dom.meta, view);
  const hydrationAt = host.getLastSuccessfulHydrationAt();
  if (hydrationAt) {
    dom.meta.append(element("span", {
      className: "agent-meta-row",
      text: `state synced · ${new Date(hydrationAt).toLocaleTimeString()}`,
    }));
  }
  if (!host.connected()) {
    dom.section.querySelector(":scope > .connection-banner")?.remove();
    const banner = element("div", { className: "session-notice warning connection-banner", role: "status" });
    banner.append(element("span", { text: host.connectionState() === "RECONNECTING" ? "Connection interrupted. Showing last known state while reconnecting." : "Host connection is unavailable. Mutations are paused." }));
    dom.section.prepend(banner);
  } else {
    dom.section.querySelector(":scope > .connection-banner")?.remove();
  }

  renderSessionSwitcher(dom.sessionSwitcher);
  renderSessionNotice(dom.notice, view);
  // P0.3: a pending approval must be discoverable on every current surface,
  // never suppressed merely because the card exists lower down.
  renderSessionApprovalGateBanner(dom, view);
  renderReviewAttentionBanner(dom, view);
  const reportKey = view.auditReport
    ? `${view.auditReport.targetKey}:${view.auditReport.loadGeneration}:${view.auditReport.status}:${view.auditReport.contentSha256 ?? ""}:${view.auditReport.acknowledged ? "ack" : "unack"}:${view.auditReport.error ?? ""}`
    : "no-report";
  const missionKey = `${host.uiMutationsAllowed() ? "mut-ok" : "mut-off"}:${view.missionLoading ? "loading" : "ready"}:${view.missionControlsAvailable === false ? "controls-unavailable" : "controls-ok"}:${view.missionErrorKind ?? ""}:${view.missionCapabilities ? JSON.stringify(view.missionCapabilities) : "no-caps"}:${view.missionControlsUnavailableReason ?? ""}:${view.missionError ?? ""}:${view.mission ? JSON.stringify(view.mission) : "none"}:${view.auditCompleteness ? JSON.stringify(view.auditCompleteness) : "no-audit"}:${reportKey}`;
  if (dom.mission.dataset.stateKey !== missionKey) {
    dom.mission.replaceChildren();
    if (view.missionLoading) {
      dom.mission.append(element("div", { className: "status muted", text: "Loading supervision state…" }));
    } else {
      if (view.mission) {
        dom.mission.append(renderMissionPanel(view));
        if (view.missionError && view.missionErrorKind === "transport") {
          dom.mission.append(element("div", { className: "status warning", text: `Temporary supervision refresh error (showing last known read-only packet): ${view.missionError}` }));
        }
      } else if (view.missionControlsAvailable === false && view.missionControlsUnavailableReason) {
        dom.mission.append(element("div", { className: "status warning", text: view.missionControlsUnavailableReason }));
      } else if (view.missionError) {
        dom.mission.append(element("div", { className: "status error", text: `Supervision state could not be loaded: ${view.missionError}` }));
      }
      if (view.auditCompleteness) {
        dom.mission.append(renderAuditCoveragePanel(view));
      }
    }
    dom.mission.dataset.stateKey = missionKey;
  }

  renderOpenMessages(dom.messages, view);
  renderSessionControls(dom.sessionControls, view);
  renderActivityIncrementally(dom, view);
  dom.approvals.replaceChildren();
  const outcomes = view.recentApprovalOutcomes ?? [];
  if (view.policyApprovals.size > 0 || outcomes.length > 0) {
    dom.approvals.append(element("div", { className: "agent-activity-header", text: "Policy approvals" }));
    const approvals = element("div", { className: "approval-list" });
    for (const approval of view.policyApprovals.values()) approvals.append(renderPolicyApproval(view, approval));
    for (const outcome of outcomes) {
      approvals.append(element("div", {
        className: `approval-outcome outcome-${outcome.outcome}`,
        text: outcome.detail,
      }));
    }
    dom.approvals.append(approvals);
  }

  const submission = view.activeSubmissionId ? view.submissions.get(view.activeSubmissionId) : undefined;
  if (submission) {
    dom.review.hidden = false;
    dom.reviewTitle.textContent = `Review submission #${submission.submissionNumber}`;
    const submissionCard = host.reviewCardFromSubmission(submission, view.workSessionId);
    if (submission.patch) {
      dom.reviewPayload.removeAttribute("data-loading-key");
      setPayloadContainer(dom.reviewPayload);
      renderPayloadIfNeeded(submissionCard);
    } else {
      const loadingKey = `loading:${submission.submissionId}`;
      if (dom.reviewPayload.dataset.loadingKey !== loadingKey) {
        if (currentPayloadContainerElement() === dom.reviewPayload && hasMountedPayload()) unmountPayload();
        dom.reviewPayload.replaceChildren(element("div", { className: "status muted", text: "Loading review details…" }));
        dom.reviewPayload.dataset.loadingKey = loadingKey;
      }
      setPayloadContainer(dom.reviewPayload);
    }
    const fbState = view.feedbackStateBySubmission.get(submission.submissionId) ?? "idle";
    const feedbackKey = `${submission.submissionId}:${fbState}:${view.feedbackErrorBySubmission.get(submission.submissionId) ?? ""}:${view.mission ? "mission" : "review"}:${view.missionCapabilities?.canApprove ? "approve-ok" : "approve-off"}:${host.uiMutationsAllowed() ? "mut-ok" : "mut-off"}`;
    if (dom.reviewFeedbackKey !== feedbackKey) {
      dom.reviewFeedback.replaceChildren(
        fbState === "submitted"
          ? renderFeedbackSubmitted(view)
          : renderFeedbackFormForSubmission(view, submission),
      );
      dom.reviewFeedbackKey = feedbackKey;
    }
  } else {
    dom.review.hidden = false;
    dom.reviewTitle.textContent = "Review status";
    if (currentPayloadContainerElement() === dom.reviewPayload) unmountPayload();
    setPayloadContainer(dom.reviewPayload);
    dom.reviewPayload.replaceChildren();
    dom.reviewPayload.removeAttribute("data-loading-key");
    if (view.status === "awaiting_review") dom.reviewPayload.append(element("div", { className: "empty muted", text: "Awaiting review submission…" }));
    else dom.review.hidden = true;
    dom.reviewFeedback.replaceChildren();
    dom.reviewFeedbackKey = undefined;
  }

  if (!dom.main.isConnected) {
    host.replaceSurfaceChildren(dom.main);
  }
  maybeAppendAgentBar();
}

export function createWorkSessionDom(workSessionId: string): WorkSessionDom {
  const main = element("main", { className: "shell workspace-surface" });
  const sessionSwitcher = element("nav", { className: "session-switcher", ariaLabel: "Work sessions" });
  const section = element("section", { className: "tool-card agent" });
  const header = element("div", { className: "review-header" });
  const icon = element("span", { className: "tool-icon", ariaHidden: "true" });
  icon.innerHTML = agentIcon();
  const titleGroup = element("div", { className: "review-title-group" });
  const titleStatus = element("span", { className: "tool-label" });
  titleGroup.append(element("span", { className: "tool-title", text: "Coding Agent Run" }), titleStatus);
  const statusBadge = element("span", { className: "tool-badge" });
  header.append(icon, titleGroup, statusBadge);
  const meta = element("div", { className: "agent-meta" });
  const notice = element("div", { className: "session-notice", hidden: true });
  const reviewAttention = element("div", { className: "review-attention-slot", hidden: true });
  const mission = element("div", { className: "mission-slot" });
  const messages = element("div", { className: "message-slot" });
  const activityHeader = element("div", { className: "agent-activity-header", text: "Agent activity" });
  const activity = element("ul", { className: "agent-activity" });
  const approvals = element("div", { className: "approval-slot" });
  const review = element("section", { className: "session-review" });
  const reviewTitle = element("div", { className: "agent-activity-header" });
  const reviewPayload = element("div", { className: "review-payload" });
  const reviewFeedback = element("div", { className: "review-feedback" });
  const sessionControls = element("div", { className: "session-controls", hidden: true });
  review.append(reviewTitle, reviewPayload, reviewFeedback);
  // Human attention (approvals, worker questions, pending review decision)
  // comes before mission/activity so decisions are never buried below logs.
  section.append(header, meta, notice, reviewAttention, approvals, messages, mission, activityHeader, activity, review, sessionControls);
  main.append(sessionSwitcher, section);
  return {
    workSessionId,
    main,
    sessionSwitcher,
    section,
    titleStatus,
    statusBadge,
    meta,
    notice,
    reviewAttention,
    mission,
    messages,
    activity,
    activitySeqs: new Set(),
    approvals,
    review,
    reviewTitle,
    reviewPayload,
    reviewFeedback,
    sessionControls,
  };
}

export function renderSessionSwitcher(container: HTMLElement): void {
  container.replaceChildren();
  // P0.4/P0.5: the approval center and every session button are workspace-
  // scoped. Only views of the active workspace are offered for selection.
  const approvalCenter = host.getActiveWorkspaceId() ? workSessionViews.get(approvalCenterId(host.getActiveWorkspaceId())) : undefined;
  const sessions = [...workSessionViews.values()]
    .filter((view) => !isApprovalCenterId(view.workSessionId))
    .filter((view) => view.workspaceSessionId === host.getActiveWorkspaceId())
    .sort((a, b) => {
      const at = Date.parse(a.updatedAt ?? "") || 0;
      const bt = Date.parse(b.updatedAt ?? "") || 0;
      return bt - at || b.lastSeq - a.lastSeq;
    });
  if (host.getActiveWorkspaceId()) {
    // P0: the approval interface is always reachable. The pending count is
    // shown when known; selecting the entry with no locally known pending
    // approvals triggers an authoritative rehydrate so an empty list is
    // evidence, not absence of an interface.
    const activeWorkspaceId = host.getActiveWorkspaceId();
    if (activeWorkspaceId) {
      const pendingCount = approvalCenter?.policyApprovals.size ?? 0;
      const approvalButton = element("button", {
        className: `session-switcher-item${host.getSelectedWorkSessionId() === approvalCenter?.workSessionId ? " selected" : ""}`,
        type: "button",
        text: pendingCount > 0 ? `Workspace approvals · ${pendingCount}` : "Workspace approvals",
        ariaPressed: String(host.getSelectedWorkSessionId() === approvalCenter?.workSessionId),
      });
      approvalButton.dataset.focusKey = "session:pending-approvals";
      approvalButton.addEventListener("click", () => {
        if (approvalCenter) selectWorkSession(approvalCenter.workSessionId);
        if (pendingCount === 0) {
          void import("./session-hydration.js").then((hydration) => hydration.rehydrateWorkspaceApprovals(activeWorkspaceId));
        }
      });
      container.append(approvalButton);
    }
    const historyLoaded = host.historicalPendingReviewsLoaded();
    const historyLoading = host.historicalPendingReviewsLoading();
    const history = element("button", {
      className: "session-switcher-item history-action",
      type: "button",
      text: historyLoading ? "Loading older pending reviews…" : historyLoaded ? "No older pending reviews" : host.historicalPendingReviewsCursor() ? "Load more older pending reviews" : "Load older pending reviews",
      ariaLabel: historyLoaded ? "No older pending reviews" : "Load older pending reviews",
      disabled: !host.uiMutationsAllowed() || historyLoading || historyLoaded,
    });
    history.dataset.focusKey = "session-history";
    history.addEventListener("click", () => { void loadHistoricalPendingReviews(); });
    container.append(history);
  }
  if (sessions.length < 2 && !approvalCenter?.policyApprovals.size) return;
  for (const view of sessions) {
    const label = view.title ?? humanizeStatus(view.status);
    const category = sessionCategory(view);
    const updatedAt = view.updatedAt ? relativeSessionAge(view.updatedAt) : "";
    const button = element("button", {
      className: `session-switcher-item${view.workSessionId === host.getSelectedWorkSessionId() ? " selected" : ""}`,
      type: "button",
      text: `${category} · ${label} · ${view.submittedBy ?? "agent"}${updatedAt ? ` · ${updatedAt}` : ""}`,
      ariaPressed: String(view.workSessionId === host.getSelectedWorkSessionId()),
      title: `${view.workSessionId}${view.submittedBy ? ` · ${view.submittedBy}` : ""}`,
    });
    button.dataset.focusKey = `session:${view.workSessionId}`;
    button.addEventListener("click", () => selectWorkSession(view.workSessionId));
    container.append(button);
  }
}

function escapeCssAttributeValue(value: string): string {
  if (typeof globalThis.CSS !== "undefined" && typeof globalThis.CSS.escape === "function") {
    return globalThis.CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

function focusApprovalCard(approvalId: string): void {
  const card = document.querySelector<HTMLElement>(`[data-approval-id="${escapeCssAttributeValue(approvalId)}"]`);
  if (!card) return;
  card.scrollIntoView?.({ block: "center" });
  card.focus?.();
}

/** P0.3: prominent in-surface "Needs approval" banner. Never suppressed merely
 * because an approval card also exists lower down on the page. */
export function renderSessionApprovalGateBanner(dom: WorkSessionDom, view: WorkSessionViewState): void {
  const firstSessionApproval = view.policyApprovals.values().next().value;
  renderApprovalNotificationInto(dom.section, {
    activeWorkspaceId: host.getActiveWorkspaceId(),
    visibleApprovalCount: view.policyApprovals.size,
    onOpen: (centerWorkSessionId) => selectWorkSession(centerWorkSessionId),
    selectedSessionApprovalId: firstSessionApproval?.approvalId,
    onReviewApproval: (approvalId) => focusApprovalCard(approvalId),
  }, "prepend");
}

/** Prominent top attention card when a submission is awaiting a human review
 * decision. Navigates to the canonical verdict form in feedback-view.ts
 * without duplicating verdict logic. */
export function renderReviewAttentionBanner(dom: WorkSessionDom, view: WorkSessionViewState): void {
  if (isApprovalCenterId(view.workSessionId)) {
    // Unified Human Decisions inbox on the Approval Center surface: show
    // pending reviews and open agent questions alongside policy approvals.
    const otherDecisions = collectPendingHumanDecisions(host.getActiveWorkspaceId())
      .filter((decision) => decision.kind !== "policy_approval");
    if (otherDecisions.length === 0) {
      dom.reviewAttention.hidden = true;
      dom.reviewAttention.replaceChildren();
      delete dom.reviewAttention.dataset.stateKey;
      return;
    }
    const stateKey = `decision-center:${otherDecisions.map((d) => `${d.kind}:${d.id}`).join("|")}`;
    dom.reviewAttention.hidden = false;
    if (dom.reviewAttention.dataset.stateKey === stateKey) return;
    dom.reviewAttention.dataset.stateKey = stateKey;
    const panel = renderDecisionCenterSummary(otherDecisions, {
      onSelectSession: (workSessionId) => selectWorkSession(workSessionId),
    });
    if (panel) dom.reviewAttention.replaceChildren(panel);
    return;
  }
  if (view.status !== "awaiting_review") {
    dom.reviewAttention.hidden = true;
    dom.reviewAttention.replaceChildren();
    delete dom.reviewAttention.dataset.stateKey;
    return;
  }
  const submission = view.activeSubmissionId ? view.submissions.get(view.activeSubmissionId) : undefined;
  const summary = submission
    ? `Submission #${submission.submissionNumber} · +${submission.additions} / -${submission.removals}`
    : "Awaiting review decision";
  const stateKey = `${view.workSessionId}:${submission?.submissionId ?? "none"}:${summary}`;
  dom.reviewAttention.hidden = false;
  if (dom.reviewAttention.dataset.stateKey === stateKey) return;
  dom.reviewAttention.dataset.stateKey = stateKey;
  const card = element("div", {
    className: "session-notice warning review-attention-card",
    role: "status",
  });
  const textWrap = element("div", { className: "review-attention-text" });
  textWrap.append(
    element("strong", { text: "Human review required" }),
    element("span", { text: ` — ${summary}` }),
  );
  const reviewBtn = element("button", {
    className: "notice-action review-attention-action",
    type: "button",
    text: "Review submission",
  });
  reviewBtn.addEventListener("click", () => {
    const target = dom.reviewFeedback.querySelector<HTMLElement>("textarea, button") ?? dom.review;
    if (target === dom.review && target.tabIndex < 0) target.tabIndex = -1;
    dom.review.scrollIntoView?.({ block: "center" });
    target.focus?.();
  });
  card.append(textWrap, reviewBtn);
  dom.reviewAttention.replaceChildren(card);
}

export function selectWorkSession(workSessionId: string): void {
  if (!workSessionViews.has(workSessionId)) return;
  // P0.5: another workspace's views (including its approval center) are
  // never selectable while a different workspace is active.
  const target = workSessionViews.get(workSessionId)!;
  if (isApprovalCenterId(workSessionId) ? workSessionId !== approvalCenterId(host.getActiveWorkspaceId()) : target.workspaceSessionId !== host.getActiveWorkspaceId()) {
    return;
  }
  // A reviewer-driven selection out of the approval center cancels the
  // pending auto-return; only an automatic switch owns the return slot.
  host.setSelectionAttention(workSessionId, isApprovalCenterId);
  host.setPendingApprovalReturnSessionId(host.getApprovalAttentionReturnSessionId());
  host.setSelectedWorkSessionId(workSessionId);
  if (isApprovalCenterId(workSessionId)) {
    host.render();
    return;
  }
  const view = workSessionViews.get(workSessionId)!;
  void hydrateWorkSessionSnapshot(view)
    .then(() => host.scheduleRender())
    .catch((error) => {
      view.notice = { tone: "warning", message: `Session details could not be loaded: ${error instanceof Error ? error.message : String(error)}` };
      host.scheduleRender();
    });
  host.scheduleRender();
}

/**
 * P0.3: surface a NEW direct approval without destroying active reviewer
 * input. When a reviewer is typing, focus is retained and the
 * always-rendered "Needs approval" banner carries the action; otherwise the
 * workspace approval center is selected automatically and the previous
 * non-approval surface is remembered so it can be restored when the last
 * pending approval resolves. Decision logic lives in approval-attention.ts.
 */
export function surfaceNewDirectApproval(workspaceId: string, approvalId: string): void {
  const centerId = approvalCenterId(workspaceId);
  if (!workSessionViews.has(centerId)) return;
  const center = workSessionViews.get(centerId)!;
  // Duplicate watcher delivery of one approval would otherwise re-yank the
  // reviewer; the reducer's seq guard dedupes the row, and a row count above
  // one means this delivery is a replay of an earlier approval, not a NEW one.
  if (!host.approvalAttentionDelivered.has(approvalId)) {
    host.approvalAttentionDelivered.add(approvalId);
    const decision = approvalAttentionDecision(
      host.getApprovalAttention(),
      {
        isNewApproval: true,
        isApprovalResolved: false,
        pendingApprovalCount: center.policyApprovals.size,
        selectedSessionId: host.getSelectedWorkSessionId(),
        reviewerInputHasFocus: host.reviewerInputHasFocus(),
      },
      centerId,
    );
    host.setApprovalAttention(decision.next);
    host.setPendingApprovalReturnSessionId(host.getApprovalAttentionReturnSessionId());
    if (decision.selectSessionId) selectWorkSession(decision.selectSessionId);
  }
}

/**
 * P0.3: restore the pre-approval surface once the last pending approval of
 * the active workspace resolves, but only when the reviewer is still looking
 * at the approval center we auto-switched to — a reviewer who navigated
 * elsewhere has already made their choice about where to be.
 */
export function maybeRestoreAfterApprovalResolved(workspaceId: string, approvalId?: string): void {
  if (approvalId) host.approvalAttentionDelivered.delete(approvalId);
  const center = workSessionViews.get(approvalCenterId(workspaceId));
  const decision = approvalAttentionDecision(
    host.getApprovalAttention(),
    {
      isNewApproval: false,
      isApprovalResolved: true,
      pendingApprovalCount: center?.policyApprovals.size ?? 0,
      selectedSessionId: host.getSelectedWorkSessionId(),
      reviewerInputHasFocus: false,
    },
    approvalCenterId(workspaceId),
  );
  host.setApprovalAttention(decision.next);
  host.setPendingApprovalReturnSessionId(host.getApprovalAttentionReturnSessionId());
  if (decision.selectSessionId) selectWorkSession(decision.selectSessionId);
}

export function renderSessionNotice(container: HTMLElement, view: WorkSessionViewState): void {
  const notice = view.notice ?? (view.feedbackMessage
    ? {
      tone: /failed|error|interrupted|could not/i.test(view.feedbackMessage) ? "error" as const : "info" as const,
      message: view.feedbackMessage,
    }
    : undefined);
  if (!notice) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.hidden = false;
  container.className = `session-notice ${notice.tone}`;
  if (notice.owner) container.dataset.noticeOwner = notice.owner;
  else delete container.dataset.noticeOwner;
  container.replaceChildren(element("span", { text: notice.message }));
  if (notice.action) {
    const action = element("button", { className: "notice-action", type: "button", text: notice.action.label });
    action.addEventListener("click", notice.action.run);
    container.append(action);
  }
}

export function renderOpenMessages(container: HTMLElement, view: WorkSessionViewState): void {
  const stateKey = [...view.openMessages.values()]
    .map((message) => `${message.messageId}:${message.status}:${message.title ?? ""}:${message.body ?? ""}:${message.replyStatus ?? "none"}:${message.replyDestinationAgentId ?? ""}:${message.replyDeliveryAttemptNumber ?? ""}:${host.messageMutationOutcomeUnknown.has(message.messageId) ? "unknown" : "ready"}`)
    .join("|");
  if (container.dataset.stateKey === stateKey) return;
  container.replaceChildren();
  container.dataset.stateKey = stateKey;
  if (view.openMessages.size === 0) return;
  const needsInput = [...view.openMessages.values()].some((message) => message.status === "open" && !message.replyId);
  container.append(element("div", { className: "message-heading", text: needsInput ? "Needs your input" : "Agent messages" }));
  for (const message of view.openMessages.values()) {
    const card = element("article", { className: "agent-message blocker" });
    card.append(
      element("div", { className: "message-kind", text: message.kind.replace(/_/g, " ") }),
      element("div", { className: "message-title", text: message.title ?? "Agent request" }),
      element("div", { className: "message-body", text: message.body ?? "No details provided." }),
      element("div", { className: "message-meta", text: `${message.author ?? "agent"}${message.runId ? ` · ${message.runId}` : ""}${message.createdAt ? ` · ${new Date(message.createdAt).toLocaleString()}` : ""}` }),
    );
    if (message.replyId) {
      const replyStatusText = message.replyStatus === "acknowledged"
        ? "Agent acknowledged reply"
        : message.replyStatus === "blocked"
          ? "Reply blocked — manual recovery required"
          : message.replyStatus === "reconciliation_required"
            ? "Delivery uncertain — reconciliation required"
            : message.replyStatus === "dispatching"
              ? "Sending reply to the agent"
              : message.replyStatus === "pending_delivery"
                ? "Reply queued for delivery"
                : message.replyStatus === "cancelled"
                  ? "Reply delivery cancelled"
                  : message.replyStatus === "delivering" || message.replyStatus === "awaiting_acknowledgement"
                    ? "Delivery accepted — awaiting agent acknowledgement"
                    : "Reply status unavailable";
      const destination = message.replyDestinationAgentName ?? message.replyDestinationAgentId;
      const deliveryDetails = [
        destination ? `destination ${destination}` : undefined,
        message.replyDeliveryAttemptNumber !== undefined ? `attempt ${message.replyDeliveryAttemptNumber}` : undefined,
      ].filter(Boolean).join(" · ");
      card.append(element("div", {
        className: "message-reply-status",
        text: deliveryDetails ? `${replyStatusText} · ${deliveryDetails}` : replyStatusText,
      }));
      if (message.replyBody) {
        card.append(element("div", { className: "message-reply-body", text: message.replyBody }));
      }
      container.append(card);
      continue;
    }
    const reply = document.createElement("textarea");
    reply.className = "message-reply";
    reply.id = stableDomId(`message-reply-${message.messageId}`);
    reply.dataset.focusKey = `message-reply:${message.messageId}`;
    reply.rows = 2;
    reply.placeholder = "Reply to the agent…";
    const replyLabel = element("label", { className: "feedback-label", text: "Reply to agent", htmlFor: reply.id });
    const messageUnknown = host.messageMutationOutcomeUnknown.has(message.messageId);
    const resolve = element("button", {
      className: "feedback-btn approve",
      type: "button",
      text: "Reply / Resolve",
      disabled: messageUnknown || !host.uiMutationsAllowed(),
    });
    resolve.addEventListener("click", () => {
      if (!host.getApp()) return;
      resolve.disabled = true;
      void host.callServerToolChecked({
        name: "resolve_agent_message",
        arguments: { sessionId: view.workSessionId, messageId: message.messageId, reply: reply.value.trim() || undefined, clientMutationId: host.newClientMutationId() },
      }).then((result) => {
        const receipt = getStructuredContent<{ replyId?: string; status?: string }>(result);
        if (receipt?.replyId) {
          message.status = "resolved";
          message.replyId = receipt.replyId;
          message.replyStatus = receipt.status ?? "pending_delivery";
          message.replyBody = reply.value.trim();
          view.openMessages.set(message.messageId, message);
          view.notice = { tone: "info", message: "Reply queued for delivery; worker acknowledgement is pending." };
        } else {
          view.openMessages.delete(message.messageId);
          view.notice = { tone: "info", message: "Agent request resolved." };
        }
        view.unresolvedMessageCount = [...view.openMessages.values()].filter((entry) => entry.status === "open").length;
        host.scheduleRender();
      }).catch((error) => {
        if (error instanceof AmbiguousMutationError) {
          host.messageMutationOutcomeUnknown.add(message.messageId);
          view.notice = { tone: "warning", message: "Agent reply outcome is unknown. Refresh the session before trying again." };
        } else {
          resolve.disabled = false;
          view.notice = { tone: "error", message: `Could not resolve agent request: ${error instanceof Error ? error.message : String(error)}` };
        }
        host.scheduleRender();
      });
    });
    card.append(replyLabel, reply, resolve);
    if (messageUnknown) {
      const refresh = element("button", {
        className: "notice-action",
        type: "button",
        text: "Refresh session state",
        disabled: !host.uiMutationsAllowed(),
      });
      refresh.addEventListener("click", () => { void reconcileMessageOutcome(view, message.messageId); });
      card.append(element("div", { className: "feedback-error", text: "Reply outcome is unknown after a connection interruption. Refresh authoritative session state before trying again." }), refresh);
    }
    container.append(card);
  }
}

export async function reconcileMessageOutcome(view: WorkSessionViewState, messageId: string): Promise<void> {
  if (!host.getApp() || !host.uiMutationsAllowed()) return;
  try {
    await hydrateWorkSessionSnapshot(view);
    if (!view.openMessages.has(messageId)) {
      host.messageMutationOutcomeUnknown.delete(messageId);
      view.notice = { tone: "success", message: "The agent reply was committed." };
    } else {
      view.notice = { tone: "warning", message: "The agent request is still open. No reply was committed; keep it paused until you are ready." };
    }
  } catch (error) {
    view.notice = { tone: "warning", message: `Reply outcome still needs reconciliation: ${error instanceof Error ? error.message : String(error)}` };
  }
  host.render();
}

export function renderActivityIncrementally(dom: WorkSessionDom, view: WorkSessionViewState): void {
  const visible = view.activity.slice(-50);
  const visibleSeqs = new Set(visible.map((event) => event.seq));
  const existingBySeq = new Map<number, HTMLElement>();
  for (const child of [...dom.activity.children]) {
    const seq = Number((child as HTMLElement).dataset.eventSeq);
    if (Number.isFinite(seq)) existingBySeq.set(seq, child as HTMLElement);
  }
  for (const child of [...dom.activity.children]) {
    const seq = Number((child as HTMLElement).dataset.eventSeq);
    if (Number.isFinite(seq) && !visibleSeqs.has(seq)) child.remove();
  }
  if (visible.length === 0) {
    if (!dom.activity.querySelector(".activity-empty")) dom.activity.append(element("li", { className: "agent-event muted activity-empty", text: "No activity yet." }));
    return;
  }
  dom.activity.querySelector(".activity-empty")?.remove();
  for (const event of visible) {
    const existing = existingBySeq.get(event.seq);
    if (existing) {
      // Adjacent output/thought events are coalesced into the original event
      // sequence. Refresh that row in place so the coalesced text is visible
      // without replacing the surrounding activity DOM.
      existing.className = event.payload?.success === false ? "agent-event failed" : "agent-event";
      existing.textContent = eventLabel(event);
      existing.title = String(event.payload?.outputSummary ?? event.payload?.text ?? event.payload?.description ?? "");
      continue;
    }
    if (dom.activitySeqs.has(event.seq)) continue;
    const item = element("li", {
      className: event.payload?.success === false ? "agent-event failed" : "agent-event",
      text: eventLabel(event),
      title: String(event.payload?.outputSummary ?? event.payload?.text ?? event.payload?.description ?? ""),
    });
    item.dataset.eventSeq = String(event.seq);
    dom.activity.append(item);
    dom.activitySeqs.add(event.seq);
  }
  for (const seq of [...dom.activitySeqs]) if (!visibleSeqs.has(seq)) dom.activitySeqs.delete(seq);
}

export function renderAgentSubmitBar(): HTMLElement {
  const existing = host.getAgentBar();
  if (existing) return existing;

  const bar = element("div", { className: "agent-submit-bar" });
  bar.dataset.agentSubmitBar = "true";
  const input = document.createElement("textarea");
  input.className = "agent-submit-input";
  input.rows = 2;
  input.placeholder = "Send a task to the coding agent…";
  input.setAttribute("aria-label", "Task for coding agent");
  input.dataset.focusKey = "agent-submit-input";

  const agentSelect = document.createElement("select");
  agentSelect.className = "agent-submit-agent";
  agentSelect.setAttribute("aria-label", "Registered coding agent");
  agentSelect.dataset.focusKey = "agent-submit-agent";
  const refreshAgentsButton = element("button", { className: "agent-submit-refresh", type: "button", text: "Refresh agents" });

  const btn = element("button", { className: "agent-submit-btn", type: "button", text: "Send" });
  const status = element("div", { className: "agent-submit-status", role: "status", ariaLive: "polite" });
  const referenceWarning = element("div", { className: "agent-submit-reference-warning", role: "alert", hidden: true });
  const refresh = element("button", { className: "notice-action", type: "button", text: "Refresh state", hidden: true });
  let dispatchOutcomeUnknown = false;
  let pendingDispatch: {
    clientMutationId: string;
    workspaceSessionId: string;
    task: string;
    startedAtMs: number;
  } | null = null;
  let unresolvedReferencePayload = false;
  let recoveredReferencePayload = false;
  type DispatchableAgent = { name: string; role: string; alive: boolean; healthy: boolean; dispatchable: boolean; probeNote?: string };
  let agents: DispatchableAgent[] = [];
  let agentDiscoveryReady = false;

  const selectedAgent = (): DispatchableAgent | undefined => agents.find((agent) => agent.name === agentSelect.value);
  const updateSubmitAvailability = (): void => {
    const value = input.value.trim();
    const agent = selectedAgent();
    unresolvedReferencePayload = !recoveredReferencePayload && containsChatGptReferenceMarker(value);
    const referenceOnly = unresolvedReferencePayload && value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).every((line) => /^::chatgpt-content-reference\b/i.test(line));
    referenceWarning.hidden = !unresolvedReferencePayload;
    referenceWarning.textContent = unresolvedReferencePayload
      ? referenceOnly
        ? "This paste contains only ChatGPT reference placeholders; the original message is missing. Paste plain text or the Markdown report instead."
        : "This task contains an unresolved ChatGPT reference placeholder. Paste the original content before sending."
      : "";
    btn.disabled = dispatchOutcomeUnknown || unresolvedReferencePayload || value.length === 0 || !agentDiscoveryReady || !agent || !agent.dispatchable;
    if (agent && !agent.dispatchable) status.textContent = `${agent.name} is unavailable: ${agent.probeNote || "the ACP readiness probe did not pass"}. Refresh agents or select a dispatchable peer.`;
    else if (agentDiscoveryReady && !agent) status.textContent = agents.length ? "Select a registered coding agent before sending." : "No registered agents are available.";
    else if (!agentDiscoveryReady) status.textContent = "Checking registered agents…";
  };

  const refreshAgents = async (): Promise<void> => {
    agentDiscoveryReady = false;
    updateSubmitAvailability();
    const result = await host.callServerToolChecked({ name: "discover_agents", arguments: {} });
    const discovered = getStructuredContent<{ agents?: DispatchableAgent[] }>(result)?.agents;
    if (!Array.isArray(discovered)) throw new Error("Agent discovery returned no authoritative registered-agent list.");
    const priorSelection = agentSelect.value;
    agents = discovered.filter((agent) => agent.role === "agent");
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Select a registered agent…";
    agentSelect.replaceChildren(placeholder);
    for (const agent of agents) {
      const suffix = agent.dispatchable ? " · ready" : ` · unavailable: ${agent.probeNote || (!agent.alive ? "heartbeat unavailable" : "ACP readiness failed")}`;
      const option = document.createElement("option");
      option.value = agent.name;
      option.textContent = `${agent.name}${suffix}`;
      agentSelect.append(option);
    }
    if (agents.some((agent) => agent.name === priorSelection)) agentSelect.value = priorSelection;
    agentDiscoveryReady = true;
    updateSubmitAvailability();
  };

  agentSelect.addEventListener("change", updateSubmitAvailability);
  refreshAgentsButton.addEventListener("click", () => {
    refreshAgentsButton.disabled = true;
    void refreshAgents().catch((error) => {
      status.textContent = `Could not discover registered agents: ${error instanceof Error ? error.message : String(error)}.`;
    }).finally(() => { refreshAgentsButton.disabled = false; });
  });
  void refreshAgents().catch((error) => {
    agentDiscoveryReady = false;
    updateSubmitAvailability();
    status.textContent = `Could not discover registered agents: ${error instanceof Error ? error.message : String(error)}.`;
  });

  const resizeInput = (): void => {
    input.style.height = "auto";
    input.style.height = `${Math.max(input.scrollHeight, 48)}px`;
    updateSubmitAvailability();
  };

  refresh.addEventListener("click", () => {
    refresh.disabled = true;
    void host.reconnect("refreshing dispatch outcome")
      .then(async () => {
        host.queueSessionRehydration();
        if (host.rehydrationPromise()) await host.rehydrationPromise();
        if (!pendingDispatch) return { outcome: "none" as const };
        const surfaceResult = await host.callServerToolChecked({
          name: "get_workspace_session_surface",
          arguments: { workspaceId: pendingDispatch.workspaceSessionId },
        });
        const surface = getStructuredContent<{
          sessions?: Array<{
            sessionId: string;
            title?: string;
            status?: string;
            runtimeState?: string;
            runId?: string;
            updatedAt?: string;
          }>;
        }>(surfaceResult);
        if (!Array.isArray(surface?.sessions)) {
          throw new Error("Workspace session surface returned no authoritative session list.");
        }
        const expectedTitle = pendingDispatch.task.slice(0, 80);
        const matched = surface.sessions.find((session) =>
          session.title === expectedTitle
          && (!session.updatedAt || Date.parse(session.updatedAt) >= pendingDispatch!.startedAtMs - 5_000),
        );
        if (matched) {
          if (matched.status === "dispatch_uncertain" || matched.runtimeState === "uncertain") {
            return { outcome: "uncertain" as const, sessionId: matched.sessionId };
          }
          return { outcome: "landed" as const, sessionId: matched.sessionId };
        }
        return { outcome: "absent" as const };
      })
      .then((proof) => {
        if (proof.outcome === "uncertain") {
          dispatchOutcomeUnknown = true;
          btn.disabled = true;
          refresh.hidden = false;
          refresh.disabled = false;
          status.textContent = `Original dispatch (${proof.sessionId}) is still uncertain on the server. Keep dispatch paused and inspect the session.`;
          return;
        }
        if (proof.outcome === "landed") {
          pendingDispatch = null;
          dispatchOutcomeUnknown = false;
          input.value = "";
          resizeInput();
          refresh.hidden = true;
          refresh.disabled = false;
          selectWorkSession(proof.sessionId);
          status.textContent = `Confirmed existing dispatch (${proof.sessionId}); agent is working.`;
          return;
        }
        pendingDispatch = null;
        dispatchOutcomeUnknown = false;
        updateSubmitAvailability();
        refresh.hidden = true;
        refresh.disabled = false;
        status.textContent = "Verified no session was created for the interrupted dispatch. Confirm before sending again.";
      })
      .catch((error) => {
        refresh.disabled = false;
        status.textContent = `State refresh did not prove dispatch outcome: ${error instanceof Error ? error.message : String(error)}. Keep the dispatch paused.`;
      });
  });

  input.addEventListener("input", () => {
    // A user edit invalidates the trust decision made for the last paste.
    recoveredReferencePayload = false;
    resizeInput();
  });
  input.addEventListener("paste", (event) => {
    const plainText = event.clipboardData?.getData("text/plain") ?? "";
    const htmlText = event.clipboardData?.getData("text/html") ?? "";
    const analysis = analyzeClipboardReference(plainText, htmlText);
    if (!analysis.hasReferenceMarkers) return;
    event.preventDefault();
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    input.setRangeText(analysis.text, start, end, "end");
    recoveredReferencePayload = analysis.recoveredFromHtml;
    unresolvedReferencePayload = analysis.unresolved;
    resizeInput();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      btn.click();
    }
  });

  btn.addEventListener("click", () => {
    const task = input.value.trim();
    const requestedAgent = agentSelect.value;
    if (!task || !requestedAgent || !host.getApp()) return;
    if (unresolvedReferencePayload || containsChatGptReferenceMarker(task)) {
      resizeInput();
      status.textContent = "Resolve the ChatGPT reference placeholder before sending this task.";
      return;
    }
    if (!host.getActiveWorkspaceId()) {
      status.textContent = "Open a workspace before dispatching a coding agent.";
      return;
    }
    status.textContent = `Rechecking ${requestedAgent} before dispatch…`;
    btn.setAttribute("disabled", "true");
    void refreshAgents()
      .then(() => {
        const current = agents.find((agent) => agent.name === requestedAgent);
        if (!current || !current.dispatchable) {
          throw new Error(`${requestedAgent} is unavailable: ${current?.probeNote || "it is no longer registered or dispatchable"}. No alternate agent was selected.`);
        }
        status.textContent = `Dispatching to ${requestedAgent}…`;
        const workspaceSessionId = host.getActiveWorkspaceId()!;
        const clientMutationId = host.newClientMutationId();
        pendingDispatch = {
          clientMutationId,
          workspaceSessionId,
          task,
          startedAtMs: Date.now(),
        };
        return host.callServerToolChecked({
          name: "submit_to_coding_agent",
          arguments: {
            task,
            workspaceSessionId,
            agentName: requestedAgent,
            dispatchIntent: "required_delegate",
            completionPolicy: "reviewer_approval_required",
            clientMutationId,
          },
        });
      })
      .then((result) => {
        const dispatch = getStructuredContent<{
          runId: string;
          remoteRunId?: string;
          workSessionId: string;
          workspaceSessionId: string;
          status: string;
          output: string;
          agentName?: string;
          error?: string;
        }>(result);

        if (!dispatch?.workSessionId) {
          pendingDispatch = null;
          status.textContent = dispatch?.error ?? "Coding-agent dispatch returned no workSessionId.";
          return;
        }
        pendingDispatch = null;

        const view = ensureWorkSessionView(
          dispatch.workSessionId,
          dispatch.workspaceSessionId,
          dispatch.runId,
        );
        view.status = dispatch.status;
        host.setSelectedWorkSessionId(dispatch.workSessionId);
        host.setLastToolCard(null);
        host.setExpanded(false);
        host.setReviewFilesExpanded(false);
        host.setErrorMessage(null);
        input.value = "";
        resizeInput();
        status.textContent = `Dispatched to ${dispatch.agentName ?? requestedAgent}; agent is working.`;
        selectWorkSession(dispatch.workSessionId);
      })
      .catch((err) => {
        if (err instanceof AmbiguousMutationError) {
          dispatchOutcomeUnknown = true;
          status.textContent = "Dispatch outcome unknown after a connection interruption. Refresh state before retrying.";
          refresh.hidden = false;
        } else {
          pendingDispatch = null;
          status.textContent = `Dispatch failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      })
      .finally(() => { if (!dispatchOutcomeUnknown) resizeInput(); });
  });

  resizeInput();
  bar.append(agentSelect, refreshAgentsButton, input, btn, status, referenceWarning, refresh);
  host.setAgentBar(bar);
  return bar;
}

export function maybeAppendAgentBar(): void {
  if (!host.connected()) return;
  const bar = renderAgentSubmitBar();
  if (!host.surfaceContains(bar)) host.appendSurface(bar);
}

// ── Legacy review card (non-work-session review surfaces) ──

export function renderReviewCard(card: ToolResultCard, display: ToolDisplay): void {
  const surfaceKey = `review:${card.tool}:${String(card.summary?.submissionId ?? card.summary?.sessionId ?? "")}`;
  ensureSurface(surfaceKey);

  const files = card.files ?? [];
  const summary = card.summary ?? {};
  const visibleFiles = host.getReviewFilesExpanded() ? files : files.slice(0, 3);
  const hiddenCount = Math.max(0, files.length - visibleFiles.length);
  let dom = host.getCurrentLegacyReviewDom();
  if (!dom || dom.key !== surfaceKey) {
    const main = element("main", { className: "shell" });
    const section = element("section", { className: "tool-card review" });
    const header = element("div", { className: "review-header" });
    const icon = element("span", { className: "tool-icon", ariaHidden: "true" });
    icon.innerHTML = display.icon;
    const titleGroup = element("div", { className: "review-title-group" });
    titleGroup.append(
      element("span", { className: "tool-title", text: display.title }),
      element("span", { className: "tool-label", text: display.label, title: display.label }),
    );
    header.append(icon, titleGroup, renderSummaryBadge(card));
    const body = element("div", { className: "review-summary" });
    const checkpointStatus = element("div", { className: "review-checkpoint" });
    if (card.tool === "show_changes") {
      checkpointStatus.append(element("div", { className: "review-checkpoint-status", text: "Displayed · awaiting owner acknowledgement" }));
      checkpointStatus.append(element("div", { className: "review-checkpoint-note", text: "Displaying changes does not acknowledge, approve, or integrate them." }));
    } else if (card.tool === "acknowledge_changes") {
      const acknowledged = card.summary?.acknowledged === true;
      checkpointStatus.append(element("div", {
        className: `review-checkpoint-status ${acknowledged ? "success" : "error"}`,
        text: acknowledged ? "Acknowledged · this snapshot only" : "Acknowledgement rejected · workspace changed",
      }));
      checkpointStatus.append(element("div", { className: "review-checkpoint-note", text: "Acknowledgement does not approve, submit, or integrate the work." }));
      checkpointStatus.append(element("div", { className: "review-checkpoint-note", text: "Integration status is not recorded by this review card." }));
    } else if (card.tool === "submit_for_review") {
      checkpointStatus.append(element("div", { className: "review-checkpoint-status", text: "Submitted for review" }));
      checkpointStatus.append(element("div", { className: "review-checkpoint-note", text: "Approval and integration are separate workflow states." }));
    }
    const actions = element("div", { className: "review-actions" });
    const feedback = element("div", { className: "review-feedback" });
    section.append(header, checkpointStatus, body, actions, feedback);
    main.append(section);
    dom = { key: surfaceKey, main, body, actions, feedback };
    host.setCurrentLegacyReviewDom(dom);
  }

  dom.actions.replaceChildren();
  if (hiddenCount > 0) {
    const showMore = element("button", {
      className: "review-action",
      type: "button",
      text: `Show ${hiddenCount} more ${hiddenCount === 1 ? "file" : "files"}`,
    });
    showMore.addEventListener("click", () => {
      host.setReviewFilesExpanded(true);
      host.render();
    });
    dom.actions.append(showMore);
  }

  const legacyKey = legacyReviewKey(card);
  const legacyState = legacyFeedbackState.get(legacyKey);
  const feedbackKey = `${legacyKey}:${legacyState?.submitted ? "submitted" : "form"}:${legacyState?.submitting ? "submitting" : legacyState?.outcomeUnknown ? "outcome_unknown" : "idle"}:${legacyState?.error ?? ""}`;
  if (dom.feedbackKey !== feedbackKey) {
    dom.feedback.replaceChildren();
    if (card.tool === "submit_for_review" && !legacyState?.submitted && typeof card.summary?.sessionId === "string") {
      dom.feedback.append(renderFeedbackFormForSession(card.summary.sessionId, card));
    } else if (card.tool === "submit_for_review" && legacyState?.submitted) {
      dom.feedback.append(renderFeedbackSubmittedGlobal());
    }
    dom.feedbackKey = feedbackKey;
  }

  setPayloadContainer(dom.body);
  if (!dom.main.isConnected) host.replaceSurfaceChildren(dom.main);
  // B.2: the shared notification renders on every tool surface, including
  // legacy review cards, so a pending approval is never surface-invisible.
  renderApprovalNotificationInto(dom.main, {
    activeWorkspaceId: host.getActiveWorkspaceId(),
    visibleApprovalCount: 0,
    onOpen: (centerWorkSessionId) => selectWorkSession(centerWorkSessionId),
  });
  renderPayloadIfNeeded(card, visibleFiles.length);
  maybeAppendAgentBar();
}

export function renderChevron(isExpanded: boolean, visible: boolean): HTMLElement {
  const chevron = element("span", {
    className: visible ? `chevron ${isExpanded ? "expanded" : ""}` : "chevron",
    ariaHidden: "true",
  });
  if (visible) {
    chevron.innerHTML = iconSvg('<path d="m6 9 6 6 6-6" />');
  }
  return chevron;
}

export function setPayloadLoading(container: HTMLElement, loading: boolean): void {
  const header = container.previousElementSibling;
  const chevron = header?.querySelector<HTMLElement>(".chevron");
  if (!chevron) return;
  chevron.classList.toggle("loading", loading);
  chevron.innerHTML = loading
    ? iconSvg('<circle cx="12" cy="12" r="8" />')
    : iconSvg('<path d="m6 9 6 6 6-6" />');
  const button = header instanceof HTMLButtonElement ? header : null;
  if (button) button.setAttribute("aria-busy", String(loading));
}

// P1.4: AmbiguousMutationError moved to server-tool-call.ts; re-exported so
// the established `import("./workspace-app.js")` test/client surface keeps
// working unchanged.
