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

  // ── MCP origin review UI fed from a REAL get_work_session_snapshot response (Corrective Review 95884e88 Item 1) ──
  {
    const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const rawTmpRoot = mkdtempSync(join(tmpdir(), "kontrol-dom-real-snap-"));
    const tmpRoot = typeof realpathSync.native === "function" ? realpathSync.native(rawTmpRoot) : realpathSync(rawTmpRoot);
    const prevAppHtmlPath = process.env.KONTROL_WORKSPACE_APP_HTML_PATH;
    const placeholderHtmlPath = join(tmpRoot, "workspace-app.html");
    writeFileSync(placeholderHtmlPath, "<!doctype html><html><body></body></html>\n", "utf8");
    if (!process.env.KONTROL_WORKSPACE_APP_HTML_PATH) {
      process.env.KONTROL_WORKSPACE_APP_HTML_PATH = placeholderHtmlPath;
    }

    const { Client, InMemoryTransport } = await import("@modelcontextprotocol/client");
    const { openDatabase } = await import("../db/client.js");
    const { loadConfig } = await import("../config.js");
    const { WorkspaceRegistry } = await import("../workspaces.js");
    const { createWorkspaceStore } = await import("../workspace-store.js");
    const { createReviewCheckpointManager } = await import("../review-checkpoints.js");
    const { ProcessSessionManager } = await import("../process-sessions.js");
    const { createWorkSessionManager } = await import("../work-sessions.js");
    const { createAgentRegistryManager } = await import("../acp-registry.js");
    const { createEventStore } = await import("../event-log.js");
    const { createContinuationManager } = await import("../continuation.js");
    const { createDispatchOutbox } = await import("../dispatch-outbox.js");
    const { createReviewWorkflowService } = await import("../review-workflow.js");
    const { createReviewRouteStore } = await import("../review-handoff/route-store.js");
    const { createReviewThreadStore } = await import("../review-thread/thread-store.js");
    const { createMutationReceiptStore } = await import("../mutation-receipts.js");
    const { createMcpServer } = await import("../mcp/workspace-server.js");
    const { defaultLiveWaiters } = await import("../bridge/shared.js");
    const { setHydrationHost } = await import("./data/hydration-host.js");
    const { hydrateWorkSessionSnapshot } = await import("./data/workspace-sync.js");

    const wsDir = join(tmpRoot, "ws");
    const stateDir = join(tmpRoot, "state");
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(wsDir, "app.ts"), "export const x = 1;\n", "utf8");

    const db = openDatabase(stateDir);
    const cfg = loadConfig({ ...process.env, KONTROL_ALLOWED_ROOTS: tmpRoot, KONTROL_STATE_DIR: stateDir, KONTROL_WIDGETS: "off", KONTROL_AUTH_MODE: "tunnel", KONTROL_POLICY_MODE: "allow", KONTROL_LOG_LEVEL: "error" });
    const workspaces = new WorkspaceRegistry(cfg, createWorkspaceStore(db));
    const checkpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(tmpRoot, "snaps") });
    const processes = new ProcessSessionManager();
    const workSessions = createWorkSessionManager(db);
    const agentRegistry = createAgentRegistryManager(db);
    const eventStore = createEventStore(db);
    const continuations = createContinuationManager(db);
    const outbox = createDispatchOutbox(db);
    const reviewRoutes = createReviewRouteStore(db);
    const reviewThreads = createReviewThreadStore(db);
    const receipts = createMutationReceiptStore(db);
    const reviewWorkflow = createReviewWorkflowService({
      db, workspaces, workSessions, eventStore, continuationManager: continuations,
      agentRegistry, reviewCheckpoints: checkpoints, dispatchOutbox: outbox, reviewRoutes,
    });

    const connectReal = async (ctx: any) => {
      const srv = createMcpServer(
        cfg, workspaces, checkpoints, processes, workSessions, agentRegistry, eventStore,
        continuations, outbox, {} as never, undefined, undefined, undefined, ctx,
        reviewWorkflow, defaultLiveWaiters, undefined, undefined, undefined, undefined,
        db, receipts, undefined, undefined, undefined, reviewRoutes, undefined,
        undefined, undefined, undefined, reviewThreads,
      );
      const cli = new Client({ name: "dom-real", version: "1.0.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([srv.connect(st), cli.connect(ct)]);
      return {
        call: (name: string, args: Record<string, unknown>) => cli.callTool({ name, arguments: args }) as Promise<any>,
        close: async () => { await cli.close(); await srv.close(); },
      };
    };

    const clientA = await connectReal({ authenticatedRole: "client", authenticatedPrincipalId: "dom-agent-a", authSource: "oauth", mcpSessionId: "dom-a" });
    const clientB = await connectReal({ authenticatedRole: "client", authenticatedPrincipalId: "dom-agent-b", authSource: "oauth", mcpSessionId: "dom-b" });
    const reviewer = await connectReal({
      authenticatedRole: "reviewer", authenticatedPrincipalId: "dom-reviewer", authSource: "tunnel_reviewer",
      trustedOwnerContextId: "dom-owner", reviewerContextId: "dom-rev-ctx", reviewerContextScope: "scoped",
      globalRecoveryCapability: true, mcpSessionId: "dom-rev",
    });
    const deliveryScoped = await connectReal({
      authenticatedRole: "client", authenticatedPrincipalId: "dom-delivery-client", authSource: "oauth",
      mcpSessionId: "dom-delivery",
    });

    try {
      const wsRes = await clientA.call("open_workspace", { path: wsDir });
      const workspaceId = String(wsRes.structuredContent.workspaceId);
      const started = await clientA.call("start_work_session", {
        workspaceId, task: "DOM snapshot reassignment test", reviewTarget: "native_reviewer",
      });
      const sessionId = String(started.structuredContent.sessionId);
      const originAId = String(started.structuredContent.originId);

      // Issue valid accepted invitation for B AND an expired invitation (must be omitted from snapshot!)
      const invValid = await reviewer.call("create_origin_transfer_invitation", {
        workSessionId: sessionId, expectedSourceGeneration: 1, reason: "Transfer to specialist B",
      });
      const invId = String(invValid.structuredContent.invitationId);
      const invToken = String(invValid._meta.hostTransferInvitation.invitationToken);
      const accB = await clientB.call("accept_origin_transfer_invitation", {
        invitationId: invId, invitationToken: invToken, workerIdentity: { harness: "codex-cli", model: "gpt-5" },
      });
      const originBId = String(accB.structuredContent.originId);

      // Seed an expired accepted invitation to verify snapshot excludes it!
      const invExp = await reviewer.call("create_origin_transfer_invitation", {
        workSessionId: sessionId, expectedSourceGeneration: 1, reason: "Expired invite",
      });
      const invExpId = String(invExp.structuredContent.invitationId);
      await clientB.call("accept_origin_transfer_invitation", {
        invitationId: invExpId, invitationToken: String(invExp._meta.hostTransferInvitation.invitationToken),
      });
      db.sqlite.prepare("update origin_transfer_invitations set expires_at = '2020-01-01T00:00:00.000Z' where id = ?").run(invExpId);

      writeFileSync(join(wsDir, "app.ts"), "export const x = 2;\n", "utf8");
      const subRes = await clientA.call("submit_for_review", {
        sessionId,
        originId: originAId,
        implementationReport: {
          conclusion: "Updated app.ts export x to 2 for enforced DOM snapshot reassignment test.",
          scope: ["app.ts"],
          changes: [{ file: "app.ts", description: "Updated export x from 1 to 2.", rationale: "Satisfies task contract for DOM reassignment verification." }],
          verification: [{ check: "git status", outcome: "passed", evidenceReferences: ["git status: clean"], summary: "Verified change in workspace." }],
          remainingIssues: [],
          limitations: [],
          recommendedNextSteps: ["Review diff and test reassignment picker."],
        },
      });
      assert.equal(subRes.isError, undefined, `submit failed: ${JSON.stringify(subRes)}`);

      // Wire real snapshot hydration into the UI modules!
      const realBridgeCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
      let proxyToRealFeedback = false;
      const realUiApp = {
        callServerTool: async (req: { name: string; arguments?: Record<string, unknown> }) => {
          realBridgeCalls.push({ name: req.name, arguments: req.arguments ?? {} });
          if (req.name === "get_work_session_snapshot") {
            return reviewer.call("get_work_session_snapshot", req.arguments ?? {});
          }
          if (req.name === "get_review_submission") {
            return { structuredContent: { patch: "", files: [] } };
          }
          if (req.name === "provide_review_feedback" && proxyToRealFeedback) {
            return reviewer.call("provide_review_feedback", req.arguments ?? {});
          }
          return { structuredContent: { status: "ok" } };
        },
      };
      setServerToolHost({ getApp: () => realUiApp as never, reconnect: async () => undefined });
      setHydrationHost({
        getApp: () => realUiApp as never,
        connected: () => true,
        getActiveWorkspaceId: () => workspaceId,
        historicalPendingReviewsLoaded: () => true,
        historicalPendingReviewsLoading: () => false,
        setHistoricalPendingReviewsLoading: () => undefined,
        historicalPendingReviewsCursor: () => undefined,
        setHistoricalPendingReviewsCursor: () => undefined,
        setHistoricalPendingReviewsLoaded: () => undefined,
        rehydrationPromise: () => null,
        setRehydrationPromise: () => undefined,
        rehydrationRequested: () => false,
        setRehydrationRequested: () => undefined,
        messageMutationOutcomeUnknown: new Set<string>(),
        render: () => undefined,
        scheduleRender: () => undefined,
      } as any);
      setFeedbackHost({
        hydrateWorkSessionSnapshot: (v: any) => hydrateWorkSessionSnapshot(v),
        getApp: () => realUiApp as never,
        render: () => undefined,
        scheduleRender: () => undefined,
        uiMutationsAllowed: () => true,
        newClientMutationId: () => "dom-mut-" + (realBridgeCalls.length + 1),
        activateWorkspace: () => undefined,
        renderEmpty: () => undefined,
        workspaceApprovalConfirmations: new Set<string>(),
        getActiveWorkspaceId: () => workspaceId,
        getSelectedWorkSessionId: () => sessionId,
        setSelectedWorkSessionId: () => undefined,
        setLastToolCard: () => undefined,
        replaceSurfaceChildren: () => undefined,
        maybeAppendAgentBar: () => undefined,
        rehydrateWorkspaceApprovals: () => undefined,
      });

      const view = ensureWorkSessionView(sessionId, workspaceId, "");
      await hydrateWorkSessionSnapshot(view);

      // 1. Standalone handoff MUST be disabled while awaiting_review, while
      //    reassignOnChangesRequested MUST be enabled with ONLY the 1 valid accepted invitation!
      assert.equal(view.status, "awaiting_review");
      assert.equal(view.reviewerActions?.handoff.enabled, false, "standalone handoff stays disabled during awaiting_review");
      assert.equal(view.reviewerActions?.reassignOnChangesRequested?.enabled, true, "reassignOnChangesRequested enabled during awaiting_review");
      assert.equal(view.originReturn?.acceptedTransferInvitations?.length, 1, "snapshot lists ONLY accepted unexpired invitations (expired omitted)");
      assert.equal(view.originReturn?.acceptedTransferInvitations?.[0]?.invitationId, invId);

      // Session-controls standalone handoff stays absent/disabled during awaiting_review!
      const ctrlPanel = container();
      renderSessionControls(ctrlPanel, view);
      const standaloneHandoffBtn = byText(ctrlPanel, "Hand off");
      assert.ok(!standaloneHandoffBtn || standaloneHandoffBtn.disabled, "standalone Hand off button absent or disabled in session-controls during awaiting_review");

      const hydratedSub = view.submissions.get(String(subRes.structuredContent.submissionId))!;
      assert.ok(hydratedSub, "real snapshot hydrated latestSubmission");
      const form = renderFeedbackFormForSubmission(view, hydratedSub);
      assert.ok(form.textContent?.includes("Author:"), "renders author metadata");
      assert.ok(form.textContent?.includes("Assignee:"), "renders assignee metadata");

      // 2. Ordinary "Return to submitting agent" sends ZERO handoff fields!
      const returnBtn = byText(form, "Return to submitting agent");
      assert.ok(returnBtn, "renders Return to submitting agent button");
      (form.querySelector("textarea") as HTMLTextAreaElement).value = "Return cleanly to A";
      const beforeReturn = realBridgeCalls.length;
      returnBtn.click();
      await tick();
      await tick();
      const returnCall = realBridgeCalls.slice(beforeReturn).find((c) => c.name === "provide_review_feedback");
      assert.ok(returnCall);
      assert.equal(returnCall.arguments.verdict, "changes_requested");
      assert.equal(returnCall.arguments.handoff, undefined, "ordinary Request Changes sends NO handoff fields");

      // 3. Explicit transfer via <select> invitation picker proxies to REAL server & updates snapshot on reload!
      proxyToRealFeedback = true;
      view.feedbackStateBySubmission.clear();
      await hydrateWorkSessionSnapshot(view);
      const form2 = renderFeedbackFormForSubmission(view, view.submissions.get(hydratedSub.submissionId)!);
      const select = form2.querySelector(".feedback-reassign-invitation") as HTMLSelectElement;
      assert.ok(select && select.options.length === 1, "invitation picker populated from real snapshot (no free-form ID input)");
      assert.equal(form2.querySelector(".feedback-reassign-origin"), null, "free-form origin ID input removed");
      assert.equal(select.value, invId);
      (form2.querySelector("textarea") as HTMLTextAreaElement).value = "Handing off to B via invitation picker";
      const reassignBtn = byText(form2, "Request Changes & Reassign");
      assert.ok(reassignBtn && !reassignBtn.disabled);
      const beforeReassign = realBridgeCalls.length;
      reassignBtn.click();
      await tick();
      await tick();
      await tick();
      const reassignCall = realBridgeCalls.slice(beforeReassign).find((c) => c.name === "provide_review_feedback");
      assert.ok(reassignCall);
      assert.deepEqual(reassignCall.arguments.handoff, {
        invitationId: invId,
        toOriginId: originBId,
        expectedSourceGeneration: 1,
        expectedDestinationGeneration: 1,
        reason: "Transfer to specialist B",
      });

      // Reload/rehydrate from real server -> assignee is now B, invitations list is now empty, status is changes_requested!
      await hydrateWorkSessionSnapshot(view);
      assert.equal(view.status, "changes_requested");
      assert.equal(view.originReturn?.authorOriginId, originAId, "author remains immutable after reload");
      assert.equal(view.originReturn?.assigneeOriginId, originBId, "assignee updated to B after reload");
      assert.equal(view.originReturn?.acceptedTransferInvitations?.length ?? 0, 0, "committed invitation no longer offered after reload");

      // 4. Delivery-scoped client cannot invoke provide_review_feedback reassignment!
      const deniedDeliveryReassign = await deliveryScoped.call("provide_review_feedback", {
        sessionId,
        verdict: "changes_requested",
        comments: "unauthorized reassign",
        handoff: {
          invitationId: invExpId,
          toOriginId: originBId,
          expectedSourceGeneration: 1,
          expectedDestinationGeneration: 1,
        },
      });
      assert.equal(deniedDeliveryReassign.isError, true, "delivery-scoped client denied reassignment");
    } finally {
      await Promise.all([clientA.close(), clientB.close(), reviewer.close(), deliveryScoped.close()]);
      db.close();
      if (prevAppHtmlPath === undefined) delete process.env.KONTROL_WORKSPACE_APP_HTML_PATH;
      else process.env.KONTROL_WORKSPACE_APP_HTML_PATH = prevAppHtmlPath;
      rmSync(tmpRoot, { recursive: true, force: true });
      // Restore fake host for clean shutdown
      setServerToolHost({ getApp: () => fakeApp as never, reconnect: async () => undefined });
    }
  }

  workSessionViews.clear();
  console.log("session-controls.dom.test.ts: all assertions passed");
} finally {
  dom.cleanup();
}
process.exit(0);
