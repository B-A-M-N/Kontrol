// Phase A failing-first coverage for workspace approval visibility, selection,
// and submission through the real Workspace App render paths:
//   1. asynchronous hydration must not overwrite a selected approval center
//   2. an approval arriving while a generic tool card is displayed must render
//      a discoverable notification without destroying reviewer input focus
//   3. a partial approval_required result must promptly rehydrate the
//      authoritative options instead of failing closed forever
//   4. two-workspace approval isolation and reconnect recovery
//   5. selection, secondary confirmation, and exactly-one submission of a
//      workspace-wide decision through the real rendered controls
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

// ── Fake MCP host ──────────────────────────────────────────────────────────
type FakeToolCall = { name: string; arguments?: Record<string, unknown> };
const fakePendingApprovals = new Map<string, Array<Record<string, unknown>>>();
const fakeSurfaceSessions = new Map<string, Array<Record<string, unknown>>>();
const firstPageGates = new Map<string, { promise: Promise<void>; release: () => void }>();
const replayGates = new Map<string, { promise: Promise<void>; release: () => void }>();
const parkedWatchers = new Set<string>();
const toolCalls: FakeToolCall[] = [];
const provideCalls: FakeToolCall[] = [];
let connectCount = 0;
let failNextSurfaceCall = false;

function ok(structuredContent: Record<string, unknown>) {
  return { isError: false, content: [], structuredContent };
}

function gate(map: Map<string, { promise: Promise<void>; release: () => void }>, key: string): void {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = () => resolve(); });
  map.set(key, { promise, release });
}
function releaseGate(map: Map<string, { promise: Promise<void>; release: () => void }>, key: string): void {
  const entry = map.get(key);
  entry?.release();
  map.delete(key);
}

function approvalRecord(approvalId: string, workspaceId: string, options?: Array<Record<string, unknown>>) {
  return {
    approvalId,
    workspaceId,
    workspaceSessionId: workspaceId,
    kind: "tool",
    tool: "bash",
    origin: "direct_mcp",
    title: `Approve bash`,
    requestedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    options: options ?? [
      { id: "approve", label: "Approve Once", effect: "approve", scope: "once" },
      { id: "approve_workspace", label: "Approve Workspace", effect: "approve", scope: "workspace" },
      { id: "deny", label: "Deny", effect: "deny" },
    ],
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
        summary: { status: "approval_required", approvalId, command: "env" },
      },
    },
    structuredContent: {
      result: `Approval required. Approve ${approvalId} in the Kontrol review UI, then retry this exact tool call with approvalResumeId set to ${approvalId}.`,
      status: "approval_required",
      approvalId,
      retryable: true,
    },
    content: [{ type: "text", text: "Approval required." }],
  };
}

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
  async connect() {
    connectCount += 1;
  },
  getHostContext() {
    return undefined;
  },
  async callServerTool(request: { name?: string; arguments?: Record<string, unknown> }) {
    const name = String(request.name ?? "");
    const args = (request.arguments ?? {}) as Record<string, unknown>;
    toolCalls.push({ name, arguments: args });
    if (name === "get_workspace_session_surface") {
      const workspaceId = String(args.workspaceId ?? "");
      if (args.filter === "stale_pending_review") return ok({ lastSeq: 0, sessions: [] });
      const firstPage = firstPageGates.get(workspaceId);
      if (firstPage) await firstPage.promise;
      if (failNextSurfaceCall) {
        failNextSurfaceCall = false;
        throw new Error("simulated socket hang up");
      }
      return ok({ lastSeq: 10, sessions: fakeSurfaceSessions.get(workspaceId) ?? [] });
    }
    if (name === "list_pending_approvals") {
      const workspaceId = String(args.workspaceId ?? "");
      return ok({ approvals: fakePendingApprovals.get(workspaceId) ?? [], count: (fakePendingApprovals.get(workspaceId) ?? []).length });
    }
    if (name === "await_workspace_events") {
      const workspaceId = String(args.workspaceId ?? "");
      if (args.timeoutMs === 0) {
        const replay = replayGates.get(workspaceId);
        if (replay) await replay.promise;
        return ok({ events: [], nextSeq: Number(args.afterSeq ?? 0) });
      }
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
    if (name === "get_work_session_snapshot") {
      return ok({
        sessionId: String(args.sessionId ?? ""),
        workspaceSessionId: "",
        status: "in_progress",
        lastSeq: 0,
        recentActivity: [],
        hasMission: false,
        agentMessages: [],
      });
    }
    if (name === "list_policy_grants") return ok({ grants: [] });
    if (name === "get_approval_status") {
      return ok({ approval: { approvalId: String(args.approvalId ?? ""), found: true, status: "pending", consumed: false } });
    }
    if (name === "claim_review_thread_deliveries") return ok({ messages: [] });
    if (name === "acknowledge_review_thread_delivery") return ok({ status: "presented" });
    return ok({});
  },
};
const fakeAppListeners = new Map<string, Set<(params: any) => void>>();

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}
async function waitForAssertion(predicate: () => boolean, message: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await settle();
  assert.ok(predicate(), message);
}
function approvalListingsFor(workspaceId: string): number {
  return toolCalls.filter((call) => call.name === "list_pending_approvals" && call.arguments?.workspaceId === workspaceId).length;
}
async function waitForHydration(workspaceId: string, minimumListings = 1): Promise<void> {
  await waitForAssertion(
    () => approvalListingsFor(workspaceId) >= minimumListings,
    `workspace ${workspaceId} completes its authoritative approval hydration`,
  );
}

async function freshApp(tag: string): Promise<any> {
  (globalThis as { __KONTROL_UI_TEST_APP_FACTORY__?: () => never }).__KONTROL_UI_TEST_APP_FACTORY__ = () => fakeApp as never;
  const mod = await import(`./workspace-app.js?approval-visibility=${tag}`);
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

// ── S1a: an explicitly selected approval center survives the first-page
// hydration clobber that runs while the selection is in flight. ──
{
  fakeSurfaceSessions.set("ws-hydrate-first", [sessionRecord("session-hydrate-first", "ws-hydrate-first")]);
  gate(firstPageGates, "ws-hydrate-first");
  const app = await freshApp("s1a");
  app.activateWorkspace("ws-hydrate-first");
  const center = app.ensureWorkSessionView(centerId("ws-hydrate-first"), "ws-hydrate-first", "");
  app.reduceWorkSessionEvent(centerId("ws-hydrate-first"), approvalEvent(600, "approval-hydrate-first", "ws-hydrate-first"));
  app.selectWorkSession(centerId("ws-hydrate-first"));
  assert.equal(
    app.getSelectedWorkSessionId(),
    centerId("ws-hydrate-first"),
    "precondition: the reviewer selected the approval center",
  );
  releaseGate(firstPageGates, "ws-hydrate-first");
  await waitForAssertion(
    () => app.getLastSuccessfulHydrationAt() !== null,
    "the workspace hydration run completes",
  );
  assert.equal(
    app.getSelectedWorkSessionId(),
    centerId("ws-hydrate-first"),
    "asynchronous hydration must not overwrite the selected approval center",
  );
  assert.ok(
    document.body.textContent?.includes("Workspace approvals"),
    "the approval center surface stays rendered after hydration",
  );
  await releaseApp();
}

// ── S1b: the selection is also clobbered at the END of hydration, after the
// reviewer navigated to the center mid-run. ──
{
  fakeSurfaceSessions.set("ws-hydrate-end", [sessionRecord("session-hydrate-end", "ws-hydrate-end")]);
  gate(replayGates, "ws-hydrate-end");
  const app = await freshApp("s1b");
  app.activateWorkspace("ws-hydrate-end");
  await settle();
  await settle();
  const center = app.ensureWorkSessionView(centerId("ws-hydrate-end"), "ws-hydrate-end", "");
  app.reduceWorkSessionEvent(centerId("ws-hydrate-end"), approvalEvent(610, "approval-hydrate-end", "ws-hydrate-end"));
  app.selectWorkSession(centerId("ws-hydrate-end"));
  assert.equal(
    app.getSelectedWorkSessionId(),
    centerId("ws-hydrate-end"),
    "precondition: the reviewer selected the approval center mid-hydration",
  );
  releaseGate(replayGates, "ws-hydrate-end");
  await waitForAssertion(
    () => app.getLastSuccessfulHydrationAt() !== null,
    "the workspace hydration run completes",
  );
  assert.equal(
    app.getSelectedWorkSessionId(),
    centerId("ws-hydrate-end"),
    "end-of-hydration session fallback must not overwrite the selected approval center",
  );
  await releaseApp();
}

// ── S2: an approval arriving while a generic tool card is displayed must
// surface a discoverable notification without losing reviewer input focus. ──
{
  const app = await freshApp("s2");
  app.activateWorkspace("ws-card");
  await waitForHydration("ws-card");
  fakeApp.emit("toolresult", {
    _meta: { tool: "read" },
    structuredContent: { tool: "read", workspaceId: "ws-card", path: "src/example.ts", result: "file body" },
    content: [{ type: "text", text: "file body" }],
  });
  await settle();
  await settle();
  assert.ok(document.querySelector(".tool-card"), "precondition: a generic tool card is displayed");
  const input = document.querySelector<HTMLTextAreaElement>(".agent-submit-input");
  assert.ok(input, "precondition: the reviewer input is available on the tool-card surface");
  input.focus();
  const center = app.ensureWorkSessionView(centerId("ws-card"), "ws-card", "");
  app.reduceWorkSessionEvent(centerId("ws-card"), approvalEvent(620, "approval-card-1", "ws-card"));
  app.surfaceNewDirectApproval("ws-card", "approval-card-1");
  // The watcher schedules a render after each delivered event batch.
  app.renderNow();
  await settle();
  assert.equal(
    document.activeElement,
    input,
    "reviewer input focus is preserved when the approval arrives",
  );
  assert.notEqual(
    app.getSelectedWorkSessionId(),
    centerId("ws-card"),
    "focus retention keeps the reviewer on their current surface",
  );
  const banner = document.querySelector<HTMLElement>(".approval-gate");
  assert.ok(banner, "the pending-approval notification is visible on the tool-card surface");
  assert.match(banner.textContent ?? "", /Needs approval/, "the notification names the pending action");
  assert.match(banner.textContent ?? "", /1 pending operation/, "the notification carries the pending count");
  assert.match(banner.textContent ?? "", /bash/, "the notification identifies the waiting operation");
  assert.match(
    banner.dataset.approvalOperations ?? "",
    /bash/,
    "the notice carries the operation fingerprint renderers reuse",
  );
  const bannerButton = banner.querySelector<HTMLButtonElement>("button");
  assert.ok(bannerButton instanceof dom.window.HTMLButtonElement, "the notification is a keyboard-accessible button");
  assert.equal(banner.getAttribute("role"), "alert", "the notification is asserted as an alert");
  bannerButton.click();
  await settle();
  assert.equal(
    app.getSelectedWorkSessionId(),
    centerId("ws-card"),
    "selecting the notification opens the matching approval center",
  );
  assert.ok(
    document.body.textContent?.includes("Workspace approvals"),
    "the approval center surface renders after selecting the notification",
  );
  assert.ok(
    document.querySelector(".approval-card .feedback-btn"),
    "the surfaced approval is actionable",
  );
  await releaseApp();
}

// ── S3: a partial approval_required result (no options on the card) must
// promptly rehydrate the authoritative options from the server listing. ──
{
  fakePendingApprovals.set("ws-options", [approvalRecord("approval-options-1", "ws-options")]);
  const app = await freshApp("s3");
  (document.activeElement as HTMLElement | null)?.blur?.();
  app.activateWorkspace("ws-options");
  await waitForHydration("ws-options");
  const listingsBefore = approvalListingsFor("ws-options");
  fakeApp.emit("toolresult", approvalRequiredToolResult("ws-options", "approval-options-1"));
  await settle();
  assert.ok(
    approvalListingsFor("ws-options") > listingsBefore,
    "a partial approval_required result re-queries the authoritative pending approvals",
  );
  await waitForAssertion(
    () => document.querySelector(".approval-card .feedback-btn") !== null,
    "the authoritative approval options render on the card",
  );
  const buttons = [...document.querySelectorAll<HTMLButtonElement>(".approval-card .feedback-btn")];
  assert.deepEqual(
    buttons.map((button) => button.textContent),
    ["Approve Once", "Confirm Approve Workspace", "Deny"],
    "the rendered options are the server-authorized decisions (workspace-wide grants arm first)",
  );
  assert.ok(
    buttons.every((button) => !button.disabled),
    "server-authorized options are not disabled by unrelated hydration",
  );
  await releaseApp();
}

// ── S4: two-workspace approval isolation plus reconnect recovery. ──
{
  fakeSurfaceSessions.set("ws-iso-a", [sessionRecord("session-iso-a", "ws-iso-a")]);
  fakeSurfaceSessions.set("ws-iso-b", [sessionRecord("session-iso-b", "ws-iso-b")]);
  fakePendingApprovals.set("ws-iso-a", [approvalRecord("approval-iso-a", "ws-iso-a")]);
  fakePendingApprovals.set("ws-iso-b", [approvalRecord("approval-iso-b", "ws-iso-b")]);
  const app = await freshApp("s4");
  (document.activeElement as HTMLElement | null)?.blur?.();
  fakeApp.emit("toolresult", approvalRequiredToolResult("ws-iso-a", "approval-iso-a"));
  await waitForHydration("ws-iso-a");
  assert.equal(app.getActiveWorkspaceId(), "ws-iso-a", "the approval result activates its workspace");
  assert.ok(
    app.getWorkSessionView(centerId("ws-iso-a"))?.policyApprovals.has("approval-iso-a"),
    "workspace A's approval is merged into its own center",
  );
  assert.ok(
    document.querySelector(".approval-card .feedback-btn"),
    "workspace A's approval is actionable on its center",
  );
  fakeApp.emit("toolresult", approvalRequiredToolResult("ws-iso-b", "approval-iso-b"));
  await waitForHydration("ws-iso-b");
  assert.equal(app.getActiveWorkspaceId(), "ws-iso-b", "the second result activates workspace B");
  assert.ok(
    app.getWorkSessionView(centerId("ws-iso-b"))?.policyApprovals.has("approval-iso-b"),
    "workspace B's approval is merged into its own center",
  );
  assert.equal(
    app.getWorkSessionView(centerId("ws-iso-b"))?.policyApprovals.has("approval-iso-a"),
    false,
    "workspace B's center must not inherit workspace A's approval",
  );
  assert.ok(
    !document.body.textContent?.includes("approval-iso-a"),
    "workspace A's approval is not rendered while workspace B is active",
  );
  // Reconnect recovery: the host transport drops and is rebuilt.
  const listingsBeforeReconnect = approvalListingsFor("ws-iso-b");
  failNextSurfaceCall = true;
  await app
    .callServerToolChecked({ name: "get_workspace_session_surface", arguments: { workspaceId: "ws-iso-b", filter: "live", limit: 50 } })
    .catch(() => undefined);
  await waitForAssertion(() => app.getConnectionState() === "CONNECTED", "the host reconnects");
  await waitForHydration("ws-iso-b", listingsBeforeReconnect + 1);
  assert.ok(
    app.getWorkSessionView(centerId("ws-iso-b"))?.policyApprovals.has("approval-iso-b"),
    "the pending approval is recovered after reconnect",
  );
  assert.equal(
    app.getSelectedWorkSessionId(),
    centerId("ws-iso-b"),
    "the approval center selection survives reconnect hydration",
  );
  assert.ok(
    document.querySelector(".approval-card .feedback-btn"),
    "the recovered approval is still actionable after reconnect",
  );
  await releaseApp();
}

// ── S5: selection, secondary confirmation, and exactly-one submission of a
// workspace-wide decision through the real rendered controls. ──
{
  fakePendingApprovals.set("ws-decide", [approvalRecord("approval-decide-1", "ws-decide")]);
  const app = await freshApp("s5");
  (document.activeElement as HTMLElement | null)?.blur?.();
  app.activateWorkspace("ws-decide");
  await waitForHydration("ws-decide");
  app.selectWorkSession(centerId("ws-decide"));
  await settle();
  assert.ok(
    document.body.textContent?.includes("Workspace approvals"),
    "the approval center surface renders for selection",
  );
  const initial = [...document.querySelectorAll<HTMLButtonElement>(".approval-card .feedback-btn")];
  const workspaceButton = initial.find((button) => button.textContent === "Confirm Approve Workspace");
  assert.ok(workspaceButton, "the server-authorized workspace option requires explicit secondary confirmation");
  assert.match(workspaceButton.className, /broad-scope/, "a workspace-wide grant is visually distinguished");
  assert.equal(provideCalls.length, 0, "no decision is submitted before any click");
  workspaceButton.click();
  await settle();
  assert.equal(
    provideCalls.length,
    0,
    "the arming click submits no decision",
  );
  const armedButton = [...document.querySelectorAll<HTMLButtonElement>(".approval-card .feedback-btn")]
    .find((button) => button.textContent === "Approve Workspace");
  assert.ok(armedButton, "the confirmation step is offered as a distinct second control");
  armedButton.click();
  armedButton.click();
  await settle();
  assert.equal(
    provideCalls.length,
    1,
    "exactly one decision request is submitted after confirmation",
  );
  assert.equal(provideCalls[0].arguments?.approvalId, "approval-decide-1", "the decision binds the durable approval id");
  assert.equal(provideCalls[0].arguments?.decision, "approve_workspace", "the decision is the server-authorized option id");
  assert.equal(
    typeof provideCalls[0].arguments?.clientMutationId,
    "string",
    "the decision carries a clientMutationId for receipt semantics",
  );
  await releaseApp();
}

// ── S6a: open_approval_center with explicit empty workspace context must
// render an honest empty state, not a misleading workspace-context error. ──
{
  const app = await freshApp("s6a");
  fakeApp.emit("toolresult", {
    _meta: {
      tool: "open_approval_center",
      card: {
        tool: "open_approval_center",
        summary: { approvals: [], count: 0, status: "pending", workspaceId: null, workspaces: [] },
      },
    },
    structuredContent: { approvals: [], count: 0, workspaceId: null, workspaces: [] },
    content: [{ type: "text", text: "0 pending approval(s)." }],
  });
  await settle();
  await settle();
  assert.equal(
    document.querySelector(".empty.error"),
    null,
    "an explicitly empty approval center is not rendered as an error state",
  );
  assert.match(
    document.body.textContent ?? "",
    /No pending approvals/,
    "the empty center states the honest fact without a workspace context",
  );
  await releaseApp();
}

// ── S6b: pending approvals spanning multiple workspaces must offer a usable
// chooser instead of silently binding one workspace. ──
{
  fakePendingApprovals.set("ws-choose-a", [approvalRecord("approval-choose-a", "ws-choose-a")]);
  fakeSurfaceSessions.set("ws-choose-a", [sessionRecord("session-choose-a", "ws-choose-a")]);
  const app = await freshApp("s6b");
  fakeApp.emit("toolresult", {
    _meta: {
      tool: "open_approval_center",
      card: {
        tool: "open_approval_center",
        summary: {
          approvals: [],
          count: 2,
          status: "pending",
          workspaceId: null,
          workspaces: [
            { workspaceId: "ws-choose-a", count: 1 },
            { workspaceId: "ws-choose-b", count: 1 },
          ],
        },
      },
    },
    structuredContent: {
      approvals: [],
      count: 2,
      workspaceId: null,
      workspaces: [
        { workspaceId: "ws-choose-a", count: 1 },
        { workspaceId: "ws-choose-b", count: 1 },
      ],
    },
    content: [{ type: "text", text: "2 pending approval(s) across 2 workspaces." }],
  });
  await settle();
  await settle();
  const choices = [...document.querySelectorAll<HTMLButtonElement>(".approval-workspace-choice")];
  assert.equal(choices.length, 2, "a multi-workspace approval center offers one choice per workspace");
  assert.match(choices[0].textContent ?? "", /ws-choose-a/, "each choice names its workspace");
  assert.match(choices[0].textContent ?? "", /1 pending operation/, "each choice carries its pending count");
  assert.ok(choices[0] instanceof dom.window.HTMLButtonElement, "the chooser is keyboard-accessible");
  choices[0].click();
  await settle();
  assert.equal(app.getActiveWorkspaceId(), "ws-choose-a", "choosing a workspace activates it");
  await releaseApp();
}

console.log("workspace-approval-visibility.dom.test.tsx: all assertions passed");
