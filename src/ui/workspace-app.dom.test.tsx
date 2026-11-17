import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act } from "react";
import type { ToolResultCard } from "./card-types.js";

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
  IS_REACT_ACT_ENVIRONMENT: true,
  CSSStyleSheet: class CSSStyleSheet {
    replaceSync() {}
    replace() { return Promise.resolve(this); }
  },
};
for (const [name, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, name, { configurable: true, value });
}

Object.defineProperty(dom.window, "matchMedia", {
  configurable: true,
  value: () => ({ matches: false, media: "", onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }),
});
Object.defineProperty(dom.window, "ResizeObserver", {
  configurable: true,
  value: class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
});
Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: dom.window.ResizeObserver });
Object.defineProperty(dom.window.document, "fonts", {
  configurable: true,
  value: { add() {}, delete() {}, clear() {}, ready: Promise.resolve(), status: "loaded" },
});

const { mountHeavyPayload } = await import("./heavy-payload.js");
const { mountReviewPayload } = await import("./review-payload.js");
const { renderSummaryBadge, unmountPayload } = await import("./payload-mount.js");
const { getToolDisplay } = await import("./tool-display.js");
const { renderPeerStatusPanel } = await import("./peer-status-panel.js");

let requestedPeerCursor: string | undefined;
let reconciledPeerJob: { jobId: string; expectedFailure: string } | undefined;
let cancelledPeerJob: string | undefined;
const peerPanel = renderPeerStatusPanel({
  peer: { enabled: true, bindHost: "127.0.0.1", port: 7412 },
  peers: [{ id: "peer-alpha", capabilities: ["bounded_file_write"] }],
  jobs: [{
    jobId: "job_abc123",
    peerId: "peer-alpha",
    workSessionId: "work-123",
    workspaceSessionId: "workspace-456",
    repositoryId: "repo-a",
    status: "awaiting_review",
    displayHint: "Peer result is staged and awaiting reviewer feedback.",
    submissionId: "submission-789",
    reviewEpoch: 2,
    snapshotKind: "git",
    snapshotRef: "deadbeef",
    verificationStatus: "passed",
    reviewVerdict: "pending",
  }, {
    jobId: "job_reconcile",
    peerId: "peer-alpha",
    workSessionId: "work-124",
    workspaceSessionId: "workspace-457",
    repositoryId: "repo-a",
    status: "awaiting_reconciliation",
    displayHint: "requires_owner_reconciliation",
    resultProcessingFailure: "artifact_temporary_conflict",
  }, {
    jobId: "job_cancel",
    peerId: "peer-alpha",
    status: "running",
    displayHint: "executing (VM process)",
  }],
  nextCursor: "cursor-next",
}, {
  previousAvailable: false,
  reconcile: (jobId: string, expectedFailure: string) => { reconciledPeerJob = { jobId, expectedFailure }; },
  cancel: (jobId: string) => { cancelledPeerJob = jobId; },
  next: (cursor: string) => { requestedPeerCursor = cursor; },
  previous: () => undefined,
});
assert.match(peerPanel.textContent ?? "", /job_abc123/, "peer lifecycle panel identifies the exact job");
assert.match(peerPanel.textContent ?? "", /awaiting_review/, "peer lifecycle panel shows the current state");
assert.match(peerPanel.textContent ?? "", /submission-789/, "peer lifecycle panel links the review submission identity");
assert.match(peerPanel.textContent ?? "", /passed/, "peer lifecycle panel shows verification state");
assert.match(peerPanel.textContent ?? "", /Retry local result processing/, "reconcilable peer results expose a local recovery action");
assert.match(peerPanel.textContent ?? "", /Cancel peer job/, "active peer jobs expose owner cancellation");
(peerPanel.querySelector(".peer-job-reconcile-button") as HTMLButtonElement).click();
assert.deepEqual(reconciledPeerJob, { jobId: "job_reconcile", expectedFailure: "artifact_temporary_conflict" },
  "recovery action is fenced to the exact job and observed failure");
peerPanel.querySelectorAll<HTMLButtonElement>(".peer-job-cancel-button")[1]?.click();
assert.equal(cancelledPeerJob, "job_cancel", "cancellation action targets the exact peer job");
(peerPanel.querySelector("button.peer-status-page-button:last-of-type") as HTMLButtonElement).click();
assert.equal(requestedPeerCursor, "cursor-next", "next page uses the server-issued cursor");

const runningProcessCard: ToolResultCard = {
  tool: "bash",
  summary: {
    command: "npm run test:integration",
    running: true,
    wallTimeMs: 42_000,
  },
  payload: { content: [{ type: "text", text: "latest output\n" }] },
};
assert.equal(getToolDisplay(runningProcessCard).label, "npm run test:integration", "running process cards keep the command label");
assert.equal(renderSummaryBadge(runningProcessCard).textContent, "Running · 42s", "running process cards show elapsed status");

// P1 #6: a badge with startedAtEpochMs advances locally — the elapsed time
// must move without any new snapshot, and the interval must be stopped by
// unmountPayload.
const liveBadgeCard: ToolResultCard = {
  tool: "bash",
  summary: {
    command: "sleep 30",
    running: true,
    wallTimeMs: 1_000,
    startedAtEpochMs: Date.now() - 1_000,
  },
  payload: { content: [{ type: "text", text: "" }] },
};
const liveBadge = renderSummaryBadge(liveBadgeCard);
const firstReading = liveBadge.textContent;
let secondReading = liveBadge.textContent;
const liveBadgeDeadline = Date.now() + 5_000;
while (secondReading === firstReading && Date.now() < liveBadgeDeadline) {
  await new Promise((resolve) => setTimeout(resolve, 50));
  secondReading = liveBadge.textContent;
}
assert.notEqual(firstReading, secondReading, "live process badge advances locally between snapshots");
assert.match(secondReading ?? "", /^Running · /, "live badge keeps the running format");
unmountPayload();
await new Promise((resolve) => setTimeout(resolve, 1_200));
assert.equal(liveBadge.textContent, secondReading, "unmountPayload stops the live badge timer");

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

async function waitForAssertion(predicate: () => boolean, message: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await settle();
  assert.ok(predicate(), message);
}

function readCard(text: string): ToolResultCard {
  return {
    tool: "read",
    path: "src/example.ts",
    payload: { content: [{ type: "text", text }] },
    summary: { offset: 1 },
  };
}

const readContainer = document.createElement("div");
document.body.append(readContainer);
let readPayload: ReturnType<typeof mountHeavyPayload>;
await act(async () => {
  readPayload = mountHeavyPayload(readContainer, {
    card: readCard("export const answer = 42;\n"),
    hostContext: { theme: "dark" } as never,
  });
  await settle();
});
assert.ok(readContainer.querySelector(".pierre-file"), "read cards mount Pierre's file renderer");
const fileSurface = readContainer.querySelector(".pierre-file");
await act(async () => {
  readPayload.update({ card: readCard("export const answer = 43;\n"), hostContext: { theme: "light" } as never });
  await settle();
});
assert.ok(readContainer.querySelector(".pierre-file"), "theme/content updates keep the file renderer mounted");
assert.equal(readContainer.querySelector(".pierre-file"), fileSurface, "a changed file payload updates the existing renderer surface");
await act(async () => { readPayload.unmount(); });
assert.equal(readContainer.childElementCount, 0, "unmount tears down the React payload root");

const patch = [
  "diff --git a/src/example.ts b/src/example.ts",
  "--- a/src/example.ts",
  "+++ b/src/example.ts",
  "@@ -1,1 +1,1 @@",
  "-export const answer = 42;",
  "+export const answer = 43;",
  "",
].join("\n");
const patchContainer = document.createElement("div");
document.body.append(patchContainer);
let patchPayload: ReturnType<typeof mountHeavyPayload>;
await act(async () => {
  patchPayload = mountHeavyPayload(patchContainer, {
    card: { tool: "apply_patch", payload: { patch } },
  });
  await settle();
});
assert.ok(patchContainer.querySelector(".pierre-diff"), "apply_patch cards use the rich diff renderer");
await act(async () => { patchPayload.unmount(); });

const rawContainer = document.createElement("div");
document.body.append(rawContainer);
let rawPayload: ReturnType<typeof mountHeavyPayload>;
await act(async () => {
  rawPayload = mountHeavyPayload(rawContainer, { card: { tool: "bash", payload: { content: [{ type: "text", text: "original raw output" }] } } });
  await settle();
});
const copyRaw = rawContainer.querySelector<HTMLButtonElement>(".raw-payload-actions button");
assert.ok(copyRaw, "raw payload exposes a Copy Raw action");
Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
await act(async () => { copyRaw?.click(); await settle(); });
assert.ok(rawContainer.querySelector(".raw-payload-fallback"), "denied clipboard access exposes selectable original text");
assert.equal(rawContainer.querySelector<HTMLTextAreaElement>(".raw-payload-fallback")?.value, "original raw output", "fallback contains the original payload, not rendered text");
await act(async () => { rawPayload.unmount(); });

const reviewContainer = document.createElement("div");
document.body.append(reviewContainer);
let reviewPayload: ReturnType<typeof mountReviewPayload>;
await act(async () => {
  reviewPayload = mountReviewPayload(reviewContainer, {
    card: { tool: "submit_for_review", payload: { patch } },
    hostContext: { theme: "dark" } as never,
  });
  await settle();
});
assert.ok(reviewContainer.querySelector(".raw-payload-actions button"), "review cards expose Copy Raw from the original patch");
const reviewCopy = reviewContainer.querySelector<HTMLButtonElement>(".raw-payload-actions button");
await act(async () => { reviewCopy?.click(); await settle(); });
assert.equal(reviewContainer.querySelector<HTMLTextAreaElement>(".raw-payload-fallback")?.value, patch, "review fallback exposes the exact patch text");
const fileHeader = reviewContainer.querySelector<HTMLButtonElement>(".review-diff-file-header");
assert.ok(fileHeader, "review cards render a per-file diff selector");
const reviewFiles = reviewContainer.querySelector(".review-diff-files");
await act(async () => {
  fileHeader?.click();
  await settle();
});
assert.ok(reviewContainer.querySelector(".pierre-diff"), "expanding a review file mounts Pierre's diff renderer");
await act(async () => {
  reviewPayload.update({ card: { tool: "submit_for_review", payload: { patch } }, hostContext: { theme: "light" } as never });
  await settle();
});
assert.equal(reviewContainer.querySelector(".review-diff-files"), reviewFiles, "theme updates do not rebuild the review file list");
await act(async () => { reviewPayload.unmount(); });
assert.equal(reviewContainer.childElementCount, 0, "review renderer unmount is complete");

// Exercise the actual imperative workspace-session surface in test mode. This
// catches the regression where each telemetry event replaced the whole DOM and
// destroyed an in-progress reviewer reply.
(globalThis as { __KONTROL_UI_TEST_MODE__?: boolean }).__KONTROL_UI_TEST_MODE__ = true;
let fakeConnectCount = 0;
let fakeSurfaceFailures = 0;
let fakeHistoricalResponse: (() => Promise<unknown>) | undefined;
let fakeEventDelivered = false;
let fakeReplayDelivered = false;
const parkedWorkspaceWatchers = new Set<string>();
let fakeMutationCalls = 0;
const fakeToolCalls: string[] = [];
const fakeToolArguments: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
let fakeReviewMessage: string | undefined;
let fakeReviewQueue: Array<Record<string, unknown>> = [];
let peerStatusPageCalls = 0;
const fakeAppListeners = new Map<string, Set<(params: any) => void>>();
// Durable pending approvals, keyed by workspace — the fake server is
// authoritative, matching production: a policy-blocked request is persisted
// before the approval_required response is returned.
const fakePendingApprovals = new Map<string, Array<Record<string, unknown>>>();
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
    fakeConnectCount += 1;
  },
  getHostContext() {
    return undefined;
  },
  getHostCapabilities() {
    return { message: { text: {} } };
  },
  async sendMessage(request: { content?: Array<{ text?: string }> }) {
    fakeReviewMessage = request.content?.map((part) => part.text ?? "").join("\n") ?? "";
    return {};
  },
  async callServerTool(request: { name?: string; arguments?: Record<string, unknown> }) {
    const name = String(request.name ?? "");
    const workspaceId = String((request.arguments as { workspaceId?: string } | undefined)?.workspaceId ?? "");
    fakeToolCalls.push(name);
    fakeToolArguments.push({ name, arguments: request.arguments });
    if (name === "discover_agents") {
      return { isError: false, content: [], structuredContent: { agents: [
        { name: "hermes-agent", role: "agent", alive: true, healthy: true, dispatchable: true, probeStatus: 200, capabilities: [], checkedAt: new Date().toISOString() },
        { name: "cli-coding-agent", role: "agent", alive: false, healthy: false, dispatchable: false, probeStatus: 0, probeNote: "heartbeat unavailable", capabilities: [], checkedAt: new Date().toISOString() },
      ] } };
    }
    if (name === "submit_to_coding_agent") {
      return { isError: false, content: [], structuredContent: { runId: "run-ui-agent", workSessionId: "session-ui-agent", workspaceSessionId: "workspace-dom", status: "running", agentName: "hermes-agent" } };
    }
    if (name === "list_peer_status") {
      peerStatusPageCalls += 1;
      return { isError: false, content: [], structuredContent: {
        jobs: [{ jobId: "job_second_page", status: "completed", peerId: "peer-alpha", displayHint: "Peer result approved." }],
        peers: [],
      } };
    }
    if (name === "get_workspace_session_surface") {
      if ((request.arguments as { filter?: string } | undefined)?.filter === "stale_pending_review" && fakeHistoricalResponse) {
        return await fakeHistoricalResponse();
      }
      if (fakeSurfaceFailures > 0) {
        fakeSurfaceFailures -= 1;
        throw new Error("simulated socket hang up");
      }
      return { isError: false, content: [], structuredContent: { lastSeq: 5, sessions: [] } };
    }
    if (name === "list_pending_approvals") {
      const workspaceId = String((request.arguments as { workspaceId?: string } | undefined)?.workspaceId ?? "");
      return { isError: false, content: [], structuredContent: { approvals: fakePendingApprovals.get(workspaceId) ?? [] } };
    }
    if (name === "claim_review_thread_deliveries") {
      const messages = fakeReviewQueue;
      fakeReviewQueue = [];
      return { isError: false, content: [], structuredContent: { messages } };
    }
    if (name === "acknowledge_review_thread_delivery") {
      return { isError: false, content: [], structuredContent: { status: "presented" } };
    }
    if (name === "await_workspace_events") {
      const timeoutMs = Number((request.arguments as { timeoutMs?: number } | undefined)?.timeoutMs ?? 0);
      if ((timeoutMs === 0 && workspaceId !== "workspace-dom")
        || (workspaceId.startsWith("workspace-") && !parkedWorkspaceWatchers.has(workspaceId))) {
        parkedWorkspaceWatchers.add(workspaceId);
        return { isError: false, content: [], structuredContent: { events: [], nextSeq: Number((request.arguments as { afterSeq?: number } | undefined)?.afterSeq ?? 0) } };
      }
      if (workspaceId === "workspace-dom" && !fakeReplayDelivered) {
        fakeReplayDelivered = true;
        return { isError: false, content: [], structuredContent: { events: [{ seq: 102, id: "replayed-event-102", type: "agent.run.output_delta", sessionId: "session-dom", workspaceSessionId: "workspace-dom", payload: { text: "replayed once" }, createdAt: new Date().toISOString() }], nextSeq: 102 } };
      }
      if (!fakeEventDelivered) {
        fakeEventDelivered = true;
        return {
          isError: false,
          content: [],
          structuredContent: {
            events: [{
              seq: 6,
              id: "reconnect-event-6",
              type: "agent.run.output_delta",
              sessionId: "session-reconnect",
              workspaceSessionId: "workspace-reconnect",
              payload: { text: "caught up after reconnect" },
              createdAt: new Date().toISOString(),
            }],
            nextSeq: 6,
          },
        };
      }
      return await new Promise<never>(() => {});
    }
    if (name === "provide_review_feedback") {
      fakeMutationCalls += 1;
      throw new Error("simulated mutation socket hang up");
    }
    return { isError: false, content: [], structuredContent: {} };
  },
};
(globalThis as { __KONTROL_UI_TEST_APP_FACTORY__?: () => never }).__KONTROL_UI_TEST_APP_FACTORY__ = () => fakeApp as never;
const { __workspaceAppTest, AmbiguousMutationError } = await import("./workspace-app.js");
const session = __workspaceAppTest.ensureWorkSessionView("session-dom", "workspace-dom", "run-dom");
session.title = "DOM lifecycle";
session.status = "in_progress";
session.agentPtys = [{
  processSessionId: "proc_dom_worker",
  agentName: "hermes-agent",
  processGeneration: 2,
  outputCursor: 91,
  status: "attached",
  createdAt: new Date().toISOString(),
}];
session.reviewLoop = {
  routeId: "route-dom",
  reviewThreadId: "thread-dom",
  reviewThreadStatus: "active",
  status: "active",
  mode: "pinned_conversation",
  completedReviewRounds: 0,
  admittedReviewRounds: 1,
  maxReviewRounds: 3,
  handoffId: "handoff-dom",
  handoffStatus: "ready",
  deliveryTransport: "native_cdp",
  browserProfileId: "reviewer-profile-dom",
  conversation: { key: "conversation_dom", url: "https://chatgpt.com/c/conversation_dom", bindingStatus: "bound", bindingRevision: 2, browserGeneration: 5 },
  deliveryMessage: { messageId: "review-message-dom", kind: "initial_review", status: "presented", updatedAt: new Date().toISOString() },
  browserAttempt: { attemptId: "browser-attempt-dom", status: "awaiting_feedback", attemptNumber: 1 },
};
session.openMessages.set("message-dom", {
  messageId: "message-dom",
  kind: "clarification_request",
  title: "Need a decision",
  body: "Choose the migration path.",
  status: "open",
});
__workspaceAppTest.renderWorkSessionView(session);
assert.match(document.querySelector(".agent-pty-status")?.textContent ?? "", /hermes-agent · generation 2 · attached · cursor 91/,
  "work-session UI exposes the durable PTY owner, generation, lifecycle, and output cursor");
assert.match(document.querySelector(".review-conversation")?.textContent ?? "", /conversation_dom · Bound · binding 2 · browser generation 5/,
  "work-session UI shows the exact bound reviewer conversation and binding generation");
assert.match(document.querySelector(".review-message")?.textContent ?? "", /Presented · Initial Review · review-message-dom/,
  "work-session UI shows whether the immutable review message was queued or presented");
assert.match(document.querySelector(".review-browser-attempt")?.textContent ?? "", /Awaiting Feedback · attempt 1/,
  "work-session UI distinguishes accepted browser generation from committed reviewer feedback");
const messageView = session.openMessages.get("message-dom")!;
Object.assign(messageView, {
  replyId: "reply-dom",
  replyStatus: "pending_delivery",
  replyBody: "Use the staged endpoint.",
  replyDeliveryAttemptNumber: 3,
  replyDestinationAgentId: "agent-destination-dom",
  replyDestinationAgentName: "destination-coder",
});
__workspaceAppTest.renderWorkSessionView(session);
assert.match(document.querySelector(".message-reply-status")?.textContent ?? "", /Reply queued for delivery · destination destination-coder · attempt 3/,
  "a queued clarification is not rendered as already delivered and identifies its current destination attempt");
for (const [status, expected] of [
  ["dispatching", "Sending reply to the agent"],
  ["reconciliation_required", "Delivery uncertain — reconciliation required"],
  ["awaiting_acknowledgement", "Delivery accepted — awaiting agent acknowledgement"],
  ["acknowledged", "Agent acknowledged reply"],
  ["blocked", "Reply blocked — manual recovery required"],
  ["cancelled", "Reply delivery cancelled"],
  ["unknown_state", "Reply status unavailable"],
] as const) {
  messageView.replyStatus = status;
  __workspaceAppTest.renderWorkSessionView(session);
  assert.ok((document.querySelector(".message-reply-status")?.textContent ?? "").includes(expected),
    `reply status ${status} has an accurate UI label`);
}
const activityBeforeReplyEvents = session.activity.slice();
__workspaceAppTest.reduceWorkSessionEvent("session-dom", {
  seq: 1,
  id: "reply-accepted-dom",
  type: "agent.message.reply_accepted",
  sessionId: "session-dom",
  payload: {
    messageId: "message-dom", replyId: "reply-dom", status: "pending_delivery",
    replyBody: "Use the staged endpoint.", deliveryAttemptNumber: 3,
    destinationAgentId: "agent-destination-dom", destinationAgentName: "destination-coder",
  },
  createdAt: new Date().toISOString(),
});
assert.equal(messageView.replyStatus, "pending_delivery", "live reply acceptance keeps a resolved question visible until delivery settles");
assert.equal(session.unresolvedMessageCount, 0, "an accepted reply no longer counts as unanswered input");
__workspaceAppTest.reduceWorkSessionEvent("session-dom", {
  seq: 2,
  id: "reply-acknowledged-dom",
  type: "agent.message.reply_acknowledged",
  sessionId: "session-dom",
  payload: { messageId: "message-dom", replyId: "reply-dom", status: "acknowledged", deliveryAttemptNumber: 3 },
  createdAt: new Date().toISOString(),
});
assert.equal(messageView.replyStatus, "acknowledged", "live acknowledgement updates the durable reply projection");
assert.notEqual(__workspaceAppTest.sessionCategory(session), "Needs input",
  "an acknowledged reply does not leave the session switcher marked as awaiting reviewer input");
session.lastSeq = 0;
session.activity.splice(0, session.activity.length, ...activityBeforeReplyEvents);
delete messageView.replyId;
delete messageView.replyStatus;
delete messageView.replyBody;
delete messageView.replyDeliveryAttemptNumber;
delete messageView.replyDestinationAgentId;
delete messageView.replyDestinationAgentName;
messageView.status = "open";
__workspaceAppTest.renderWorkSessionView(session);
const replyBox = document.querySelector<HTMLTextAreaElement>(".message-reply");
assert.ok(replyBox, "open agent messages render a reply control");
replyBox?.focus();
for (let seq = 1; seq <= 100; seq++) {
  __workspaceAppTest.reduceWorkSessionEvent("session-dom", {
    seq,
    id: `event-${seq}`,
    type: "agent.run.output_delta",
    sessionId: "session-dom",
    payload: { text: `fragment-${seq} ` },
    createdAt: new Date().toISOString(),
  });
  __workspaceAppTest.renderWorkSessionView(session);
}
assert.equal(document.activeElement, replyBox, "activity updates preserve reviewer input focus");
assert.equal(document.querySelectorAll(".message-reply").length, 1, "activity updates preserve the message tray DOM");
assert.match(document.querySelector(".agent-event")?.textContent ?? "", /fragment-100/, "coalesced output updates the existing activity row");


// Review handoffs run through MCP in the active WebUI context; the Workspace
// App does not render a separate reviewer-facing lifecycle surface.
assert.equal(document.querySelector(".review-loop-header"), null, "review-loop state does not create a reviewer UI surface");

const secondSession = __workspaceAppTest.ensureWorkSessionView("session-dom-2", "workspace-dom", "run-dom-2");
secondSession.title = "Second session";
secondSession.updatedAt = new Date(Date.now() + 1_000).toISOString();
// P0.5: the switcher only offers views of the ACTIVE workspace, so the
// session's workspace must be activated before the switcher can render it.
__workspaceAppTest.activateWorkspace("workspace-dom");
await settle();
__workspaceAppTest.renderWorkSessionView(session);
const sessionButtons = [...document.querySelectorAll<HTMLButtonElement>(".session-switcher-item")];
// 3 previous items (history disclosure + two recovered sessions) plus the
// always-reachable "Pending approvals" entry.
assert.equal(sessionButtons.length, 4, "multiple recovered sessions render a switcher, the pending-approvals entry, and the historical-review disclosure");
assert.ok(sessionButtons.some((button) => button.textContent?.includes("Workspace approvals")), "the pending-approvals entry is always reachable");
sessionButtons.find((button) => button.textContent?.includes("Second session"))?.click();
__workspaceAppTest.renderNow();
assert.ok(document.querySelector(".session-switcher-item.selected")?.textContent?.includes("Second session"), "session switcher selects another work session");

// Reconnect replay is cursor-safe and direct approvals remain outside the
// currently selected work session. These are the two UI-side invariants that
// a fresh event watcher must preserve after transport replacement.
const directApprovalEvent = {
  seq: 201,
  id: "approval-event-201",
  type: "policy.approval_requested",
  sessionId: "transport-session",
  workspaceSessionId: "workspace-dom",
  payload: { approvalId: "approval-dom", workspaceId: "workspace-dom", tool: "write", origin: "direct_mcp" },
  createdAt: new Date().toISOString(),
};
assert.equal(
  __workspaceAppTest.workspaceEventTargetSessionId(directApprovalEvent),
  "__approval_center__:workspace-dom",
  "direct approval events use the workspace approval center",
);
assert.equal(
  __workspaceAppTest.workspaceEventTargetSessionId({ ...directApprovalEvent, payload: { ...directApprovalEvent.payload, workSessionId: "session-dom" } }),
  "session-dom",
  "work-session approvals retain their explicit work-session correlation",
);
const approvalCenter = __workspaceAppTest.ensureWorkSessionView("__approval_center__:workspace-dom", "workspace-dom", "");
__workspaceAppTest.reduceWorkSessionEvent("__approval_center__:workspace-dom", directApprovalEvent);
assert.equal(approvalCenter.pendingApprovalCount, 1, "direct approval replay is visible in the approval center");
const replayEvent = {
  seq: 101,
  id: "replay-event-101",
  type: "agent.run.failed",
  sessionId: "session-dom",
  payload: {},
  createdAt: new Date().toISOString(),
};
__workspaceAppTest.reduceWorkSessionEvent("session-dom", replayEvent);
const replaySeq = session.lastSeq;
const replayActivityCount = session.activity.length;
__workspaceAppTest.reduceWorkSessionEvent("session-dom", replayEvent);
assert.equal(session.lastSeq, replaySeq, "overlapping event replay does not move the cursor twice");
assert.equal(session.activity.length, replayActivityCount, "overlapping event replay does not duplicate activity");

// Drive the real boot/connect/reconnect path through a test app host. This is
// intentionally above reducer-level coverage: it verifies a transport error
// reconnects the host, rehydrates durable state, catches up the event cursor,
// and does not blindly replay an ambiguous mutation.
await __workspaceAppTest.boot();
assert.equal(fakeConnectCount, 1, "initial app host connection succeeds");
assert.equal(fakeAppListeners.get("toolresult")?.size, 1, "tool results use one owned additive listener");
fakeApp.emit("toolresult", {
  _meta: { tool: "open_workspace" },
  structuredContent: { workspaceId: "workspace-reconnect" },
  content: [],
});
await settle();
await settle();
assert.equal(__workspaceAppTest.getConnectionState(), "CONNECTED", "app host reaches connected state");
fakeApp.emit("toolresult", {
  _meta: {},
  structuredContent: { tool: "read", path: "src/example.ts", result: "fallback result" },
  content: [{ type: "text", text: "fallback result" }],
});
await settle();
assert.match(document.querySelector(".tool-title")?.textContent ?? "", /Read File/,
  "structuredContent.tool is accepted when _meta.tool is absent");
assert.equal(__workspaceAppTest.getLastToolCard()?.payload?.content?.[0]?.text, "fallback result",
  "the Workspace App fills omitted metadata content from the MCP result content");
fakeApp.emit("toolresult", {
  _meta: { tool: "list_peer_status", card: { tool: "list_peer_status", summary: {
    jobs: [{ jobId: "job_first_page", status: "awaiting_review", displayHint: "Awaiting feedback." }],
    peers: [],
    nextCursor: "cursor-page-2",
  } } },
  structuredContent: {},
  content: [],
});
await settle();
assert.match(document.querySelector(".peer-status-panel")?.textContent ?? "", /job_first_page/,
  "the peer status tool renders its exact current-page job records");
(document.querySelector(".peer-status-page-button:last-of-type") as HTMLButtonElement).click();
await settle();
assert.equal(peerStatusPageCalls, 1, "the peer status next control requests one page");
assert.equal(fakeToolArguments.at(-1)?.arguments?.cursor, "cursor-page-2", "the peer status next request carries the server cursor");
assert.match(document.querySelector(".peer-status-panel")?.textContent ?? "", /job_second_page/,
  "the next peer status page replaces the visible records");
assert.equal((document.querySelector(".peer-status-page-button") as HTMLButtonElement).disabled, false,
  "a previously loaded peer page can be revisited");
(document.querySelector(".peer-status-page-button") as HTMLButtonElement).click();
await settle();
assert.match(document.querySelector(".peer-status-panel")?.textContent ?? "", /job_first_page/,
  "previous returns to the retained peer status page without another server query");
fakeApp.emit("toolresult", {
  _meta: { tool: "show_workspace_ui" },
  structuredContent: { tool: "show_workspace_ui", workspaceId: "workspace-ui-open", root: "/workspace", mode: "checkout", instruction: "Workspace UI ready" },
  content: [{ type: "text", text: "Workspace UI ready" }],
});
await settle();
assert.match(document.querySelector(".tool-title")?.textContent ?? "", /Workspace/,
  "show_workspace_ui renders the workspace surface card");
fakeApp.emit("toolresult", {
  _meta: { tool: "show_changes", card: { tool: "show_changes", workspaceId: "workspace-ui-open", summary: { files: 1 } } },
  structuredContent: { tool: "show_changes", workspaceId: "workspace-ui-open", snapshotKind: "git", snapshotRef: "snapshot-displayed" },
  content: [{ type: "text", text: "diff --git a/file b/file" }],
});
await settle();
assert.match(document.querySelector(".review-checkpoint-status")?.textContent ?? "", /Displayed · awaiting owner acknowledgement/,
  "show_changes is presented as displayed, not acknowledged");
assert.match(document.querySelector(".review-checkpoint-note")?.textContent ?? "", /does not acknowledge, approve, or integrate/,
  "displayed changes are distinct from later workflow states");
fakeApp.emit("toolresult", {
  _meta: { tool: "acknowledge_changes", card: { tool: "acknowledge_changes", workspaceId: "workspace-ui-open", summary: { acknowledged: true, snapshotRef: "snapshot-displayed" } } },
  structuredContent: { tool: "acknowledge_changes", workspaceId: "workspace-ui-open", acknowledged: true, snapshotKind: "git", snapshotRef: "snapshot-displayed" },
  content: [{ type: "text", text: "Displayed snapshot acknowledged." }],
});
await settle();
assert.match(document.querySelector(".review-checkpoint-status")?.textContent ?? "", /Acknowledged · this snapshot only/,
  "acknowledge_changes renders a separate acknowledgement state");
assert.match(document.querySelector(".review-checkpoint-note")?.textContent ?? "", /does not approve, submit, or integrate/,
  "acknowledgement does not imply approval or integration");
assert.ok(__workspaceAppTest.getLastSuccessfulHydrationAt(), "workspace state is hydrated after open_workspace");
const workspaceDomSurfaceCalls = fakeToolArguments.filter((entry) => entry.name === "get_workspace_session_surface"
  && entry.arguments?.workspaceId === "workspace-dom");
assert.equal(workspaceDomSurfaceCalls[0]?.arguments?.filter, "all", "hydration fetches the recent session surface first");
assert.equal(workspaceDomSurfaceCalls[0]?.arguments?.limit, 25, "the first surface page is bounded");
assert.ok(workspaceDomSurfaceCalls.findIndex((entry) => entry.arguments?.filter === "live") > 0,
  "live session pagination follows the first rendered page");
__workspaceAppTest.activateWorkspace("workspace-dom");
__workspaceAppTest.renderWorkSessionView(secondSession);
const agentBars = document.querySelectorAll(".agent-submit-bar");
assert.equal(agentBars.length, 1, "renders create one persistent agent submit bar");
await settle();
const agentSelect = document.querySelector<HTMLSelectElement>(".agent-submit-agent");
assert.ok(agentSelect, "agent task bar exposes live registered-agent selection");
assert.deepEqual([...agentSelect!.options].map((option) => option.value), ["", "hermes-agent", "cli-coding-agent"], "selector includes registered agents and their live dispatchability state");
const submitButton = document.querySelector<HTMLButtonElement>(".agent-submit-btn");
agentSelect!.value = "cli-coding-agent";
agentSelect!.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
assert.equal(submitButton?.disabled, true, "an unavailable explicitly selected agent cannot be dispatched");
assert.match(document.querySelector(".agent-submit-status")?.textContent ?? "", /heartbeat unavailable/, "the unavailable peer's actual discovery reason is shown");
agentSelect!.value = "hermes-agent";
agentSelect!.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
const agentInput = document.querySelector<HTMLTextAreaElement>(".agent-submit-input");
assert.ok(agentInput, "the agent task editor is multiline");
agentInput.value = "line one\nline two";
agentInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
agentInput.focus();
agentInput.setSelectionRange(3, 7);
const callsBeforeEditorKeys = fakeToolCalls.length;
agentInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
assert.equal(fakeToolCalls.length, callsBeforeEditorKeys, "plain Enter inserts a newline without submitting");
assert.equal(document.activeElement, agentInput, "agent editor is focused before the application rerender");
__workspaceAppTest.renderNow();
assert.equal(document.querySelectorAll(".agent-submit-bar").length, 1, "telemetry renders do not duplicate the agent submit bar");
assert.equal(document.querySelector<HTMLTextAreaElement>(".agent-submit-input")?.value, "line one\nline two", "draft persists across renders");
assert.equal(document.activeElement, agentInput, "agent editor focus persists across renders");
assert.equal(document.querySelector<HTMLTextAreaElement>(".agent-submit-input")?.selectionStart, 3, "agent editor selection persists across renders");
agentInput.value = "::chatgpt-content-reference::";
agentInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
assert.equal(document.querySelector<HTMLElement>(".agent-submit-reference-warning")?.hidden, false, "reference-only input is warned without being removed");
assert.equal(document.querySelector<HTMLTextAreaElement>(".agent-submit-input")?.value, "::chatgpt-content-reference::", "reference-only warning keeps the pasted content visible");
const replayedActivity = document.querySelectorAll(".agent-event").length;
await waitForAssertion(
  () => __workspaceAppTest.getWorkSessionView("session-dom")?.lastSeq === 102
    && __workspaceAppTest.getWorkSessionView("session-reconnect")?.lastSeq === 6,
  `workspace hydration replays the committed event and advances the durable event cursor; active=${__workspaceAppTest.getActiveWorkspaceId()} domSeq=${__workspaceAppTest.getWorkSessionView("session-dom")?.lastSeq} reconnectSeq=${__workspaceAppTest.getWorkSessionView("session-reconnect")?.lastSeq} awaitCalls=${fakeToolCalls.filter((name) => name === "await_workspace_events").length}`,
);
const eventCatchup = fakeToolArguments.find((entry) => entry.name === "await_workspace_events"
  && entry.arguments?.workspaceId === "workspace-dom"
  && entry.arguments?.timeoutMs === 0);
assert.equal(eventCatchup?.arguments?.timeoutMs, 0, "catch-up is nonblocking; the durable watcher owns the long wait");
for (const metric of ["surface_first_page_ms", "first_useful_paint_ms", "approval_hydration_ms", "hydration_complete_ms"]) {
  assert.ok(performance.getEntriesByName(`kontrol.${metric}`).length > 0, `startup timing records ${metric}`);
}
assert.equal(__workspaceAppTest.getWorkSessionView("session-dom")?.lastSeq, 102, "snapshot replay materializes a committed event during pagination");
assert.equal(
  __workspaceAppTest.getWorkSessionView("session-reconnect")?.lastSeq,
  6,
  "event watcher catches up the durable event cursor",
);

agentInput.value = "line one\nline two";
agentInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
agentInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
await settle();
assert.ok(fakeToolCalls.includes("submit_to_coding_agent"), "Ctrl+Enter submits the multiline agent task");
const dispatchArgs = fakeToolArguments.slice().reverse().find((entry) => entry.name === "submit_to_coding_agent")?.arguments;
assert.equal(dispatchArgs?.agentName, "hermes-agent", "the selected registered agent is passed explicitly");
assert.equal(dispatchArgs?.dispatchIntent, "required_delegate", "an explicitly selected agent cannot fall back to another adapter");

const surfaceCallsBeforeReconnect = fakeToolCalls.filter((name) => name === "get_workspace_session_surface").length;
fakeSurfaceFailures = 1;
await __workspaceAppTest.callServerToolChecked({
  name: "get_workspace_session_surface",
  arguments: { workspaceId: "workspace-reconnect", filter: "live", limit: 50 },
});
await settle();
assert.ok(fakeConnectCount >= 2, "transport failure creates a fresh app host connection");
assert.equal(__workspaceAppTest.getConnectionState(), "CONNECTED", "reconnected app host returns to connected state");
assert.equal(fakeAppListeners.get("toolresult")?.size, 1, "reconnect removes the old listener before adding the replacement listener");
assert.equal(fakeAppListeners.get("hostcontextchanged")?.size, 1, "host context listener is not duplicated across reconnects");
assert.ok(
  fakeToolCalls.filter((name) => name === "get_workspace_session_surface").length > surfaceCallsBeforeReconnect + 1,
  "reconnect rehydrates durable workspace state before/alongside the safe retry",
);

// Historical review loading must page in the server's descending keyset order,
// keep loading visible while a request is in flight, and stop only at the end.
{
  __workspaceAppTest.activateWorkspace("workspace-reconnect");
  __workspaceAppTest.renderWorkSessionView(__workspaceAppTest.getWorkSessionView("session-reconnect")!);
  let releaseFirstPage!: (value: unknown) => void;
  fakeHistoricalResponse = () => new Promise((resolve) => { releaseFirstPage = resolve; });
  const firstPageLoad = __workspaceAppTest.loadHistoricalPendingReviews();
  await settle();
  __workspaceAppTest.renderWorkSessionView(__workspaceAppTest.getWorkSessionView("session-reconnect")!);
  assert.match(document.querySelector<HTMLButtonElement>(".history-action")?.textContent ?? "", /Loading older pending reviews/,
    "history load state is visible while the server request is pending");
  const firstPageSessions = Array.from({ length: 100 }, (_, index) => ({
    sessionId: `history-${String(199 - index).padStart(3, "0")}`,
    workspaceSessionId: "workspace-reconnect", status: "awaiting_review", runtimeState: "stale", lifecycle: "stale",
    submittedBy: "reviewer", updatedAt: "2025-01-01T00:00:00.000Z", lastSeq: 0,
  }));
  releaseFirstPage({ isError: false, content: [], structuredContent: { lastSeq: 0, sessions: firstPageSessions } });
  await firstPageLoad;
  __workspaceAppTest.renderWorkSessionView(__workspaceAppTest.getWorkSessionView("session-reconnect")!);
  assert.match(document.querySelector<HTMLButtonElement>(".history-action")?.textContent ?? "", /Load more older pending reviews/,
    "a full page advertises that older history remains available");
  fakeHistoricalResponse = async () => ({ isError: false, content: [], structuredContent: { lastSeq: 0, sessions: [{
    sessionId: "history-099", workspaceSessionId: "workspace-reconnect", status: "awaiting_review", runtimeState: "stale", lifecycle: "stale",
    submittedBy: "reviewer", updatedAt: "2025-01-01T00:00:00.000Z", lastSeq: 0,
  }] } });
  await __workspaceAppTest.loadHistoricalPendingReviews();
  const historicalCalls = fakeToolArguments.filter((entry) => entry.name === "get_workspace_session_surface" && entry.arguments?.filter === "stale_pending_review");
  assert.equal(historicalCalls.length, 2, "history is loaded as bounded pages");
  assert.deepEqual({ afterUpdatedAt: historicalCalls[1]?.arguments?.afterUpdatedAt, afterSessionId: historicalCalls[1]?.arguments?.afterSessionId },
    { afterUpdatedAt: "2025-01-01T00:00:00.000Z", afterSessionId: "history-100" },
    "the second history page uses the exact timestamp-plus-session keyset cursor");
  __workspaceAppTest.renderWorkSessionView(__workspaceAppTest.getWorkSessionView("session-reconnect")!);
  const historyEnd = document.querySelector<HTMLButtonElement>(".history-action");
  assert.match(historyEnd?.textContent ?? "", /No older pending reviews/, "the UI visibly marks the end of history");
  assert.equal(historyEnd?.disabled, true);
  fakeHistoricalResponse = undefined;

  __workspaceAppTest.activateWorkspace("workspace-history-race");
  let releaseStalePage!: (value: unknown) => void;
  fakeHistoricalResponse = () => new Promise((resolve) => { releaseStalePage = resolve; });
  const stalePageLoad = __workspaceAppTest.loadHistoricalPendingReviews();
  await settle();
  assert.equal(__workspaceAppTest.isHistoricalPendingReviewsLoading(), true);
  __workspaceAppTest.activateWorkspace("workspace-history-next");
  assert.equal(__workspaceAppTest.isHistoricalPendingReviewsLoading(), false, "switching workspaces releases the prior history loading state");
  releaseStalePage({ isError: false, content: [], structuredContent: { lastSeq: 0, sessions: [{
    sessionId: "must-not-leak", workspaceSessionId: "workspace-history-race", status: "awaiting_review", runtimeState: "stale", lifecycle: "stale",
    submittedBy: "reviewer", updatedAt: "2025-01-01T00:00:00.000Z", lastSeq: 0,
  }] } });
  await stalePageLoad;
  assert.equal(__workspaceAppTest.getWorkSessionView("must-not-leak"), undefined, "late history results from a previous workspace are discarded");
  fakeHistoricalResponse = undefined;
}

await assert.rejects(
  __workspaceAppTest.callServerToolChecked({
    name: "provide_review_feedback",
    arguments: { sessionId: "session-reconnect", submissionId: "submission-1", comments: "ambiguous" },
  }),
  (error) => error instanceof AmbiguousMutationError && error.operation === "provide_review_feedback",
  "ambiguous mutations are not blindly replayed after reconnect",
);
assert.equal(fakeMutationCalls, 1, "ambiguous mutation is sent only once");
assert.ok(fakeConnectCount >= 3, "mutation transport failure also reconnects the app host");

// P0.3 — a NEW direct approval surfaces without a manual switch, an approval
// center selection is restored after resolution, and active reviewer input
// keeps focus (the banner carries the action instead). Runs while the host is
// still connected: the auto-switch renders through the normal render path.
{
  __workspaceAppTest.activateWorkspace("workspace-dom");
  const preApproval = __workspaceAppTest.ensureWorkSessionView("session-dom", "workspace-dom", "run-dom");
  // The earlier replay block left an approval pending in the center; clear it
  // so the attention assertions below start from a quiet workspace.
  const staleCenter = __workspaceAppTest.ensureWorkSessionView("__approval_center__:workspace-dom", "workspace-dom", "");
  staleCenter.policyApprovals.delete("approval-dom");
  staleCenter.pendingApprovalCount = staleCenter.policyApprovals.size;
  __workspaceAppTest.selectWorkSession("session-dom");
  await settle();
  __workspaceAppTest.renderWorkSessionView(preApproval);
  assert.ok(
    document.querySelector(".session-switcher-item.selected")?.textContent?.includes("DOM lifecycle"),
    "reviewer starts on a normal work-session surface",
  );
  const approvalCenterView = __workspaceAppTest.ensureWorkSessionView("__approval_center__:workspace-dom", "workspace-dom", "");
  // The focus-preservation assertions later in this block rely on a starting
  // state with no active reviewer input.
  (document.activeElement as HTMLElement | null)?.blur?.();
  // Real delivery order: the approval row reduces into the center first, then
  // the watcher's surface hook fires for the new approval.
  __workspaceAppTest.reduceWorkSessionEvent("__approval_center__:workspace-dom", {
    seq: 300,
    id: "approval-event-300",
    type: "policy.approval_requested",
    sessionId: "workspace-dom",
    workspaceSessionId: "workspace-dom",
    payload: { approvalId: "approval-auto-1", workspaceId: "workspace-dom", tool: "bash", origin: "direct_mcp" },
    createdAt: new Date().toISOString(),
  });
  __workspaceAppTest.surfaceNewDirectApproval("workspace-dom", "approval-auto-1");
  await settle();
  assert.equal(
    __workspaceAppTest.getSelectedWorkSessionId(),
    "__approval_center__:workspace-dom",
    "a new direct approval auto-selects the workspace approval center",
  );
  assert.ok(
    document.body.textContent?.includes("Workspace approvals"),
    "the approval center surface renders after the auto-switch",
  );
  assert.ok(
    document.body.textContent?.includes("Approve") || document.body.textContent?.includes("approval"),
    "the pending approval is actionable on the auto-selected surface",
  );
  approvalCenterView.policyApprovals.delete("approval-auto-1");
  approvalCenterView.pendingApprovalCount = 0;
  __workspaceAppTest.surfaceNewDirectApprovalResolved("workspace-dom");
  await settle();
  assert.equal(
    __workspaceAppTest.getSelectedWorkSessionId(),
    "session-dom",
    "resolution restores the pre-approval selection",
  );
  __workspaceAppTest.renderWorkSessionView(preApproval);
  assert.ok(
    document.querySelector(".session-switcher-item.selected")?.textContent?.includes("DOM lifecycle"),
    "resolution restores the pre-approval surface",
  );

  // Focus preservation: an in-progress reviewer reply is never interrupted.
  __workspaceAppTest.selectWorkSession("session-dom");
  __workspaceAppTest.renderWorkSessionView(preApproval);
  const reply = document.querySelector<HTMLTextAreaElement>(".message-reply");
  assert.ok(reply, "reply control is rendered on the session surface");
  reply?.focus();
  __workspaceAppTest.reduceWorkSessionEvent("__approval_center__:workspace-dom", {
    seq: 301,
    id: "approval-event-301",
    type: "policy.approval_requested",
    sessionId: "workspace-dom",
    workspaceSessionId: "workspace-dom",
    payload: { approvalId: "approval-auto-2", workspaceId: "workspace-dom", tool: "bash", origin: "direct_mcp" },
    createdAt: new Date().toISOString(),
  });
  __workspaceAppTest.surfaceNewDirectApproval("workspace-dom", "approval-auto-2");
  assert.equal(document.activeElement, reply, "reviewer input focus is preserved on a new approval");
  assert.equal(
    __workspaceAppTest.getSelectedWorkSessionId(),
    "session-dom",
    "focus retention also means the selection stays on the reviewer's surface",
  );
  __workspaceAppTest.renderWorkSessionView(preApproval);
  assert.ok(
    document.body.textContent?.includes("Needs approval"),
    "the banner still advertises the pending approval while focus is retained",
  );
  const approvalCenterAfterFocus = __workspaceAppTest.getWorkSessionView("__approval_center__:workspace-dom");
  approvalCenterAfterFocus?.policyApprovals.set("approval-auto-2", { approvalId: "approval-auto-2" } as never);
  __workspaceAppTest.renderWorkSessionView(approvalCenterAfterFocus!);
  assert.ok(
    document.body.textContent?.includes("Workspace approvals"),
    "the switcher offers the approval center without stealing focus",
  );
  approvalCenterAfterFocus?.policyApprovals.clear();
  if (approvalCenterAfterFocus) approvalCenterAfterFocus.pendingApprovalCount = 0;
}

// P0.4/P0.5 — workspace isolation: a pending approval of workspace A must be
// invisible while workspace B is active, and switching back to A restores it.
{
  __workspaceAppTest.activateWorkspace("workspace-isolation-a");
  const centerA = __workspaceAppTest.ensureWorkSessionView("__approval_center__:workspace-isolation-a", "workspace-isolation-a", "");
  __workspaceAppTest.reduceWorkSessionEvent("__approval_center__:workspace-isolation-a", {
    seq: 400,
    id: "approval-event-400",
    type: "policy.approval_requested",
    sessionId: "workspace-isolation-a",
    workspaceSessionId: "workspace-isolation-a",
    payload: { approvalId: "approval-a", workspaceId: "workspace-isolation-a", tool: "bash", origin: "direct_mcp" },
    createdAt: new Date().toISOString(),
  });
  (document.activeElement as HTMLElement | null)?.blur?.();
  assert.equal(
    __workspaceAppTest.getWorkSessionView("__approval_center__:workspace-isolation-a")?.pendingApprovalCount,
    1,
    "workspace A has a pending approval",
  );
  __workspaceAppTest.activateWorkspace("workspace-isolation-b");
  const centerB = __workspaceAppTest.ensureWorkSessionView("__approval_center__:workspace-isolation-b", "workspace-isolation-b", "");
  __workspaceAppTest.renderWorkSessionView(centerB);
  assert.equal(
    centerB.policyApprovals.size,
    0,
    "workspace B's approval center must not inherit workspace A's approvals",
  );
  assert.equal(
    (document.body.textContent?.includes("approval-a") ? 1 : 0) + (document.querySelector(".approval-list")?.childElementCount ?? 0),
    0,
    "workspace A's approval must not render while workspace B is active",
  );
  assert.equal(
    __workspaceAppTest.getSelectedWorkSessionId() === "__approval_center__:workspace-isolation-a",
    false,
    "a workspace transition must drop a selection that belongs to another workspace",
  );
  __workspaceAppTest.activateWorkspace("workspace-isolation-a");
  __workspaceAppTest.renderWorkSessionView(centerA);
  assert.equal(
    centerA.pendingApprovalCount,
    1,
    "switching back to workspace A restores its pending approval",
  );
  centerA.policyApprovals.clear();
  centerA.pendingApprovalCount = 0;
  centerB.policyApprovals.clear();
}

// P0 — lost approval-response reconciliation: a server that already resolved
// an approval whose response transport died must win on reconnect. The stale
// local card disappears when the authoritative pending list omits it.
{
  __workspaceAppTest.activateWorkspace("workspace-dom");
  const center = __workspaceAppTest.ensureWorkSessionView("__approval_center__:workspace-dom", "workspace-dom", "");
  center.policyApprovals.set("approval-stale", { approvalId: "approval-stale", tool: "write" } as never);
  center.pendingApprovalCount = 1;
  __workspaceAppTest.reconcileAuthoritativeApprovals(
    [],
    new Set(["approval-live"]),
    "workspace-dom",
  );
  assert.equal(
    center.policyApprovals.has("approval-stale"),
    false,
    "a locally-pending card the server no longer lists must be dropped",
  );
  assert.equal(
    center.pendingApprovalCount,
    0,
    "the approval count must reflect the authoritative server set",
  );
}

await fakeApp.onteardown?.();
assert.equal(__workspaceAppTest.getConnectionState(), "DISCONNECTED", "app teardown marks the host disconnected");
(globalThis as { __KONTROL_UI_TEST_APP_FACTORY__?: () => never }).__KONTROL_UI_TEST_APP_FACTORY__ = undefined;

// APPROVAL-01 — fresh-iframe bootstrap: a newly mounted Workspace App whose
// FIRST tool result is an approval_required card (no prior open_workspace)
// must activate the workspace, create/surface the approval center, render
// actionable controls, and call list_pending_approvals. This is the exact
// dead-end where the request reached the server, was persisted, expired, and
// the reviewer never saw it.
{
  // Fresh module state = fresh iframe. The factory and connect log are reset
  // too so assertions measure only this scenario.
  fakeToolCalls.length = 0;
  fakeReplayDelivered = false;
  // The approval the model received was persisted server-side before the
  // response was returned — mirror that authoritative durable state.
  fakePendingApprovals.set("workspace-fresh", [{
    approvalId: "approval-fresh-1",
    workspaceId: "workspace-fresh",
    workspaceSessionId: "workspace-fresh",
    tool: "bash",
    origin: "direct_mcp",
  }]);
  fakePendingApprovals.set("workspace-second", [{
    approvalId: "approval-fresh-2",
    workspaceId: "workspace-second",
    workspaceSessionId: "workspace-second",
    tool: "bash",
    origin: "direct_mcp",
  }]);
  (globalThis as { __KONTROL_UI_TEST_APP_FACTORY__?: () => never }).__KONTROL_UI_TEST_APP_FACTORY__ = () => fakeApp as never;
  const freshApp = await import(`./workspace-app.js?fresh-approval=${Date.now()}`);
  const fresh = (freshApp as typeof import("./workspace-app.js")).__workspaceAppTest;
  await fresh.boot();
  assert.equal(fresh.getActiveWorkspaceId(), null, "a fresh iframe has no active workspace before any result");
  fakeEventDelivered = true; // keep the event watcher parked; no replay needed

fakeApp.emit("toolresult", {
    _meta: {
      tool: "bash",
      card: {
        tool: "bash",
        workspaceId: "workspace-fresh",
        status: "approval_required",
        approvalId: "approval-fresh-1",
        resumeArgument: "approvalResumeId",
        retryable: true,
        summary: { status: "approval_required", approvalId: "approval-fresh-1", command: "env" },
      },
    },
    structuredContent: {
      result: "Approval required. Approve approval-fresh-1 in the Kontrol review UI, then retry this exact tool call with approvalResumeId set to approval-fresh-1.",
      status: "approval_required",
      approvalId: "approval-fresh-1",
      retryable: true,
    },
    content: [{ type: "text", text: "Approval required." }],
  });
  await settle();
  await settle();

  assert.equal(fresh.getLastToolCard()?.payload?.content?.[0]?.text, "Approval required.",
    "approval cards also fall back to the result content when metadata omits a duplicate");

  assert.equal(
    fresh.getActiveWorkspaceId(),
    "workspace-fresh",
    "an approval_required result alone activates its workspace",
  );
  const freshCenter = fresh.getWorkSessionView("__approval_center__:workspace-fresh");
  assert.ok(freshCenter, "the workspace approval center is created from the result alone");
  assert.ok(
    freshCenter?.policyApprovals.has("approval-fresh-1"),
    "the approval from the result is merged into the center without waiting for replay",
  );
  assert.equal(freshCenter?.pendingApprovalCount, 1, "the pending count reflects the merged approval");
  assert.equal(
    fresh.getSelectedWorkSessionId(),
    "__approval_center__:workspace-fresh",
    "the approval center is auto-selected so the reviewer sees it",
  );
  assert.ok(
    fakeToolCalls.includes("list_pending_approvals"),
    "rehydration lists pending approvals for the activated workspace",
  );
  assert.ok(
    document.body.textContent?.includes("Workspace approvals"),
    "the approval center surface renders",
  );
  assert.ok(
    document.querySelector(".approval-list") || document.body.textContent?.includes("Approve"),
    "Approve/Deny controls render on the surfaced center",
  );

  // Switching to a second, completely separate workspace must not inherit the
  // first workspace's approval, and back again restores it.
fakeApp.emit("toolresult", {
    _meta: {
      tool: "bash",
      card: {
        tool: "bash",
        workspaceId: "workspace-second",
        status: "approval_required",
        approvalId: "approval-fresh-2",
        resumeArgument: "approvalResumeId",
        retryable: true,
        summary: { status: "approval_required", approvalId: "approval-fresh-2", command: "env" },
        payload: { content: [{ type: "text", text: "Approval required." }] },
      },
    },
    structuredContent: {
      result: "Approval required. Approve approval-fresh-2 in the Kontrol review UI.",
      status: "approval_required",
      approvalId: "approval-fresh-2",
      retryable: true,
    },
    content: [{ type: "text", text: "Approval required." }],
  });
  await settle();
  await settle();
  assert.equal(fresh.getActiveWorkspaceId(), "workspace-second", "the second result activates the second workspace");
  const secondCenter = fresh.getWorkSessionView("__approval_center__:workspace-second");
  assert.ok(secondCenter?.policyApprovals.has("approval-fresh-2"), "the second workspace's own approval is merged");
  assert.equal(
    secondCenter?.policyApprovals.has("approval-fresh-1"),
    false,
    "the second workspace's center must not inherit the first workspace's approval",
  );

  await fakeApp.onteardown?.();
  (globalThis as { __KONTROL_UI_TEST_APP_FACTORY__?: () => never }).__KONTROL_UI_TEST_APP_FACTORY__ = undefined;
}

// Activation is itself the renderer entrypoint for the existing Workspace App
// message bridge. It must select the authorized workspace and deliver the
// queued packet without a separate review surface or unrelated renderer call.
{
  fakeToolCalls.length = 0;
  fakeReviewMessage = undefined;
  fakeReviewQueue = [{
    threadId: "review-thread-1",
    handoffId: "review-handoff-1",
    handoffRevision: 1,
    payloadSha256: "b".repeat(64),
    packet: { submission: { submissionId: "submission-first" } },
  }];
  fakeEventDelivered = true;
  fakeReplayDelivered = true;
  parkedWorkspaceWatchers.delete("workspace-review-activation");
  (globalThis as { __KONTROL_UI_TEST_APP_FACTORY__?: () => never }).__KONTROL_UI_TEST_APP_FACTORY__ = () => fakeApp as never;
  const freshApp = await import(`./workspace-app.js?review-activation=${Date.now()}`);
  const fresh = (freshApp as typeof import("./workspace-app.js")).__workspaceAppTest;
  await fresh.boot();
  fakeApp.emit("toolresult", {
    structuredContent: {
      tool: "activate_review_thread",
      threadId: "review-thread-1",
      reviewThreadId: "review-thread-1",
      workspaceId: "workspace-review-activation",
      status: "active",
    },
    content: [{ type: "text", text: "Review thread activated." }],
  });
  for (let attempt = 0; attempt < 8 && !fakeReviewMessage; attempt += 1) await settle();
  assert.equal(fresh.getActiveWorkspaceId(), "workspace-review-activation",
    "activation selects the workspace for event recovery");
  assert.ok(fakeToolCalls.includes("claim_review_thread_deliveries"),
    "the activation event drains the review queue in the new app instance");
  assert.match(fakeReviewMessage ?? "", /review-handoff-1/,
    "the first queued submission reaches the active WebUI conversation");
  assert.ok(fakeToolCalls.includes("acknowledge_review_thread_delivery"),
    "host acceptance is recorded after the WebUI accepts the message");
  assert.equal(fresh.getLastToolCard(), null, "activation does not create a reviewer-specific tool card");
  assert.equal(document.querySelector(".review-loop-header"), null, "activation adds no reviewer dashboard or lifecycle screen");
  await fakeApp.onteardown?.();
  (globalThis as { __KONTROL_UI_TEST_APP_FACTORY__?: () => never }).__KONTROL_UI_TEST_APP_FACTORY__ = undefined;
}


console.log("workspace-app DOM: rich renderer mount/update/unmount passed");
