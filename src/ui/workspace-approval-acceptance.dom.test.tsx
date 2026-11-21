// Final acceptance regressions for the workspace approval experience, driven
// through the Workspace App's real render paths and event handlers against
// scripted-but-genuine MCP tool responses:
//   S1 explicit open_approval_center navigation must not be suppressed by an
//      already-selected ordinary work session (spec item 1)
//   S2 a stale pending-approval listing must never erase an approval created
//      after that listing request began, nor resurrect a resolved one
//      (spec item 2)
//   S3 a delayed approval failure must not brand a workspace the reviewer
//      switched to while the request was in flight (spec item 5)
//   S4 the combined acceptance path: pre-selected ordinary session, overlapping
//      asynchronous approval updates, explicit navigation, and exactly one
//      server-authorized decision through the real handlers (spec item 19)
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body><div id=app></div></body></html>", {
  url: "http://localhost/",
});

const globals: Record<string, unknown> = {
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  SVGElement: dom.window.SVGElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  MutationObserver: dom.window.MutationObserver,
  customElements: dom.window.customElements,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
};
for (const [name, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, name, { configurable: true, value });
}
(globalThis as { __KONTROL_UI_TEST_MODE__?: boolean }).__KONTROL_UI_TEST_MODE__ = true;

// ── Fake MCP host with per-workspace approval-listing gates ──
type FakeToolCall = { name: string; arguments?: Record<string, unknown> };
interface ApprovalGate { promise: Promise<void>; resolveWith: (value: { approvals: Array<Record<string, unknown>> }) => void; rejectWith: (message: string) => void }
const fakePendingApprovals = new Map<string, Array<Record<string, unknown>>>();
const fakeSurfaceSessions = new Map<string, Array<Record<string, unknown>>>();
const approvalGates = new Map<string, ApprovalGate>();
const parkedWatchers = new Set<string>();
const toolCalls: FakeToolCall[] = [];
const provideCalls: FakeToolCall[] = [];
const acknowledgeCalls: FakeToolCall[] = [];

function ok(structuredContent: Record<string, unknown>) {
  return { isError: false, content: [], structuredContent };
}

/** Arm a gate that holds the next list_pending_approvals call for one workspace. */
function hangApprovalListing(workspaceId: string): ApprovalGate {
  let resolveWith!: (value: { approvals: Array<Record<string, unknown>> }) => void;
  let rejectWith!: (message: string) => void;
  const promise = new Promise<void>((resolve) => {
    resolveWith = (value) => { fakePendingApprovals.set(workspaceId, value.approvals); resolve(); };
    rejectWith = (message) => { fakeListingErrors.set(workspaceId, message); resolve(); };
  });
  const gate = { promise, resolveWith, rejectWith };
  approvalGates.set(workspaceId, gate);
  return gate;
}
const fakeListingErrors = new Map<string, string>();

function approvalRecord(approvalId: string, workspaceId: string, options?: Array<Record<string, unknown>>) {
  return {
    approvalId,
    workspaceId,
    workspaceSessionId: workspaceId,
    kind: "tool",
    tool: "bash",
    origin: "direct_mcp",
    title: "Approve bash",
    requestedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    options: options ?? [
      { id: "approve", label: "Approve Once", effect: "approve", scope: "once" },
      { id: "approve_workspace", label: "Approve Workspace", effect: "approve", scope: "workspace" },
      { id: "deny", label: "Deny", effect: "deny" },
    ],
    // Authoritative listings carry the server-issued presentation delivery; the
    // UI must report and acknowledge it before a decision is accepted.
    presentation: {
      state: "delivery_pending",
      reviewerContextId: "stateful-reviewer:test",
      deliveryCorrelationId: `apd_${approvalId}`,
      deliveryRequestedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  };
}

function sessionRecord(sessionId: string, workspaceId: string) {
  return {
    sessionId,
    workspaceSessionId: workspaceId,
    status: "in_progress",
    title: `session ${sessionId}`,
    updatedAt: new Date().toISOString(),
    lastSeq: 1,
  };
}

function approvalRequiredToolResult(workspaceId: string, approvalId: string) {
  return {
    _meta: {
      tool: "bash",
      card: {
        tool: "bash",
        workspaceId,
        status: "approval_required",
        approvalId,
        resumeArgument: "approvalResumeId",
        retryable: true,
        rendererAction: "open_approval_center",
        summary: { status: "approval_required", approvalId, command: "env" },
      },
    },
    structuredContent: { result: "Approval required.", status: "approval_required", approvalId, retryable: true },
    content: [{ type: "text", text: "Approval required." }],
  };
}

function approvalCenterToolResult(approvals: Array<Record<string, unknown>>) {
  const workspaces = [...new Set(approvals.map((approval) => String(approval.workspaceId)))].map((workspaceId) => ({ workspaceId, count: approvals.filter((a) => a.workspaceId === workspaceId).length }));
  const workspaceId = approvals.length > 0 ? String(approvals[0].workspaceId) : null;
  return {
    _meta: {
      tool: "open_approval_center",
      card: {
        tool: "open_approval_center",
        summary: { approvals, count: approvals.length, status: "pending", workspaceId, workspaces },
      },
    },
    structuredContent: { approvals, count: approvals.length, workspaceId, workspaces },
    content: [{ type: "text", text: `${approvals.length} pending approval(s).` }],
  };
}

const fakeAppListeners = new Map<string, Set<(params: any) => void>>();
const fakeApp = {
  onteardown: undefined as (() => Promise<unknown>) | undefined,
  addEventListener(event: string, listener: (params: any) => void) {
    const listeners = fakeAppListeners.get(event) ?? new Set();
    listeners.add(listener);
    fakeAppListeners.set(event, listeners);
  },
  removeEventListener(event: string, listener: (params: any) => void) {
    fakeAppListeners.get(event)?.delete(listener);
  },
  emit(event: string, params: unknown) {
    for (const listener of [...(fakeAppListeners.get(event) ?? [])]) listener(params);
  },
  async connect() {},
  getHostContext() { return undefined; },
  async callServerTool(request: { name?: string; arguments?: Record<string, unknown> }) {
    const name = String(request.name ?? "");
    const args = (request.arguments ?? {}) as Record<string, unknown>;
    toolCalls.push({ name, arguments: args });
    const workspaceId = String(args.workspaceId ?? "");
    if (name === "get_workspace_session_surface") {
      if (args.filter === "stale_pending_review") return ok({ lastSeq: 0, sessions: [] });
      return ok({ lastSeq: 10, sessions: fakeSurfaceSessions.get(workspaceId) ?? [] });
    }
    if (name === "list_pending_approvals") {
      const gate = approvalGates.get(workspaceId);
      if (gate) {
        approvalGates.delete(workspaceId);
        await gate.promise;
        const failure = fakeListingErrors.get(workspaceId);
        if (failure) throw new Error(failure);
      }
      return ok({ approvals: fakePendingApprovals.get(workspaceId) ?? [], count: (fakePendingApprovals.get(workspaceId) ?? []).length });
    }
    if (name === "await_workspace_events") {
      if (args.timeoutMs === 0) return ok({ events: [], nextSeq: Number(args.afterSeq ?? 0) });
      if (parkedWatchers.has(workspaceId)) return new Promise<never>(() => {});
      parkedWatchers.add(workspaceId);
      return ok({ events: [], nextSeq: Number(args.afterSeq ?? 0) });
    }
    if (name === "discover_agents") {
      return ok({ agents: [{ name: "hermes-agent", role: "agent", alive: true, healthy: true, dispatchable: true, probeStatus: 200, capabilities: [], checkedAt: new Date().toISOString() }] });
    }
    if (name === "provide_policy_approval") {
      provideCalls.push({ name, arguments: args });
      return ok({ status: "recorded", approvalId: String(args.approvalId ?? "") });
    }
    if (name === "report_approval_presentation") {
      return ok({
        status: "presented",
        approvalId: String(args.approvalId ?? ""),
        presentation: {
          state: "presented",
          reviewerContextId: String(args.reviewerContextId ?? ""),
          deliveryCorrelationId: String(args.deliveryCorrelationId ?? ""),
          presentationCorrelationId: `presentation-${String(args.deliveryCorrelationId ?? "")}`,
          uiGeneration: String(args.uiGeneration ?? ""),
          presentedAt: new Date().toISOString(),
        },
      });
    }
    if (name === "acknowledge_approval_presentation") {
      acknowledgeCalls.push({ name, arguments: args });
      return ok({
        status: "acknowledged",
        approvalId: String(args.approvalId ?? ""),
        presentation: {
          state: "acknowledged",
          reviewerContextId: String(args.reviewerContextId ?? ""),
          deliveryCorrelationId: String(args.deliveryCorrelationId ?? ""),
          presentationCorrelationId: String(args.presentationCorrelationId ?? ""),
          uiGeneration: String(args.uiGeneration ?? ""),
          acknowledgedAt: new Date().toISOString(),
        },
      });
    }
    if (name === "get_work_session_snapshot") {
      return ok({ sessionId: String(args.sessionId ?? ""), workspaceSessionId: "", status: "in_progress", lastSeq: 0, recentActivity: [], hasMission: false, agentMessages: [] });
    }
    if (name === "list_policy_grants") return ok({ grants: [] });
    if (name === "get_approval_status") return ok({ approval: { approvalId: String(args.approvalId ?? ""), found: true, status: "pending", consumed: false } });
    if (name === "claim_review_thread_deliveries") return ok({ messages: [] });
    return ok({});
  },
};

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}
async function waitForAssertion(predicate: () => boolean, message: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await settle();
  assert.ok(predicate(), message);
}
async function freshApp(tag: string): Promise<any> {
  (globalThis as { __KONTROL_UI_TEST_APP_FACTORY__?: () => never }).__KONTROL_UI_TEST_APP_FACTORY__ = () => fakeApp as never;
  // Scenario-local MCP call ledgers: counts and decisions must not carry
  // over from another scenario.
  toolCalls.length = 0;
  provideCalls.length = 0;
  acknowledgeCalls.length = 0;
  approvalGates.clear();
  const mod = await import(`./workspace-app.js?approval-acceptance=${tag}`);
  const harness = (mod as { __workspaceAppTest: any }).__workspaceAppTest;
  await harness.boot();
  return harness;
}
async function releaseApp(): Promise<void> {
  await fakeApp.onteardown?.();
  (globalThis as { __KONTROL_UI_TEST_APP_FACTORY__?: () => never }).__KONTROL_UI_TEST_APP_FACTORY__ = undefined;
}
const centerId = (workspaceId: string) => `__approval_center__:${workspaceId}`;
function approvalEvent(seq: number, approvalId: string, workspaceId: string) {
  return {
    seq,
    id: `approval-event-${seq}`,
    type: "policy.approval_requested",
    sessionId: workspaceId,
    workspaceSessionId: workspaceId,
    payload: {
      approvalId,
      workspaceId,
      tool: "bash",
      origin: "direct_mcp",
      options: [
        { id: "approve", label: "Approve Once", effect: "approve", scope: "once" },
        { id: "deny", label: "Deny", effect: "deny" },
      ],
    },
    createdAt: new Date().toISOString(),
  };
}

// ── S1: explicit open_approval_center navigation must not be suppressed by an
// already-selected ordinary work session. ──
{
  fakeSurfaceSessions.set("ws-nav", [sessionRecord("session-nav", "ws-nav")]);
  fakePendingApprovals.set("ws-nav", [approvalRecord("approval-nav-1", "ws-nav")]);
  const app = await freshApp("s1");
  app.activateWorkspace("ws-nav");
  await waitForAssertion(() => toolCalls.some((call) => call.name === "list_pending_approvals" && call.arguments?.workspaceId === "ws-nav"), "ws-nav hydrates");
  // The reviewer is working in an ordinary work session.
  const session = app.ensureWorkSessionView("session-nav", "ws-nav", "");
  app.selectWorkSession("session-nav");
  await settle();
  assert.equal(app.getSelectedWorkSessionId(), "session-nav", "precondition: an ordinary work session is selected");
  assert.ok(document.querySelector(".session-switcher"), "precondition: the work-session surface is rendered");
  // Explicit approval-center navigation arrives as a tool result.
  fakeApp.emit("toolresult", approvalCenterToolResult([approvalRecord("approval-nav-1", "ws-nav")]));
  await settle();
  await settle();
  assert.equal(
    app.getSelectedWorkSessionId(),
    centerId("ws-nav"),
    "an already-selected work session must not suppress open_approval_center navigation",
  );
  assert.ok(
    document.body.textContent?.includes("Workspace approvals"),
    "the approval center surface renders on explicit navigation",
  );
  assert.ok(
    document.querySelector(".approval-card .feedback-btn"),
    "the discovered approval is actionable",
  );
  await releaseApp();
}

// ── S2: a stale listing must never erase an approval created after that
// listing request began (and must never resurrect a resolved one). ──
{
  fakePendingApprovals.set("ws-overlap", [approvalRecord("approval-overlap-old", "ws-overlap")]);
  const app = await freshApp("s2");
  app.activateWorkspace("ws-overlap");
  await waitForAssertion(() => toolCalls.some((call) => call.name === "list_pending_approvals" && call.arguments?.workspaceId === "ws-overlap"), "ws-overlap hydrates");
  // A partial approval_required result starts a prompt rehydration; its listing
  // request is held so a newer approval can land while it is in flight.
  const heldListing = hangApprovalListing("ws-overlap");
  fakeApp.emit("toolresult", approvalRequiredToolResult("ws-overlap", "approval-overlap-new"));
  await waitForAssertion(() => toolCalls.filter((call) => call.name === "list_pending_approvals" && call.arguments?.workspaceId === "ws-overlap").length >= 2, "the prompt rehydration listing starts");
  // While that listing is in flight, the live watcher delivers a second,
  // newer approval for the same workspace.
  app.reduceWorkSessionEvent(centerId("ws-overlap"), approvalEvent(700, "approval-overlap-b", "ws-overlap"));
  app.renderNow();
  assert.ok(
    app.getWorkSessionView(centerId("ws-overlap"))?.policyApprovals.has("approval-overlap-b"),
    "precondition: the newer approval is present locally",
  );
  // The held listing resolves with a stale projection that predates both new
  // approvals. It must not be allowed to erase them.
  const center = app.getWorkSessionView(centerId("ws-overlap"));
  const approvals = center ? [...center.policyApprovals.keys()] : [];
  heldListing.resolveWith({ approvals: approvals.filter((id) => id === "approval-overlap-old") });
  await settle();
  await settle();
  assert.ok(
    app.getWorkSessionView(centerId("ws-overlap"))?.policyApprovals.has("approval-overlap-new"),
    "an approval created during the listing flight must never be erased by that stale listing",
  );
  assert.ok(
    app.getWorkSessionView(centerId("ws-overlap"))?.policyApprovals.has("approval-overlap-b"),
    "the newer approval created during the listing flight must never be erased",
  );
  // A resolved approval must not be resurrected by a listing that was in
  // flight before the decision was submitted.
  const secondListing = hangApprovalListing("ws-overlap");
  // A fresh prompt rehydration starts the held listing while the reviewer is
  // still looking at the center.
  fakeApp.emit("toolresult", approvalRequiredToolResult("ws-overlap", "approval-overlap-old"));
  await waitForAssertion(
    () => toolCalls.filter((call) => call.name === "list_pending_approvals" && call.arguments?.workspaceId === "ws-overlap").length >= 3,
    "the second listing request starts",
  );
  app.selectWorkSession(centerId("ws-overlap"));
  await settle();
  // An event-delivered approval has no presentation delivery yet, so its
  // decision stays blocked. The server's authoritative listing supplies the
  // delivery correlation; only then can the UI report and acknowledge it.
  secondListing.resolveWith({
    approvals: [approvalRecord("approval-overlap-old", "ws-overlap"), approvalRecord("approval-overlap-b", "ws-overlap")],
  });
  await settle();
  await settle();
  // A new listing is now in flight and must not resurrect the decision below.
  const thirdListing = hangApprovalListing("ws-overlap");
  fakeApp.emit("toolresult", approvalRequiredToolResult("ws-overlap", "approval-overlap-old"));
  await waitForAssertion(
    () => toolCalls.filter((call) => call.name === "list_pending_approvals" && call.arguments?.workspaceId === "ws-overlap").length >= 4,
    "the third listing request starts",
  );
  const approveButtons = [...document.querySelectorAll<HTMLButtonElement>(".approval-card .feedback-btn")];
  assert.ok(approveButtons.length >= 2, "precondition: the newer approvals render actionable options");
  // Decide the specific newer approval through its own card's control.
  const approvalCard = [...document.querySelectorAll<HTMLElement>(".approval-card")]
    .find((card) => card.textContent?.includes("approval-overlap-b"))!;
  assert.ok(approvalCard, "precondition: the newer approval's card is rendered");
  const approveB = [...approvalCard.querySelectorAll<HTMLButtonElement>(".feedback-btn")]
    .find((button) => button.textContent === "Approve Once")!;
  approveB.click();
  await settle();
  assert.equal(provideCalls.length, 1, "the reviewer's decision is submitted exactly once");
  assert.equal(acknowledgeCalls.length, 1, "the presentation is acknowledged before the decision");
  assert.equal(acknowledgeCalls[0].arguments?.approvalId, "approval-overlap-b", "the acknowledgement binds the decided approval");
  assert.equal(provideCalls[0].arguments?.approvalId, "approval-overlap-b", "the decision binds the decided approval");
  assert.equal(provideCalls[0].arguments?.decision, "approve");
  assert.equal(
    app.getWorkSessionView(centerId("ws-overlap"))?.policyApprovals.has("approval-overlap-b"),
    false,
    "precondition: the resolved approval is gone locally",
  );
  thirdListing.resolveWith({
    approvals: [approvalRecord("approval-overlap-old", "ws-overlap"), approvalRecord("approval-overlap-b", "ws-overlap")],
  });
  await settle();
  await settle();
  assert.equal(
    app.getWorkSessionView(centerId("ws-overlap"))?.policyApprovals.has("approval-overlap-b"),
    false,
    "a listing must never resurrect an approval resolved afterward",
  );
  await releaseApp();
}

// ── S3: a delayed approval failure must not brand a newly activated
// workspace after a workspace transition. ──
{
  fakePendingApprovals.set("ws-fence-a", [approvalRecord("approval-fence-a", "ws-fence-a")]);
  fakeSurfaceSessions.set("ws-fence-b", [sessionRecord("session-fence-b", "ws-fence-b")]);
  const app = await freshApp("s3");
  app.activateWorkspace("ws-fence-a");
  await waitForAssertion(() => toolCalls.some((call) => call.name === "list_pending_approvals" && call.arguments?.workspaceId === "ws-fence-a"), "ws-fence-a hydrates");
  const fenceListing = hangApprovalListing("ws-fence-a");
  fakeApp.emit("toolresult", approvalRequiredToolResult("ws-fence-a", "approval-fence-a"));
  await waitForAssertion(() => toolCalls.filter((call) => call.name === "list_pending_approvals" && call.arguments?.workspaceId === "ws-fence-a").length >= 2, "the held listing starts");
  // The reviewer switches to another workspace while the request is in flight.
  app.activateWorkspace("ws-fence-b");
  await settle();
  assert.equal(app.getActiveWorkspaceId(), "ws-fence-b", "precondition: the reviewer switched workspaces");
  // The held request now fails (an authorization failure on the OLD workspace).
  fenceListing.rejectWith("Forbidden: list_pending_approvals requires reviewer authority.");
  await settle();
  await settle();
  assert.notEqual(
    app.getApprovalRecoveryState(),
    "forbidden",
    "a delayed failure for the previous workspace must not brand the newly active workspace",
  );
  assert.ok(
    !document.body.textContent?.includes("Approval authorization failed"),
    "the new workspace must not display the previous workspace's authorization failure",
  );
  await releaseApp();
}

// ── S4: combined acceptance — pre-selected ordinary session, overlapping
// asynchronous approval updates, explicit navigation, and exactly one
// server-authorized decision through the real handlers. ──
{
  fakeSurfaceSessions.set("ws-acc", [sessionRecord("session-acc", "ws-acc")]);
  fakePendingApprovals.set("ws-acc", [approvalRecord("approval-acc-old", "ws-acc")]);
  const app = await freshApp("s4");
  app.activateWorkspace("ws-acc");
  await waitForAssertion(() => toolCalls.some((call) => call.name === "list_pending_approvals" && call.arguments?.workspaceId === "ws-acc"), "ws-acc hydrates");
  // Pre-selected ordinary work session.
  app.selectWorkSession("session-acc");
  await settle();
  assert.equal(app.getSelectedWorkSessionId(), "session-acc", "precondition: an ordinary work session is selected");
  // Overlapping asynchronous approval updates: a held listing plus a live
  // watcher event arriving while the reviewer stays on the session surface.
  const accListing = hangApprovalListing("ws-acc");
  fakeApp.emit("toolresult", approvalRequiredToolResult("ws-acc", "approval-acc-new"));
  await waitForAssertion(() => toolCalls.filter((call) => call.name === "list_pending_approvals" && call.arguments?.workspaceId === "ws-acc").length >= 2, "the held listing starts");
  app.reduceWorkSessionEvent(centerId("ws-acc"), approvalEvent(800, "approval-acc-b", "ws-acc"));
  app.renderNow();
  const banner = document.querySelector<HTMLElement>(".approval-gate");
  assert.ok(banner, "the pending-approval notification is visible on the pre-selected work-session surface");
  assert.match(banner.textContent ?? "", /3 pending operations/, "the notification carries the merged pending count");
  assert.equal(app.getSelectedWorkSessionId(), "session-acc", "the notification does not steal the selection");
  // Explicit navigation through the real handler while the session is selected.
  assert.ok(approvalGates.size === 0, "precondition: the listing request already consumed its gate");
  const center = app.getWorkSessionView(centerId("ws-acc"));
  accListing.resolveWith({ approvals: center ? [...center.policyApprovals.values()] : [] });
  await settle();
  fakeApp.emit("toolresult", approvalCenterToolResult(center ? [...center.policyApprovals.values()] : []));
  await settle();
  await settle();
  assert.equal(app.getSelectedWorkSessionId(), centerId("ws-acc"), "explicit navigation opens the center over the selected session");
  assert.ok(document.body.textContent?.includes("Workspace approvals"), "the approval center renders");
  const options = [...document.querySelectorAll<HTMLButtonElement>(".approval-card .feedback-btn")];
  // Three discovered approvals: the hydrated one (full option set), the
  // partial approval_required record (fail-closed until the authoritative
  // options arrive), and the live watcher one.
  assert.deepEqual(
    options.map((button) => button.textContent),
    ["Approve Once", "Confirm Approve Workspace", "Deny", "Approve Once", "Deny"],
    "every discovered approval renders its server-authorized options",
  );
  assert.equal(provideCalls.length, 0, "no decision has been submitted yet");
  const approve = options.find((button) => button.textContent === "Approve Once")!;
  approve.click();
  await settle();
  assert.equal(provideCalls.length, 1, "exactly one decision request is submitted");
  assert.equal(provideCalls[0].arguments?.approvalId, "approval-acc-old", "the submitted decision binds the selected approval");
  assert.equal(provideCalls[0].arguments?.decision, "approve", "the decision is the server-authorized option id");
  assert.equal(typeof provideCalls[0].arguments?.clientMutationId, "string", "the decision carries a clientMutationId");
  await releaseApp();
}

console.log("workspace-approval-acceptance.dom.test.tsx: all assertions passed");
