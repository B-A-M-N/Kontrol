import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
  isEditTool,
  isExpandableCard,
  isPatchTool,
  isReadTool,
  isReviewTool,
  isSearchTool,
  isShellTool,
  isToolName,
  isToolResultCard,
  isAgentRunCard,
  isWriteTool,
  payloadText,
  summaryNumber,
  type AgentToolEvent,
  type HostContext,
  type PatchOperation,
  type ToolName,
  type ToolResultCard,
} from "./card-types.js";
import { getPatchDisplayParts } from "./patch-display.js";
import {
  approvalAttentionDecision,
  initialApprovalAttentionState,
  selectionChanged,
  workspaceTransitioned,
  type ApprovalAttentionState,
} from "./approval-attention.js";
import {
  type AgentActivityEvent,
  type AgentMessageView,
  type FeedbackState,
  type MissionPacketView,
  type PolicyApprovalView,
  type PolicyGrantView,
  type PendingApprovalRecord,
  type ReviewSubmissionView,
  type WorkSessionViewState,
} from "./session-view-types.js";
// P1.4: the view-state types moved to session-view-types.ts; re-exported so
// existing `from "./workspace-app.js"` importers keep working.
export type {
  AgentActivityEvent,
  AgentMessageView,
  FeedbackState,
  MissionPacketView,
  PolicyApprovalView,
  PolicyGrantView,
  PendingApprovalRecord,
  ReviewSubmissionView,
  WorkspaceSurfaceSession,
  WorkSessionDom,
  WorkSessionViewState,
  LegacyReviewDom,
} from "./session-view-types.js";
import {
  agentIcon,
  checkCircleIcon,
  editIcon,
  element,
  fileIcon,
  filePlusIcon,
  filesIcon,
  folderIcon,
  listIcon,
  reviewIcon,
  searchIcon,
  stableDomId,
  terminalIcon,
  iconSvg,
} from "./ui-dom.js";
import {
  formatAgentsFilesForPayload,
  getToolDisplay,
  getToolLabel,
  toolNameFromResult,
  workspacePayloadText,
  type ToolDisplay,
} from "./tool-display.js";
import type { LegacyReviewDom, WorkSessionDom } from "./session-view-types.js";
import { formatElapsed, humanizeStatus } from "./ui-format.js";
import { approvalCenterId, isApprovalCenterId } from "./approval-center.js";
import { renderIngressManagementPanel } from "./ingress-management.js";
import { renderPeerStatusPanel, type PeerStatusProjection } from "./peer-status-panel.js";
import { renderParticipantsPanel, type ParticipantsPanelProjection } from "./features/participants/participants-panel.js";
import { renderOperationalQualificationPanel } from "./qualification-panel.js";
import { getOperationalQualificationStatus } from "./data/workspace-sync.js";
import {
  diagnosticsFromWebUiProjectSummary,
  renderWebUiProjectPanelElement,
  type WebUiProjectAction,
} from "./features/review/webui-project-view.js";
import { relativeSessionAge, sessionCategory } from "./session-view-helpers.js";
import {
  currentPayloadContainerElement,
  hasMountedPayload,
  setPayloadContainer,
  ensureSurface,
  renderPayloadIfNeeded,
  renderSummaryBadge,
  setPayloadMountHost,
  unmountPayload,
} from "./payload-mount.js";
import {
  connectBootstrapWithRetry,
  connectWithRetry,
  advanceAppInstanceGeneration,
  bindAppInstanceCallback,
  cancelReconnect,
  reconnectApp,
  renderApprovalCenterView,
  renderWorkspaceApprovalGate,
  setLifecycleHost,
} from "./connection-lifecycle.js";
import { renderApprovalNotificationInto } from "./approval-notification.js";
import {
  maybeAppendAgentBar,
  maybeRestoreAfterApprovalResolved,
  renderChevron,
  renderReviewCard,
  renderWorkSessionView,
  selectWorkSession,
  setSessionSurfaceHost,
  surfaceNewDirectApproval,
} from "./session-surface.js";
import {
  fetchReviewDiff,
  hydrateWorkSessionSnapshot,
  invalidateHistoricalPendingReviewLoad,
  loadHistoricalPendingReviews,
  queueSessionRehydration,
  reconcileAuthoritativeApprovals,
  rehydrateActiveSessions,
  rehydrateWorkspaceApprovals,
  invalidateMissionCapabilities,
  refreshMission,
  setHydrationHost,
  watchWorkspaceEvents,
} from "./session-hydration.js";
import {
  reduceWorkSessionEvent,
  setReducerHost,
  workspaceEventTargetSessionId,
} from "./workspace-event-reducer.js";
import {
  eventLabel,
  renderMissionPanel,
  setMissionHost,
} from "./mission-panel.js";
import {
  legacyFeedbackState,
  legacyReviewKey,
  parsePolicyApprovalOptions,
  renderApprovalCenterCard,
  renderFeedbackFormForSession,
  renderFeedbackFormForSubmission,
  renderFeedbackSubmitted,
  renderFeedbackSubmittedGlobal,
  renderPolicyApproval,
  reviewCardFromSubmission,
  setFeedbackHost,
} from "./review-feedback.js";
import {
  compareSubmissionAuthority,
  ensureWorkSessionView,
  mergePendingApproval,
  noteSubmission,
  workSessionViews,
} from "./session-views.js";
import {
  AmbiguousMutationError,
  cardFromMeta,
  callServerToolChecked,
  getStructuredContent,
  setServerToolHost,
} from "./server-tool-call.js";
import { classifyMcpFailure, isMcpReconnectFailure } from "./mcp-failure.js";
import {
  handleApprovalRequiredToolResult,
  isMinimalConditionalExecutionCard,
} from "./features/approvals/approval-surface-controller.js";

let app: App | null = null;
let disposeAppEventListeners: (() => void) | undefined;
let connected = false;
let connectionError: string | null = null;
type ConnectionState = "CONNECTING" | "CONNECTED" | "DEGRADED" | "RECONNECTING" | "DISCONNECTED";
let connectionState: ConnectionState = "CONNECTING";
let reconnectPromise: Promise<void> | null = null;
let bootPromise: Promise<void> | null = null;
let bootstrapStage = "module-load";
let hostContext: HostContext | undefined;

// Durable UI state.
let activeWorkspaceId: string | null = null;
const snapshotHydrations = new Map<string, Promise<void>>();
let selectedWorkSessionId: string | null = null;
// P0.3: the surface the reviewer was on before a direct approval pulled them
// into the approval center; restored once every center approval resolves.
// Decision logic lives in approval-attention.ts; pendingApprovalReturnSessionId
// mirrors approvalAttention for the render paths.
let pendingApprovalReturnSessionId: string | null = null;
let approvalAttention: ApprovalAttentionState = initialApprovalAttentionState;
// Approvals whose "new" attention decision already ran; the workspace event
// stream can redeliver the same row after reconnect and must not re-yank.
const approvalAttentionDelivered = new Set<string>();
const workspaceApprovalConfirmations = new Set<string>();
// P0: approvals whose truncated command preview the reviewer explicitly
// acknowledged; cleared per session lifetime, never persisted.
const truncationAcknowledgedApprovals = new Set<string>();
// A message mutation that lost its response is intentionally not made
// clickable again until the authoritative session projection has been
// refreshed. This keeps a transport retry from becoming a second mutation.
const messageMutationOutcomeUnknown = new Set<string>();
// P1: approval-recovery control-plane health. Rehydration stays resilient,
// but the exact failure mode must stay visible instead of silently swallowed.
type ApprovalRecoveryState = "healthy" | "recovering" | "degraded" | "forbidden" | "disconnected";
let approvalRecoveryState: ApprovalRecoveryState = "healthy";
let lastToolCard: ToolResultCard | null = null;
let peerStatusPageHistory: PeerStatusProjection[] = [];
let peerStatusLoading = false;
let peerStatusError: string | null = null;
let peerStatusReconcilingJobId: string | null = null;
let peerStatusCancellingJobId: string | null = null;
let rehydrationPromise: Promise<void> | null = null;
let rehydrationRequested = false;
let lastSuccessfulHydrationAt: string | null = null;
let historicalPendingReviewsLoaded = false;
let historicalPendingReviewsLoading = false;
let historicalPendingReviewsCursor: { updatedAt: string; sessionId: string } | null = null;

// View-local UI state (replaced the previous globals).
let expanded = false;
let reviewFilesExpanded = false;
let errorMessage: string | null = null;
let agentBar: HTMLElement | null = null;

let currentWorkSessionDom: WorkSessionDom | null = null;
let renderedSurfaceKey: string | null = null;
let currentLegacyReviewDom: LegacyReviewDom | null = null;

let renderQueued = false;

interface FocusSnapshot {
  key: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
}

function captureFocusSnapshot(): FocusSnapshot | undefined {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !appRoot.contains(active)) return undefined;
  const key = active.dataset.focusKey;
  if (!key) return undefined;
  const selectable = active as HTMLInputElement | HTMLTextAreaElement;
  return {
    key,
    selectionStart: "selectionStart" in selectable ? selectable.selectionStart : undefined,
    selectionEnd: "selectionEnd" in selectable ? selectable.selectionEnd : undefined,
  };
}

function restoreFocusSnapshot(snapshot: FocusSnapshot | undefined): void {
  if (!snapshot) return;
  const target = [...appRoot.querySelectorAll<HTMLElement>("[data-focus-key]")]
    .find((candidate) => candidate.dataset.focusKey === snapshot.key);
  if (!target || target.hasAttribute("disabled")) return;
  target.focus({ preventScroll: true });
  const selectable = target as HTMLInputElement | HTMLTextAreaElement;
  if (snapshot.selectionStart !== undefined && "setSelectionRange" in selectable) {
    try { selectable.setSelectionRange(snapshot.selectionStart ?? 0, snapshot.selectionEnd ?? snapshot.selectionStart ?? 0); } catch { /* non-text controls */ }
  }
}

let heartbeatRefreshTimer: ReturnType<typeof setInterval> | undefined;
// Current-bound handler refs for the replacement App; stale instance closures
// are never copied directly onto the replacement.
const toolResultHandlerRef: { current?: (result: unknown) => void } = {};
const hostContextHandlerRef: { current?: (ctx: unknown) => void } = {};
const teardownHandlerRef: { current?: () => Promise<unknown> | void } = {};

function attachAppEventListeners(target: App): () => void {
  const onToolResult = bindAppInstanceCallback((result) => {
    toolResultHandlerRef.current?.(result);
  });
  const onHostContextChanged = bindAppInstanceCallback((context) => {
    hostContextHandlerRef.current?.(context);
  });
  target.addEventListener("toolresult", onToolResult);
  target.addEventListener("hostcontextchanged", onHostContextChanged);
  // ext-apps 1.7.5 implements removeEventListener through ProtocolWithEvents,
  // but its App declaration omits the inherited public method.
  const removeListener = (target as unknown as {
    removeEventListener: (event: string, listener: (params: never) => void) => void;
  }).removeEventListener;
  return () => {
    removeListener.call(target, "toolresult", onToolResult as (params: never) => void);
    removeListener.call(target, "hostcontextchanged", onHostContextChanged as (params: never) => void);
  };
}

function syncHeartbeatRefreshTimer(): void {
  const view = selectedWorkSessionId ? workSessionViews.get(selectedWorkSessionId) : undefined;
  if (view?.lastHeartbeatAt && !heartbeatRefreshTimer) {
    heartbeatRefreshTimer = setInterval(() => scheduleRender(), 5_000);
    heartbeatRefreshTimer.unref?.();
  } else if (!view?.lastHeartbeatAt && heartbeatRefreshTimer) {
    clearInterval(heartbeatRefreshTimer);
    heartbeatRefreshTimer = undefined;
  }
}

function scheduleRender(): void {
  if (renderQueued) return;
  renderQueued = true;
  const flush = () => {
    renderQueued = false;
    renderNow();
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(flush);
  else setTimeout(flush, 0);
}

// One generation-controlled workspace watcher multiplexes all sessions. A
// parked review therefore does not reserve its own long-poll connection.
let workspaceWatcherGeneration = 0;
let workspaceEventCursor = 0;

const uiTestMode = Boolean((globalThis as { __KONTROL_UI_TEST_MODE__?: boolean }).__KONTROL_UI_TEST_MODE__);
const maybeAppRoot = typeof document === "undefined" ? null : document.querySelector<HTMLElement>("#app");
if (!maybeAppRoot && !uiTestMode) {
  throw new Error("Missing #app root element.");
}
const appRoot = maybeAppRoot ?? document.createElement("div");

type UiTestAppFactory = () => App;
const uiTestAppFactory = (globalThis as {
  __KONTROL_UI_TEST_APP_FACTORY__?: UiTestAppFactory;
}).__KONTROL_UI_TEST_APP_FACTORY__;

setLifecycleHost({
    app: () => app,
    isConnected: () => connected,
    connectApp: async () => {
      if (!app) throw new Error("The MCP host connection is unavailable.");
      await app.connect();
    },
    getHostContext: () => app?.getHostContext(),
    setHostContext: (v) => { hostContext = v as HostContext | undefined; },
    recreateApp: async () => {
      const previous = app as (App & { close?: () => Promise<void> }) | null;
      advanceAppInstanceGeneration();
      disposeAppEventListeners?.();
      disposeAppEventListeners = undefined;
      try { await previous?.close?.(); } catch { /* the failed transport is already being replaced */ }
      const replacement = (uiTestAppFactory?.() ?? new App(
        { name: "kontrol-tool-cards", version: "0.4.0" },
        {},
      )) as App;
      installAppErrorHandler(replacement);
      disposeAppEventListeners = attachAppEventListeners(replacement);
      replacement.onteardown = bindAppInstanceCallback(async () => {
        await teardownHandlerRef.current?.();
        return {};
      });
      app = replacement;
    },
    applyHostContext,
    setConnected: (v) => { connected = v; },
    connectionState: () => connectionState,
    setConnectionState: (v) => { connectionState = v as ConnectionState; },
    getConnectionError: () => connectionError,
    setConnectionError: (v) => { connectionError = v; },
    bumpWorkspaceWatcherGeneration: () => { workspaceWatcherGeneration += 1; },
    getActiveWorkspaceId: () => activeWorkspaceId,
    approvalRecoveryState: () => approvalRecoveryState,
    setApprovalRecoveryState: (v) => { approvalRecoveryState = v; },
    queueSessionRehydration,
    scheduleRender: () => scheduleRender(),
    selectWorkSession,
    replaceSurfaceChildren: (...children) => { appRoot.replaceChildren(...children); },
    maybeAppendAgentBar,
    renderEmpty,
    getErrorMessage: () => errorMessage,
  });

  // Host bindings are installed at module scope, not inside boot(): the
// DOM test harness (and any uiTestMode embedder) drives render/reducer paths
// directly without booting a transport.
  setServerToolHost({
    getApp: () => app,
    reconnect: (reason) => reconnectApp(reason),
  });

  setSessionSurfaceHost({
    getApp: () => app,
    scheduleRender: () => scheduleRender(),
    uiMutationsAllowed,
    newClientMutationId,
    getActiveWorkspaceId: () => activeWorkspaceId,
    getSelectedWorkSessionId: () => selectedWorkSessionId,
    setSelectedWorkSessionId: (v) => { selectedWorkSessionId = v; },
    getApprovalAttention: () => approvalAttention,
    setApprovalAttention: (v) => { approvalAttention = v; },
    getApprovalAttentionReturnSessionId: () => approvalAttention.returnSessionId,
    setPendingApprovalReturnSessionId: (v) => { pendingApprovalReturnSessionId = v; },
    approvalAttentionDelivered,
    getCurrentWorkSessionDom: () => currentWorkSessionDom,
    setCurrentWorkSessionDom: (v) => { currentWorkSessionDom = v; },
    getCurrentLegacyReviewDom: () => currentLegacyReviewDom,
    setCurrentLegacyReviewDom: (v) => { currentLegacyReviewDom = v; },
    replaceSurfaceChildren: (...children) => { appRoot.replaceChildren(...children); },
    appendSurface: (child) => { appRoot.append(child); },
    surfaceContains: (el) => appRoot.contains(el),
    getExpanded: () => expanded,
    setExpanded: (v) => { expanded = v; },
    getReviewFilesExpanded: () => reviewFilesExpanded,
    setReviewFilesExpanded: (v) => { reviewFilesExpanded = v; },
    getAgentBar: () => agentBar,
    setAgentBar: (v) => { agentBar = v; },
    messageMutationOutcomeUnknown,
    rehydrationPromise: () => rehydrationPromise,
    reconnect: (reason) => reconnectApp(reason),
    queueSessionRehydration,
    callServerToolChecked,
    selectWorkSession,
    setSelectionAttention: (workSessionId, isCenter) => {
      approvalAttention = selectionChanged(approvalAttention, workSessionId, isCenter);
      pendingApprovalReturnSessionId = approvalAttention.returnSessionId;
    },
    reviewerInputHasFocus,
    getLastSuccessfulHydrationAt: () => lastSuccessfulHydrationAt,
    connected: () => connected,
    connectionState: () => connectionState,
    render: () => render(),
    historicalPendingReviewsLoaded: () => historicalPendingReviewsLoaded,
    historicalPendingReviewsLoading: () => historicalPendingReviewsLoading,
    historicalPendingReviewsCursor: () => historicalPendingReviewsCursor,
    reviewCardFromSubmission,
    getLastToolCard: () => lastToolCard,
    setLastToolCard: (v) => { lastToolCard = v; },
    getErrorMessage: () => errorMessage,
    setErrorMessage: (v) => { errorMessage = v; },
  });

  setPayloadMountHost({
    getLastToolCard: () => lastToolCard,
    getHostContext: () => hostContext,
    getErrorMessage: () => errorMessage,
    renderedSurfaceKey: () => renderedSurfaceKey,
    setRenderedSurfaceKey: (v) => { renderedSurfaceKey = v; },
    setCurrentWorkSessionDom: (v) => { currentWorkSessionDom = v as WorkSessionDom | null; },
  });

  setHydrationHost({
    getApp: () => app,
    scheduleRender: () => scheduleRender(),
    getActiveWorkspaceId: () => activeWorkspaceId,
    getSelectedWorkSessionId: () => selectedWorkSessionId,
    setSelectedWorkSessionId: (v) => { selectedWorkSessionId = v; },
    workspaceWatcherGeneration: () => workspaceWatcherGeneration,
    bumpWorkspaceWatcherGeneration: () => { workspaceWatcherGeneration += 1; },
    workspaceEventCursor: () => workspaceEventCursor,
    setWorkspaceEventCursor: (v) => { workspaceEventCursor = v; },
    rehydrationRequested: () => rehydrationRequested,
    setRehydrationRequested: (v) => { rehydrationRequested = v; },
    rehydrationPromise: () => rehydrationPromise,
    setRehydrationPromise: (v) => { rehydrationPromise = v; },
    lastSuccessfulHydrationAt: () => lastSuccessfulHydrationAt,
    setLastSuccessfulHydrationAt: (v) => { lastSuccessfulHydrationAt = v; },
    historicalPendingReviewsLoaded: () => historicalPendingReviewsLoaded,
    setHistoricalPendingReviewsLoaded: (v) => { historicalPendingReviewsLoaded = v; },
    historicalPendingReviewsLoading: () => historicalPendingReviewsLoading,
    setHistoricalPendingReviewsLoading: (v) => { historicalPendingReviewsLoading = v; },
    historicalPendingReviewsCursor: () => historicalPendingReviewsCursor,
    setHistoricalPendingReviewsCursor: (v) => { historicalPendingReviewsCursor = v; },
    approvalRecoveryState: () => approvalRecoveryState,
    setApprovalRecoveryState: (v) => { approvalRecoveryState = v; },
    approvalAttentionDelivered,
    setErrorMessage: (v) => { errorMessage = v; },
    render: () => render(),
    connected: () => connected,
    noteHydrationFailure: (message) => {
      connectionState = connected ? "DEGRADED" : "RECONNECTING";
      connectionError = message;
      render();
    },
    messageMutationOutcomeUnknown,
    surfaceNewDirectApproval,
    maybeRestoreAfterApprovalResolved,
    uiMutationsAllowed,
  });

  setReducerHost({
    getApp: () => app,
    getActiveWorkspaceId: () => activeWorkspaceId,
    messageMutationOutcomeUnknown,
    refreshMission,
    callServerToolChecked,
    render: () => render(),
    setErrorMessage: (v) => { errorMessage = v; },
    requestReviewerActionsRefresh: () => { queueSessionRehydration(); },
  });

  setMissionHost({
    scheduleRender: () => scheduleRender(),
    newClientMutationId,
    callServerToolChecked,
    getApp: () => app,
    refreshMission,
    hydrateWorkSessionSnapshot: (view) => hydrateWorkSessionSnapshot(view),
    uiMutationsAllowed,
  });

  setFeedbackHost({
    getApp: () => app,
    render: () => render(),
    scheduleRender: () => scheduleRender(),
    uiMutationsAllowed,
    newClientMutationId,
    activateWorkspace,
    renderEmpty,
    hydrateWorkSessionSnapshot: (view) => hydrateWorkSessionSnapshot(view),
    workspaceApprovalConfirmations,
    truncationAcknowledgedApprovals,
    getActiveWorkspaceId: () => activeWorkspaceId,
    getSelectedWorkSessionId: () => selectedWorkSessionId,
    setSelectedWorkSessionId: (v) => { selectedWorkSessionId = v; },
    setLastToolCard: (v) => { lastToolCard = v; },
    replaceSurfaceChildren: (...children) => { appRoot.replaceChildren(...children); },
    maybeAppendAgentBar: () => maybeAppendAgentBar(),
    rehydrateWorkspaceApprovals: (workspaceId) => { void rehydrateWorkspaceApprovals(workspaceId); },
  });

if (!uiTestMode) void boot().catch(reportBootstrapFailure);

async function boot(): Promise<void> {
  if (bootPromise) return bootPromise;
  bootPromise = bootInternal().finally(() => { bootPromise = null; });
  return bootPromise;
}

async function bootInternal(): Promise<void> {
  render();

  bootstrapStage = "app-create";
  app = uiTestAppFactory?.() ?? new App(
      { name: "kontrol-tool-cards", version: "0.4.0" },
      {},
    );
  installAppErrorHandler(app);

  const handleToolResult = (result: Parameters<NonNullable<App["ontoolresult"]>>[0]) => {
    const structuredContent = getStructuredContent<Partial<ToolResultCard>>(result);
    const metaCard = cardFromMeta(result);
    const card = metaCard
      ? { ...structuredContent, ...metaCard }
      : structuredContent;
    const structured = card && !card.payload?.content?.length && result.content.length > 0
      ? { ...card, payload: { ...card.payload, content: result.content } }
      : card;
    const tool = toolNameFromResult(result, structuredContent, metaCard);

    if (!tool || !isToolResultCard(structured)) {
      lastToolCard = null;
      selectedWorkSessionId = null;
      expanded = false;
      reviewFilesExpanded = false;
      errorMessage = "No result card is available for this tool result.";
      render();
      return;
    }

    // Activation results mount the existing Workspace App only as the
    // MCP Apps message bridge for the authenticated WebUI conversation. They
    // do not create or select a reviewer-specific screen; the event watcher
    // recovers queued packets and the model uses the ordinary handoff tools.
    if (
      (tool === "activate_review_thread" || tool === "reattach_review_thread") &&
      typeof structured.workspaceId === "string" &&
      typeof structured.reviewThreadId === "string"
    ) {
      activateWorkspace(structured.workspaceId);
      lastToolCard = null;
      expanded = false;
      reviewFilesExpanded = false;
      errorMessage = null;
      scheduleRender();
      return;
    }

    // open_workspace carries the currently opened workspace ID.
    if (tool === "open_workspace" && structured.workspaceId) {
      activateWorkspace(structured.workspaceId);
    }

    // P0.2: any tool result that carries a workspace ID bootstraps workspace
    // context — not just open_workspace. A freshly (re)mounted tool-card
    // iframe can otherwise receive a valid approval_required bash/write/edit
    // result while activeWorkspaceId is still null, and without an active
    // workspace the app never starts rehydration, pending-approval listing,
    // or the event watcher: the model sees "approval required" while the
    // reviewer sees nothing. The invariant is that an approval result alone
    // must be sufficient to surface the approval UI.
    const resultWorkspaceId = structured.workspaceId;
    if (
      typeof resultWorkspaceId === "string" &&
      resultWorkspaceId.length > 0 &&
      activeWorkspaceId !== resultWorkspaceId
    ) {
      activateWorkspace(resultWorkspaceId);
    }

    // Conditional-approval surface controller: ingest policy-blocked
    // approval_required results directly into the workspace approval center
    // and rehydrate authoritative options/lifecycle immediately.
    const approvalMount = handleApprovalRequiredToolResult(tool, structured, resultWorkspaceId, {
      surfaceNewDirectApproval,
      rehydrateWorkspaceApprovals: (wsId) => { void rehydrateWorkspaceApprovals(wsId); },
      getSelectedWorkSessionId: () => selectedWorkSessionId,
    });
    if (approvalMount.handled) {
      if (approvalMount.mountedDirectApproval) {
        lastToolCard = { ...structured, tool };
        expanded = false;
        reviewFilesExpanded = false;
        errorMessage = null;
        scheduleRender();
        return;
      }
      scheduleRender();
    }

    // Agent run (submit_to_coding_agent) and review (submit_for_review) cards
    // drive the work-session view model.
    if (tool === "submit_to_coding_agent" || isReviewTool(tool)) {
      const wsId =
        (structured as { workSessionId?: string }).workSessionId ??
        (structured as { summary?: { sessionId?: string } }).summary?.sessionId;

      if (wsId) {
        const workspaceSessionId = (structured as { workspaceSessionId?: string }).workspaceSessionId;
        if (workspaceSessionId && activeWorkspaceId !== workspaceSessionId) {
          activateWorkspace(workspaceSessionId);
        }
        ensureWorkSessionView(
          wsId,
          workspaceSessionId ?? activeWorkspaceId ?? "",
          (structured as { runId?: string }).runId ?? "",
        );
        selectWorkSession(wsId);
        lastToolCard = null;
        expanded = false;
        reviewFilesExpanded = false;
        errorMessage = null;
        scheduleRender();
        return;
      }
    }

    // Any other tool result is a transient card. It must not discard the active
    // work-session selection; session recovery and supervision should remain
    // anchored even when unrelated tool cards arrive.
    lastToolCard = { ...structured, tool };
    if (tool === "list_peer_status") {
      peerStatusPageHistory = [((structured.summary ?? {}) as PeerStatusProjection)];
      peerStatusLoading = false;
      peerStatusError = null;
    }
    expanded = isShellTool(tool) && structured.summary?.running === true;
    reviewFilesExpanded = false;
    errorMessage = null;
    render();
  };

  toolResultHandlerRef.current = (result) => {
    handleToolResult(result as Parameters<NonNullable<App["ontoolresult"]>>[0]);
  };

  const handleHostContext = (ctx: unknown) => {
    hostContext = { ...hostContext, ...(ctx as Record<string, unknown>) };
    applyHostContext();
    renderPayloadIfNeeded();
  };
  hostContextHandlerRef.current = handleHostContext;
  disposeAppEventListeners = attachAppEventListeners(app);

  const handleTeardown = async () => {
    cancelReconnect();
    connected = false;
    connectionState = "DISCONNECTED";
    workspaceWatcherGeneration += 1;
    disposeAppEventListeners?.();
    disposeAppEventListeners = undefined;
    // Preserve the last authoritative projection, draft, selection, and
    // review state while a replacement App/transport is negotiated. The
    // replacement connection rehydrates before mutations are enabled.
    app = null;
    return {};
  };
  teardownHandlerRef.current = handleTeardown;
  app.onteardown = bindAppInstanceCallback(handleTeardown);

  bootstrapStage = "app-connect";
  await connectBootstrapWithRetry();
  bootstrapStage = "connected";
  render();
}

function formatBootstrapDiagnostic(stage: string, error: unknown): string {
  const errorName = error instanceof Error ? error.name : "UnknownError";
  const errorMessage = error instanceof Error ? error.message : String(error);
  const documentBuildId = typeof document === "undefined" ? undefined : document.documentElement?.dataset.kontrolBuildId;
  const buildId = (globalThis as { __KONTROL_WORKSPACE_APP_BUILD_ID__?: string }).__KONTROL_WORKSPACE_APP_BUILD_ID__
    ?? documentBuildId
    ?? "unavailable";
  return [
    "Workspace App could not connect to the MCP host.",
    `Stage: ${stage}`,
    `Error: ${errorName}: ${errorMessage}`,
    "App version: 0.4.0",
    `Build: ${buildId}`,
    `Time: ${new Date().toISOString()}`,
  ].join("\n");
}

function reportBootstrapFailure(error: unknown): void {
  connected = false;
  connectionState = "DISCONNECTED";
  connectionError = formatBootstrapDiagnostic(bootstrapStage, error);
  errorMessage = connectionError;
  renderConnectionError(connectionError);
  if (app) {
    // Keep a bounded recovery window after bootstrap's initial attempts. If
    // the host has removed the channel, onteardown clears `app` and cancels it.
    void connectWithRetry(error).catch((retryError) => {
      if (!app) return;
      connectionError = formatBootstrapDiagnostic("host-transport", retryError);
      connectionState = "DISCONNECTED";
      connected = false;
      renderConnectionError(connectionError);
    });
  }
}

function installAppErrorHandler(target: App): void {
  // The ext-apps runtime exposes this callback, while the checked-in SDK
  // declaration currently omits it. Keep the narrow cast local to the bridge.
  (target as App & { onerror?: (error: unknown) => void }).onerror = bindAppInstanceCallback((error) => {
    const failure = classifyMcpFailure(error);
    const message = formatBootstrapDiagnostic(connected ? "host-transport" : bootstrapStage, error);
    connectionError = message;
    if (!isMcpReconnectFailure(failure)) {
      render();
      return;
    }
    if (!connected) {
      connectionState = "DISCONNECTED";
      for (const view of workSessionViews.values()) invalidateMissionCapabilities(view, "Disconnected from server.");
      errorMessage = message;
      renderConnectionError(message);
      return;
    }
    connectionState = "DEGRADED";
    for (const view of workSessionViews.values()) invalidateMissionCapabilities(view, "Connection degraded; reconnecting.");
    render();
    void reconnectApp({ failure, cause: error }).catch(() => undefined);
  });
}

function activateWorkspace(newWorkspaceId: string): void {
  if (activeWorkspaceId !== newWorkspaceId) {
    invalidateHistoricalPendingReviewLoad();
    activeWorkspaceId = newWorkspaceId;
    historicalPendingReviewsLoaded = false;
    historicalPendingReviewsLoading = false;
    historicalPendingReviewsCursor = null;
    // P0.5 isolation invariant: a workspace transition must start on the
    // new workspace's own surface. Old-workspace state is kept internally
    // for a fast return but can never render under the new selection.
    invalidateSelectionForWorkspaceTransition();
    workspaceWatcherGeneration += 1;
    workspaceEventCursor = 0;
  }
  // P0 #3: When workspace becomes known, trigger rehydration.
  queueSessionRehydration();
}

/**
 * P0.5 isolation invariant: on a workspace transition, drop the selection if
 * it belongs to another workspace (including another workspace's approval
 * center). Rehydration selects the newest session of the new workspace.
 * Old-workspace state stays in memory for a fast return but is unselectable
 * while another workspace is active.
 */
function invalidateSelectionForWorkspaceTransition(): void {
  approvalAttention = workspaceTransitioned(approvalAttention);
  pendingApprovalReturnSessionId = approvalAttention.returnSessionId;
  if (!selectedWorkSessionId) return;
  if (isApprovalCenterId(selectedWorkSessionId)) {
    selectedWorkSessionId = null;
    return;
  }
  const view = workSessionViews.get(selectedWorkSessionId);
  if (!view || view.workspaceSessionId !== activeWorkspaceId) selectedWorkSessionId = null;
}

function reviewerInputHasFocus(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement)) return false;
  // Focus outside the app root (a torn-down surface, another document) is not
  // live reviewer input: it must not suppress the approval auto-switch and
  // bury the pending approval behind a stale banner (B.5).
  return appRoot.contains(active);
}

function applyHostContext(): void {
  if (hostContext?.theme) applyDocumentTheme(hostContext.theme);
  if (hostContext?.styles?.variables) {
    applyHostStyleVariables(hostContext.styles.variables);
  }
  if (hostContext?.styles?.css?.fonts) {
    applyHostFonts(hostContext.styles.css.fonts);
  }
  const insets = hostContext?.safeAreaInsets;
  if (!insets) return;
  document.body.style.padding = `${insets.top}px ${insets.right}px ${insets.bottom}px ${insets.left}px`;
}

function render(): void {
  scheduleRender();
}

function uiMutationsAllowed(): boolean {
  // A reconnect is not complete when the MCP socket is back: the durable
  // workspace/session projection must be refreshed first. Keep every mutation
  // disabled during that handoff so a user cannot race an authoritative
  // reconciliation with a second click.
  return connected && connectionState === "CONNECTED" && Boolean(app) && !rehydrationPromise;
}

function newClientMutationId(): string {
  const randomUUID = globalThis.crypto?.randomUUID?.();
  return `ui_${randomUUID ?? `${Date.now()}_${Math.random().toString(16).slice(2)}`}`;
}

function renderNow(): void {
  const focus = captureFocusSnapshot();
  try {
    renderNowInternal();
    const qualStatus = getOperationalQualificationStatus();
    if (qualStatus && appRoot) {
      const shell = appRoot.querySelector(".shell");
      if (shell && !shell.querySelector(".operational-qualification-panel")) {
        shell.append(renderOperationalQualificationPanel(qualStatus));
      }
    }
  } finally {
    restoreFocusSnapshot(focus);
    syncHeartbeatRefreshTimer();
  }
}

function renderNowInternal(): void {
  const view = selectedWorkSessionId ? workSessionViews.get(selectedWorkSessionId) : undefined;
  // P0.5 isolation invariant: a selection from another workspace must never
  // render here, even if its view is still resident for a fast return.
  const selectedViewIsCurrentWorkspace = view && (view.workspaceSessionId === activeWorkspaceId
    || (isApprovalCenterId(view.workSessionId) && view.workSessionId === approvalCenterId(activeWorkspaceId)));
  // Explicit approval-center navigation is a deliberate reviewer action, not
  // a lower-priority generic card: an already-selected ordinary work session
  // must never suppress it (it renders as soon as the center card is handled).
  const explicitApprovalCenterCard = lastToolCard?.tool === "open_approval_center";
  // Preserve the last authoritative projection while a transport reconnects.
  // The projection is read-only until the connection is healthy again; wiping
  // it here made a short tunnel flap look like data loss and encouraged users
  // to repeat mutations whose outcome was still unknown.
  if (selectedViewIsCurrentWorkspace && !explicitApprovalCenterCard) {
    if (isApprovalCenterId(view.workSessionId)) {
      renderApprovalCenterView(view);
      return;
    }
    renderWorkSessionView(view);
    return;
  }

  if (!connected) {
    if (connectionError && connectionState === "DISCONNECTED") {
      renderConnectionError(connectionError);
    } else {
      renderEmpty(connectionState === "RECONNECTING" ? `Reconnecting to host… ${connectionError ?? ""}` : "Connecting to host...");
    }
    return;
  }

  if (!lastToolCard) {
    if (renderWorkspaceApprovalGate()) return;
    renderEmpty(errorMessage ?? "Waiting for a tool result.", errorMessage ? "error" : "muted");
    return;
  }

  const card = lastToolCard;
  ensureSurface(`tool:${card.tool}`);
  if (card.tool === "list_peer_status") {
    const currentProjection = (card.summary ?? {}) as PeerStatusProjection;
    const panel = renderPeerStatusPanel(currentProjection, {
      previousAvailable: peerStatusPageHistory.length > 1,
      loading: peerStatusLoading,
      reconcilingJobId: peerStatusReconcilingJobId,
      cancellingJobId: peerStatusCancellingJobId,
      error: peerStatusError,
      previous: () => {
        if (peerStatusLoading || peerStatusPageHistory.length < 2 || lastToolCard?.tool !== "list_peer_status") return;
        peerStatusPageHistory.pop();
        lastToolCard = { ...lastToolCard, summary: peerStatusPageHistory[peerStatusPageHistory.length - 1] };
        peerStatusError = null;
        render();
      },
      next: (cursor) => {
        if (peerStatusLoading || lastToolCard?.tool !== "list_peer_status") return;
        peerStatusLoading = true;
        peerStatusError = null;
        render();
        void callServerToolChecked({ name: "list_peer_status", arguments: { cursor, limit: 20 } }, { retry: "safe" })
          .then((result) => {
            if (lastToolCard?.tool !== "list_peer_status") return;
            const projection = result.structuredContent as PeerStatusProjection | undefined;
            if (!projection || !Array.isArray(projection.jobs)) {
              throw new Error("The peer status response did not include a job page.");
            }
            peerStatusPageHistory.push(projection);
            lastToolCard = { ...lastToolCard, summary: projection };
            peerStatusLoading = false;
            render();
          })
          .catch((error) => {
            if (lastToolCard?.tool !== "list_peer_status") return;
            peerStatusLoading = false;
            peerStatusError = error instanceof Error ? error.message : String(error);
            render();
          });
      },
      reconcile: (jobId, expectedFailure) => {
        if (peerStatusLoading || peerStatusReconcilingJobId || lastToolCard?.tool !== "list_peer_status") return;
        peerStatusReconcilingJobId = jobId;
        peerStatusError = null;
        render();
        void callServerToolChecked({
          name: "reconcile_peer_job_result",
          arguments: { jobId, expectedFailure, clientMutationId: newClientMutationId() },
        }, { retry: "reconcile" })
          .then(async (result) => {
            if (result.isError) throw new Error(result.content?.map((item) => item.type === "text" ? item.text : "").join("\n") || "Peer result recovery was rejected.");
            const refreshed = await callServerToolChecked({ name: "list_peer_status", arguments: { limit: 20 } }, { retry: "safe" });
            const projection = refreshed.structuredContent as PeerStatusProjection | undefined;
            if (!projection || !Array.isArray(projection.jobs)) throw new Error("Peer status refresh did not return a job page.");
            peerStatusPageHistory[peerStatusPageHistory.length - 1] = projection;
            lastToolCard = { ...lastToolCard!, tool: "list_peer_status", summary: projection };
            peerStatusReconcilingJobId = null;
            peerStatusError = null;
            render();
          })
          .catch((error) => {
            peerStatusReconcilingJobId = null;
            peerStatusError = error instanceof Error ? error.message : String(error);
            if (lastToolCard?.tool !== "list_peer_status") {
              lastToolCard = { tool: "list_peer_status", summary: currentProjection } as ToolResultCard;
            }
            render();
          });
      },
      cancel: (jobId) => {
        if (peerStatusLoading || peerStatusCancellingJobId || lastToolCard?.tool !== "list_peer_status") return;
        peerStatusCancellingJobId = jobId;
        peerStatusError = null;
        render();
        void callServerToolChecked({
          name: "cancel_peer_job",
          arguments: { jobId, clientMutationId: newClientMutationId() },
        }, { retry: "reconcile" })
          .then(async (result) => {
            if (result.isError) throw new Error(result.content?.map((item) => item.type === "text" ? item.text : "").join("\n") || "Peer job cancellation was rejected.");
            const refreshed = await callServerToolChecked({ name: "list_peer_status", arguments: { limit: 20 } }, { retry: "safe" });
            const projection = refreshed.structuredContent as PeerStatusProjection | undefined;
            if (!projection || !Array.isArray(projection.jobs)) throw new Error("Peer status refresh did not return a job page.");
            peerStatusPageHistory[peerStatusPageHistory.length - 1] = projection;
            lastToolCard = { ...lastToolCard!, tool: "list_peer_status", summary: projection };
            peerStatusCancellingJobId = null;
            peerStatusError = null;
            render();
          })
          .catch((error) => {
            peerStatusCancellingJobId = null;
            peerStatusError = error instanceof Error ? error.message : String(error);
            render();
          });
      },
    });
    appRoot.replaceChildren(panel);
    mountApprovalNotificationToShell();
    return;
  }
  if (card.tool === "ingress_management") {
    const panel = renderIngressManagementPanel(card.summary ?? {}, {
      manage: async (action, profileId, preferredEndpointIds) => {
        try {
          const result = await callServerToolChecked({
            name: "ingress_management",
            arguments: {
              action,
              ...(profileId ? { profileId } : {}),
              ...(preferredEndpointIds ? { preferredEndpointIds } : {}),
              ...(action === "inspect" ? {} : { confirm: true }),
            },
          }, { retry: action === "inspect" ? "safe" : "reconcile" });
          const projection = result.structuredContent as Record<string, unknown> | undefined;
          if (!projection) throw new Error("The ingress server returned no authoritative status projection.");
          lastToolCard = { ...lastToolCard!, summary: projection };
          errorMessage = null;
        } catch (error) {
          errorMessage = error instanceof Error ? error.message : String(error);
        }
        render();
      },
    }, errorMessage);
    appRoot.replaceChildren(panel);
    mountApprovalNotificationToShell();
    return;
  }
  const WEBUI_PROJECT_TOOLS = new Set([
    "list_webui_project_bindings",
    "ensure_webui_project_binding",
    "attach_existing_webui_project",
    "sync_webui_project_context",
    "refresh_webui_project_binding",
    "reconcile_webui_project_binding",
    "detach_webui_project_binding",
  ]);
  if (WEBUI_PROJECT_TOOLS.has(card.tool)) {
    const summaryObj = (card.summary ?? {}) as Record<string, unknown>;
    const diagnostics = diagnosticsFromWebUiProjectSummary(summaryObj);
    const runWebUiAction = async (action: WebUiProjectAction) => {
      try {
        const bindingId = diagnostics.binding?.id;
        const workspaceProjectId = diagnostics.localProjectId;
        let toolName = "list_webui_project_bindings";
        let args: Record<string, unknown> = {};
        if (action === "create_project") {
          toolName = "ensure_webui_project_binding";
          args = { workspaceProjectId, browserProfileId: diagnostics.browserProfileId, allowCreate: true };
        } else if (action === "attach_existing") {
          toolName = "attach_existing_webui_project";
          args = { workspaceProjectId, browserProfileId: diagnostics.browserProfileId };
        } else if (action === "sync_managed_context") {
          toolName = "sync_webui_project_context";
          args = { bindingId };
        } else if (action === "refresh_reverify") {
          toolName = "refresh_webui_project_binding";
          args = { bindingId };
        } else if (action === "reconcile_uncertain") {
          toolName = "reconcile_webui_project_binding";
          args = { bindingId };
        } else if (action === "detach_rebind") {
          toolName = "detach_webui_project_binding";
          args = { bindingId };
        }
        const actionResult = await callServerToolChecked(
          { name: toolName, arguments: args },
          { retry: action === "refresh_reverify" ? "safe" : "reconcile" },
        );
        if (actionResult.isError) {
          throw new Error(actionResult.content?.map((item) => item.type === "text" ? item.text : "").join("\n") || `Action ${action} failed.`);
        }
        // Rehydrate authoritative binding list after any operator action.
        const refreshed = await callServerToolChecked(
          { name: "list_webui_project_bindings", arguments: workspaceProjectId ? { workspaceProjectId } : {} },
          { retry: "safe" },
        );
        const projection = (refreshed.structuredContent ?? actionResult.structuredContent) as Record<string, unknown> | undefined;
        if (projection) {
          lastToolCard = { ...lastToolCard!, summary: projection };
        }
        errorMessage = null;
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
      }
      render();
    };
    const panel = renderWebUiProjectPanelElement(diagnostics, { onAction: (action) => { void runWebUiAction(action); } }, errorMessage);
    appRoot.replaceChildren(panel);
    mountApprovalNotificationToShell();
    return;
  }
  const PARTICIPANT_TOOLS = new Set([
    "list_participants",
    "inspect_participant",
    "approve_participant_enrollment",
    "grant_participant_capabilities",
    "revoke_participant",
  ]);
  if (PARTICIPANT_TOOLS.has(card.tool)) {
    const refreshParticipants = async () => {
      try {
        const refreshed = await callServerToolChecked({ name: "list_participants", arguments: {} }, { retry: "safe" });
        const projection = refreshed.structuredContent as ParticipantsPanelProjection | undefined;
        if (projection) lastToolCard = { ...lastToolCard!, tool: "list_participants", summary: projection };
        errorMessage = null;
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
      }
      render();
    };
    const panel = renderParticipantsPanel((card.summary ?? {}) as ParticipantsPanelProjection, {
      canAdminister: true,
      error: errorMessage,
      onRefresh: () => { void refreshParticipants(); },
      onApprove: (p) => {
        void callServerToolChecked({
          name: "approve_participant_enrollment",
          arguments: { participantId: p.participantId, grantedCapabilities: p.advertisedCapabilities },
        }, { retry: "reconcile" }).then(() => refreshParticipants());
      },
      onRevoke: (p) => {
        void callServerToolChecked({
          name: "revoke_participant",
          arguments: { participantId: p.participantId, reason: "Revoked from Workspace App" },
        }, { retry: "reconcile" }).then(() => refreshParticipants());
      },
    });
    appRoot.replaceChildren(panel);
    mountApprovalNotificationToShell();
    return;
  }
  const display = getToolDisplay(card);
  if (card.tool === "open_approval_center") {
    renderApprovalCenterCard(card);
    return;
  }
  if (isReviewTool(card.tool)) {
    renderReviewCard(card, display);
    return;
  }

  const isConditionalExecutionSuccess = isMinimalConditionalExecutionCard(card);

  const expandable = isExpandableCard(card);
  const main = element("main", { className: "shell" });
  const section = element("section", {
    className: isConditionalExecutionSuccess
      ? `tool-card ${display.tone} tool-card-minimal`
      : `tool-card ${display.tone}`,
  });
  if (isConditionalExecutionSuccess) {
    section.dataset.rendererMode = "conditional_approval_minimal";
  }
  const button = element("button", {
    className: "tool-header",
    type: "button",
    ariaExpanded: String(expanded),
    disabled: !expandable,
  });

  if (expandable) {
    button.addEventListener("click", () => {
      expanded = !expanded;
      render();
    });
  }

  const icon = element("span", { className: "tool-icon", ariaHidden: "true" });
  icon.innerHTML = display.icon;

  const toolMain = element("span", { className: "tool-main" });
  const title = element("span", { className: "tool-title", text: display.title });
  const label = element("span", {
    className: "tool-label",
    text: display.label,
    title: display.label,
  });
  toolMain.append(title, label);

  button.append(
    icon,
    toolMain,
    renderSummaryBadge(card),
    renderChevron(expanded, expandable),
  );
  section.append(button);

  if (expanded) {
    const body = element("div", { className: "tool-body" });
    setPayloadContainer(body);
    section.append(body);
  }

  main.append(section);
  appRoot.replaceChildren(main);
  mountApprovalNotificationToShell();
  maybeAppendAgentBar();
  renderPayloadIfNeeded();
}

function renderEmpty(message: string, tone: "muted" | "error" = "muted"): void {
  ensureSurface(`empty:${tone}:${message}`);
  const main = element("main", { className: "shell" });
  main.append(element("section", { className: `empty ${tone}`, text: message }));
  appRoot.replaceChildren(main);
  mountApprovalNotificationToShell();
  maybeAppendAgentBar();
}

/**
 * B.2: the shared pending-approval notification belongs to the shell root
 * (which survives re-renders), so it renders on tool-card surfaces too — an
 * approval that arrives while a generic tool card, panel, or empty surface is
 * displayed must not be silently invisible, must not steal reviewer input
 * focus, and must not be rebuilt out from under a focused notice button.
 */
function mountApprovalNotificationToShell(): void {
  renderApprovalNotificationInto(appRoot, {
    activeWorkspaceId,
    visibleApprovalCount: 0,
    onOpen: (centerWorkSessionId) => selectWorkSession(centerWorkSessionId),
  });
}

function renderConnectionError(message: string): void {
  ensureSurface(`connection-error:${message}`);
  const main = element("main", { className: "shell" });
  const section = element("section", { className: "empty error" });
  section.append(element("div", { text: message }));
  const retry = element("button", { className: "notice-action", type: "button", text: "Reconnect" });
  retry.addEventListener("click", () => {
    retry.disabled = true;
    if (app) {
      void reconnectApp(message).catch(() => undefined);
    } else {
      void boot().catch(() => undefined);
    }
  });
  section.append(retry);
  main.append(section);
  appRoot.replaceChildren(main);
  mountApprovalNotificationToShell();
  maybeAppendAgentBar();
}


// Kept behind an explicit global test switch so jsdom can exercise the same
// incremental workspace surface without opening an MCP transport. Production
// boot remains side-effectful only in the browser entrypoint above.
export { AmbiguousMutationError } from "./server-tool-call.js";

export const __workspaceAppTest = {
  ensureWorkSessionView,
  renderWorkSessionView,
  sessionCategory,
  renderNow,
  reduceWorkSessionEvent,
  workspaceEventTargetSessionId,
  boot,
  callServerToolChecked,
  getConnectionState: () => connectionState,
  getLastSuccessfulHydrationAt: () => lastSuccessfulHydrationAt,
  getWorkSessionView: (sessionId: string) => workSessionViews.get(sessionId),
  getActiveWorkspaceId: () => activeWorkspaceId,
  getSelectedWorkSessionId: () => selectedWorkSessionId,
  getLastToolCard: () => lastToolCard,
  activateWorkspace,
  surfaceNewDirectApproval,
  surfaceNewDirectApprovalResolved: (workspaceId: string) => maybeRestoreAfterApprovalResolved(workspaceId),
  selectWorkSession,
  reconcileAuthoritativeApprovals,
  loadHistoricalPendingReviews,
  isHistoricalPendingReviewsLoading: () => historicalPendingReviewsLoading,
  getApprovalRecoveryState: () => approvalRecoveryState,
};
