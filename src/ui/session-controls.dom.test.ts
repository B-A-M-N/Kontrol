/**
 * Focused UI/control regression suite for the Workspace human-control layer.
 * This suite exists because the pre-existing suites all passed while
 * reviewerActions projected the wrong submission status: it drives the real
 * render/controller/reducer modules with jsdom and an authoritative fake host.
 */
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const jsdom = new JSDOM("<!doctype html><html><body><div id=app></div></body></html>", { url: "http://localhost/" });
for (const [name, value] of Object.entries({
  window: jsdom.window,
  document: jsdom.window.document,
  HTMLElement: jsdom.window.HTMLElement,
  Element: jsdom.window.Element,
  Node: jsdom.window.Node,
  HTMLButtonElement: jsdom.window.HTMLButtonElement,
  HTMLSelectElement: jsdom.window.HTMLSelectElement,
})) {
  Object.defineProperty(globalThis, name, { configurable: true, value });
}
const dom = { cleanup: () => jsdom.window.close() };

const { setServerToolHost } = await import("./server-tool-call.js");
const { setFeedbackHost } = await import("./features/feedback-host.js");
const { setReducerHost, reduceWorkSessionEvent } = await import("./workspace-event-reducer.js");
const { ensureWorkSessionView, workSessionViews } = await import("./session-views.js");
const { renderFeedbackFormForSubmission } = await import("./features/review/feedback-view.js");
const { renderSessionControls } = await import("./features/session-controls/session-controls-view.js");
const { renderReviewRoutePanel } = await import("./features/review-route/review-route-view.js");
const { getCancelState } = await import("./features/session-controls/cancel-controller.js");
const { getHandoffState } = await import("./features/session-controls/handoff-controller.js");
const { getReviewRouteUiState } = await import("./features/review-route/review-route-controller.js");

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

let mutationsAllowed = true;
let hydrations = 0;
let authoritativeStatus = "awaiting_review";
let authoritativeActions: any = undefined;
let authoritativeReviewLoop: any = undefined;
let authoritativeHandoffTransfer: any = undefined;
let routeStatus: { configured: boolean; status?: string; revision?: number; routeEpoch?: number } = { configured: false };
let ambiguousTools = new Set<string>();
const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];

const actionsFor = (overrides: Partial<any> = {}) => ({
  approve: { enabled: true },
  requestChanges: { enabled: true },
  reject: { enabled: true },
  cancel: { enabled: true, confirmationRequired: true },
  handoff: { enabled: false, reason: "Submission awaiting review" },
  configureReviewRoute: { enabled: true },
  ...overrides,
});

const applyAuthoritative = (view: any) => {
  view.status = authoritativeStatus;
  view.reviewerActions = authoritativeActions;
  view.reviewerActionsStale = false;
  // The fake server's snapshot reflects the durable route status, so a
  // successful pause/resume reads back its authoritative revision here.
  view.reviewLoop = routeStatus.configured
    ? {
        ...view.reviewLoop,
        routeId: view.reviewLoop?.routeId ?? "route-1",
        status: routeStatus.status ?? view.reviewLoop?.status,
        mode: view.reviewLoop?.mode ?? "isolated_review",
        completedReviewRounds: view.reviewLoop?.completedReviewRounds ?? 0,
        admittedReviewRounds: view.reviewLoop?.admittedReviewRounds ?? 0,
        maxReviewRounds: view.reviewLoop?.maxReviewRounds ?? 3,
        revision: routeStatus.revision ?? view.reviewLoop?.revision,
        routeEpoch: routeStatus.routeEpoch ?? view.reviewLoop?.routeEpoch,
      }
    : authoritativeReviewLoop;
  view.handoffTransfer = authoritativeHandoffTransfer;
};

const fakeApp = {
  callServerTool: async (req: { name: string; arguments?: Record<string, unknown> }) => {
    calls.push({ name: req.name, arguments: req.arguments ?? {} });
    if (ambiguousTools.has(req.name)) throw new Error("response was lost");
    if (req.name === "get_review_loop_status") return { structuredContent: { ...routeStatus } };
    if (req.name === "discover_agents") {
      return { structuredContent: { agents: [
        { name: "hermes", role: "agent", alive: true, healthy: true, dispatchable: true },
        { name: "muse", role: "agent", alive: true, healthy: true, dispatchable: true },
        { name: "chatgpt", role: "webui", alive: true, healthy: true, dispatchable: true },
      ] } };
    }
    if (req.name === "pause_review_loop") {
      routeStatus = { configured: true, status: "paused", revision: 8, routeEpoch: 2 };
      return { structuredContent: { status: "paused", revision: 8, routeEpoch: 2 } };
    }
    if (req.name === "resume_review_loop") {
      routeStatus = { configured: true, status: "active", revision: 9, routeEpoch: 2 };
      return { structuredContent: { status: "active", revision: 9, routeEpoch: 2 } };
    }
    return { structuredContent: { status: "ok" } };
  },
};

setServerToolHost({ getApp: () => fakeApp as never, reconnect: async () => undefined });
setFeedbackHost({
  hydrateWorkSessionSnapshot: async (view: any) => { hydrations += 1; applyAuthoritative(view); },
  getApp: () => fakeApp as never,
  render: () => undefined,
  scheduleRender: () => undefined,
  uiMutationsAllowed: () => mutationsAllowed,
  newClientMutationId: () => "mut-" + (calls.length + 1),
  activateWorkspace: () => undefined,
  renderEmpty: () => undefined,
  workspaceApprovalConfirmations: new Set<string>(),
  getActiveWorkspaceId: () => "ws-1",
  getSelectedWorkSessionId: () => "session-1",
  setSelectedWorkSessionId: () => undefined,
  setLastToolCard: () => undefined,
  replaceSurfaceChildren: () => undefined,
  maybeAppendAgentBar: () => undefined,
  rehydrateWorkspaceApprovals: () => undefined,
});
setReducerHost({
  getApp: () => fakeApp as never,
  refreshMission: async () => undefined,
  callServerToolChecked: fakeApp.callServerTool as never,
  getActiveWorkspaceId: () => "ws-1",
  messageMutationOutcomeUnknown: new Set<string>(),
  render: () => undefined,
  setErrorMessage: () => undefined,
  requestReviewerActionsRefresh: () => { /* bounded refresh is a no-op in this harness */ },
});

const mkView = (id: string) => {
  const view = ensureWorkSessionView(id, "ws-1", "run-1");
  view.status = "in_progress";
  view.reviewerActions = actionsFor();
  view.reviewerActionsStale = false;
  view.handoffTransfer = undefined;
  view.reviewLoop = undefined;
  view.notice = undefined;
  return view;
};
const container = () => document.createElement("div");
const buttons = (root: HTMLElement) => [...root.querySelectorAll("button")] as HTMLButtonElement[];
const byText = (root: HTMLElement, text: string) => buttons(root).find((b) => (b.textContent ?? "").includes(text));

try {
  // ── pending submission => review actions available ──
  {
    const view = mkView("session-pending");
    view.status = "awaiting_review";
    const form = renderFeedbackFormForSubmission(view, {
      submissionId: "sub-1", sessionId: view.workSessionId, submissionNumber: 1,
      status: "pending", patch: "", files: [], fileCount: 0, additions: 1, removals: 0,
    });
    assert.equal(byText(form, "Approve")?.disabled, false, "approve governed by server projection");
    assert.equal(byText(form, "Request Changes")?.disabled, false);
    assert.equal(byText(form, "Reject")?.disabled, false);

    view.reviewerActions = actionsFor({
      approve: { enabled: false, reason: "Review handoff is not claimed by this reviewer." },
    });
    const blocked = renderFeedbackFormForSubmission(view, {
      submissionId: "sub-1", sessionId: view.workSessionId, submissionNumber: 1,
      status: "pending", patch: "", files: [], fileCount: 0, additions: 1, removals: 0,
    });
    assert.equal(byText(blocked, "Approve")?.disabled, true, "disabled reason from server disables the button");
    assert.match(byText(blocked, "Approve")?.title ?? "", /not claimed/);
    assert.equal(byText(blocked, "Request Changes")?.disabled, false, "reasons are per-action");
  }

  // ── lifecycle: in-progress Cancel, cancelling, terminal ──
  {
    const view = mkView("session-lifecycle");
    view.reviewerActions = actionsFor({ approve: { enabled: false }, requestChanges: { enabled: false }, reject: { enabled: false }, handoff: { enabled: true } });
    const inProgress = container();
    renderSessionControls(inProgress, view);
    assert.ok(byText(inProgress, "Cancel Session"), "in-progress task shows Cancel");
    assert.ok(byText(inProgress, "Hand off next continuation"), "handoff label states NEXT continuation");
    assert.equal(inProgress.textContent?.includes("Session handed off"), false, "no premature completion claim");

    view.status = "cancelling";
    const cancelling = container();
    renderSessionControls(cancelling, view);
    assert.equal(byText(cancelling, "Cancel Session"), undefined, "no second Cancel while cancelling");
    assert.match(cancelling.textContent ?? "", /Cancellation in progress/);

    view.status = "cancelled";
    view.reviewerActions = actionsFor({
      approve: { enabled: false }, requestChanges: { enabled: false }, reject: { enabled: false },
      cancel: { enabled: false, confirmationRequired: true }, handoff: { enabled: false },
      configureReviewRoute: { enabled: false },
    });
    const terminal = container();
    renderSessionControls(terminal, view);
    assert.equal(terminal.hidden, true, "terminal session has no lifecycle controls");
  }

  // ── handoff request + durable progression ──
  {
    const view = mkView("session-handoff");
    view.reviewerActions = actionsFor({
      approve: { enabled: false }, requestChanges: { enabled: false }, reject: { enabled: false }, handoff: { enabled: true },
    });
    reduceWorkSessionEvent(view.workSessionId, {
      seq: 1, id: "e1", type: "session.handoff", sessionId: view.workSessionId, createdAt: "2026-01-01T00:00:00Z",
      payload: { transferId: "t-1", toAgent: "hermes", fromAgent: "muse", state: "requested" },
    });
    assert.equal(view.handoffTransfer?.state, "requested");
    assert.match(view.notice?.message ?? "", /requested/);
    assert.doesNotMatch(view.notice?.message ?? "", /Session handed off/);

    const states = ["quiescing_source", "destination_ready", "committed", "blocked"];
    let seq = 2;
    const rendered: string[] = [];
    for (const state of states) {
      reduceWorkSessionEvent(view.workSessionId, {
        seq: seq++, id: "e" + seq, type: "session.handoff.state", sessionId: view.workSessionId, createdAt: "2026-01-01T00:00:00Z",
        payload: { transferId: "t-1", toAgent: "hermes", state, ...(state === "blocked" ? { detail: "Destination adapter identity changed." } : {}) },
      });
      const panel = container();
      renderSessionControls(panel, view);
      rendered.push(panel.textContent ?? "");
    }
    assert.match(rendered[0], /Waiting for source worker to quiesce/);
    assert.match(rendered[1], /Destination accepted transfer/);
    assert.match(rendered[2], /Complete/);
    assert.match(rendered[3], /Blocked/);
    assert.match(rendered[3], /Destination adapter identity changed/);
    assert.equal(getHandoffState(view.workSessionId), "idle", "settled transfer clears controller state");
  }

  // ── ambiguous cancel / handoff recovery controls ──
  {
    const view = mkView("session-ambiguous");
    view.reviewerActions = actionsFor({
      approve: { enabled: false }, requestChanges: { enabled: false }, reject: { enabled: false }, handoff: { enabled: true },
    });
    // Drive the controllers through their public ambiguous path via a real
    // failed mutation, then assert a refresh control appears.
    ambiguousTools = new Set(["cancel_work_session"]);
    const submitted = await import("./features/session-controls/cancel-controller.js");
    await submitted.submitCancelSession(view);
    assert.equal(getCancelState(view.workSessionId), "outcome_unknown");
    const panel = container();
    renderSessionControls(panel, view);
    assert.ok(byText(panel, "Refresh cancellation state"), "ambiguous cancel exposes refresh, not retry");

    view.handoffTransfer = undefined;
    ambiguousTools = new Set(["handoff_work_session"]);
    const handoff = await import("./features/session-controls/handoff-controller.js");
    await handoff.submitHandoffSession(view, "hermes", undefined);
    assert.equal(getHandoffState(view.workSessionId), "outcome_unknown");
    const handoffPanel = container();
    renderSessionControls(handoffPanel, view);
    assert.ok(byText(handoffPanel, "Refresh state"), "ambiguous handoff exposes refresh");
    ambiguousTools = new Set();
  }

  // ── review route: no route => Configure; active => Pause; pause => Resume ──
  {
    const view = mkView("session-route");
    authoritativeReviewLoop = undefined;
    authoritativeActions = actionsFor();
    const noRoute = container();
    renderReviewRoutePanel(noRoute, view);
    assert.match(noRoute.textContent ?? "", /Manual review/);
    assert.ok(byText(noRoute, "Configure routing"), "no route exposes Configure routing");

    routeStatus = { configured: true, status: "active", revision: 7, routeEpoch: 2 };
    view.reviewLoop = {
      routeId: "route-1", status: "active", mode: "isolated_review",
      completedReviewRounds: 1, admittedReviewRounds: 1, maxReviewRounds: 3,
      revision: 7, routeEpoch: 2, deliveryTransport: "mcp_app",
    };
    view.reviewerActions = actionsFor({
      pauseReviewRoute: { enabled: true, expectedRevision: 7 },
      resumeReviewRoute: { enabled: false, expectedRevision: 7 },
      approve: { enabled: false }, requestChanges: { enabled: false }, reject: { enabled: false },
    });
    authoritativeReviewLoop = view.reviewLoop;
    authoritativeActions = { ...view.reviewerActions };
    const preActions = view.reviewerActions;
    const preHydrations = hydrations;
    const active = container();
    renderReviewRoutePanel(active, view);
    const pause = byText(active, "Pause");
    assert.ok(pause, "active route shows Pause");
    assert.ok(byText(active, "Disable"), "active route shows Configure/Disable surface");
    // The render cache key includes the route controller state: a container
    // rendered while idle must re-render once the controller goes submitting.
    const routeCacheCheck = container();
    renderSessionControls(routeCacheCheck, view);
    assert.equal(byText(routeCacheCheck, "Pause")?.disabled, false, "idle pause is enabled");
    pause!.click();
    renderSessionControls(routeCacheCheck, view);
    assert.equal(byText(routeCacheCheck, "Pause")?.disabled, true, "submitting route state invalidates the render cache");
    await tick();
    const pauseCall = calls.filter((c) => c.name === "pause_review_loop").at(-1);
    assert.equal(pauseCall?.arguments.expectedRevision, 7, "uses reviewerActions.expectedRevision, not local state");
    assert.equal(view.reviewLoop?.status, "paused", "successful pause consumes authoritative status");
    assert.equal(view.reviewLoop?.revision, 8, "successful pause consumes fresh revision");
    assert.equal(view.reviewerActions !== preActions, true, "stale action projection replaced by authoritative hydration");
    assert.equal(hydrations > preHydrations, true, "a snapshot refresh followed the successful mutation");

    authoritativeReviewLoop = view.reviewLoop;
    authoritativeActions = actionsFor({
      pauseReviewRoute: { enabled: false, expectedRevision: 8 },
      resumeReviewRoute: { enabled: true, expectedRevision: 8 },
      approve: { enabled: false }, requestChanges: { enabled: false }, reject: { enabled: false },
    });
    applyAuthoritative(view);
    const paused = container();
    renderReviewRoutePanel(paused, view);
    assert.ok(byText(paused, "Resume"), "paused route shows Resume");

    // Ambiguous pause must reconcile, not resend.
    routeStatus = { configured: true, status: "paused", revision: 10, routeEpoch: 2 };
    ambiguousTools = new Set(["pause_review_loop"]);
    const beforeAmbiguous = calls.filter((c) => c.name === "pause_review_loop").length;
    await (await import("./features/review-route/review-route-controller.js")).submitReviewRouteMutation(view, {
      name: "pause_review_loop", args: { expectedRevision: 8 }, expected: "paused",
      successMessage: "Review routing paused.", ambiguousMessage: "Reconcile before retrying.",
    });
    ambiguousTools = new Set();
    const afterAmbiguous = calls.filter((c) => c.name === "pause_review_loop").length;
    assert.equal(afterAmbiguous, beforeAmbiguous + 1, "only the original attempt was sent; ambiguous completion is not blindly resent");
    assert.equal(getReviewRouteUiState(view.workSessionId), "idle", "authoritative reconciliation clears unknown state");
    assert.equal(view.reviewLoop?.revision, 10, "reconciled revision is authoritative");
    assert.ok(calls.some((c) => c.name === "get_review_loop_status"), "ambiguous pause probed authoritative status");
  }

  // ── mutations disabled => every human control disabled ──
  {
    mutationsAllowed = false;
    const view = mkView("session-disabled");
    view.reviewerActions = actionsFor({ handoff: { enabled: true } });
    const panel = container();
    renderSessionControls(panel, view);
    assert.ok(buttons(panel).every((b) => b.disabled), "no enabled human mutation while mutations are disabled");
    mutationsAllowed = true;
  }

  // ── mission controls remain separate ──
  {
    const view = mkView("session-mission");
    view.reviewerActions = actionsFor({ handoff: { enabled: true } });
    assert.equal(view.mission, undefined, "ordinary session has no mission packet");
    const noMission = container();
    renderSessionControls(noMission, view);
    assert.equal(noMission.textContent?.includes("supervisor"), false, "no supervisor controls without mission");
    view.mission = {} as any;
    const withMission = container();
    renderSessionControls(withMission, view);
    assert.equal(withMission.textContent?.includes("supervisor"), false, "mission controls are rendered by mission-panel, not session-controls");
  }

  workSessionViews.clear();
  console.log("session-controls.dom.test.ts: all assertions passed");
} finally {
  dom.cleanup();
}
process.exit(0);
