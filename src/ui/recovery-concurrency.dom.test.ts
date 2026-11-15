/**
 * Sections 7 & 8 UI recovery & concurrency regressions:
 * - Single-flight queueSessionRehydration under simultaneous triggers
 * - Delayed promises: workspace switch during recovery, approval arrival during recovery, stale completion
 * - Programmatic submitPolicyApproval() blocked while uiMutationsAllowed() is false
 * - approval_recovery_unavailable card state & Retry transition (degraded -> recovering -> healthy/forbidden/degraded/disconnected)
 */
import type { LifecycleHost } from "./connection-lifecycle.js";
import type { HydrationHost } from "./session-hydration.js";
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
})) {
  Object.defineProperty(globalThis, name, { configurable: true, value });
}
const dom = { cleanup: () => jsdom.window.close() };
const {
  queueSessionRehydration,
  rehydrateWorkspaceApprovals,
  setHydrationHost,
} = await import("./session-hydration.js");
const {
  renderApprovalRecoveryIndicator,
  setLifecycleHost,
} = await import("./connection-lifecycle.js");
const {
  renderPolicyApproval,
  setFeedbackHost,
  submitPolicyApproval,
} = await import("./review-feedback.js");
const { setServerToolHost } = await import("./server-tool-call.js");
const {
  bumpApprovalGeneration,
  ensureWorkSessionView,
  mergePendingApproval,
  workSessionViews,
} = await import("./session-views.js");
const { approvalCenterId } = await import("./approval-center.js");

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

try {
  let activeWorkspaceId: string | null = "ws-1";
  let connected = true;
  let rehydrationPromise: Promise<void> | null = null;
  let rehydrationRequested = false;
  let approvalRecoveryState: "healthy" | "recovering" | "degraded" | "forbidden" | "disconnected" = "healthy";
  let watcherGen = 0;
  let selectedWorkSessionId: string | null = null;
  const providedCalls: Array<Record<string, unknown>> = [];

  let listSessionsDeferred = deferred<any>();
  let listApprovalsDeferred = deferred<any>();
  let listApprovalsCalled = deferred<void>();
  let listGrantsDeferred = deferred<any>();
  let listApprovalsShouldFail: Error | null = null;

  const fakeApp = {
    callServerTool: async (req: { name: string; arguments?: Record<string, unknown> }) => {
      if (req.name === "list_work_sessions") return listSessionsDeferred.promise;
      if (req.name === "list_pending_approvals") {
        listApprovalsCalled.resolve();
        if (listApprovalsShouldFail) throw listApprovalsShouldFail;
        return listApprovalsDeferred.promise;
      }
      if (req.name === "list_policy_grants") return listGrantsDeferred.promise;
      if (req.name === "provide_policy_approval") {
        providedCalls.push(req.arguments ?? {});
        return { structuredContent: { status: "recorded" } };
      }
      return { structuredContent: {} };
    },
  };

  setServerToolHost({ getApp: () => fakeApp as never, reconnect: async () => undefined });
  setHydrationHost({
    getApp: () => fakeApp as never,
    getActiveWorkspaceId: () => activeWorkspaceId,
    connected: () => connected,
    rehydrationPromise: () => rehydrationPromise,
    setRehydrationPromise: (p: any) => { rehydrationPromise = p; },
    rehydrationRequested: () => rehydrationRequested,
    setRehydrationRequested: (v: any) => { rehydrationRequested = v; },
    getSelectedWorkSessionId: () => selectedWorkSessionId,
    setSelectedWorkSessionId: (v: any) => { selectedWorkSessionId = v; },
    workspaceEventCursor: () => 0,
    setWorkspaceEventCursor: () => undefined,
    workspaceWatcherGeneration: () => watcherGen,
    bumpWorkspaceWatcherGeneration: () => ++watcherGen,
    setApprovalRecoveryState: (v: any) => { approvalRecoveryState = v; },
    setLastSuccessfulHydrationAt: () => undefined,
    setErrorMessage: () => undefined,
    noteHydrationFailure: () => undefined,
    scheduleRender: () => undefined,
    approvalAttentionDelivered: new Set<string>(),
  } as unknown as HydrationHost);
  setLifecycleHost({
    isConnected: () => connected,
    connectionState: () => (connected ? "CONNECTED" : "DISCONNECTED"),
    approvalRecoveryState: () => approvalRecoveryState,
    setApprovalRecoveryState: (v: any) => { approvalRecoveryState = v; },
    getActiveWorkspaceId: () => activeWorkspaceId,
    getSelectedWorkSessionId: () => selectedWorkSessionId,
    setSelectedWorkSessionId: () => undefined,
    activateWorkspace: () => undefined,
    queueSessionRehydration,
    scheduleRender: () => undefined,
    replaceSurfaceChildren: () => undefined,
    maybeAppendAgentBar: () => undefined,
    uiMutationsAllowed: () => connected && !rehydrationPromise,
    renderPolicyApprovalCard: (v: any, a: any) => renderPolicyApproval(v, a),
    workspaceNotice: () => null,
    setWorkspaceNotice: () => undefined,
    onRetryAuth: () => undefined,
  } as unknown as LifecycleHost);
  setFeedbackHost({
    hydrateWorkSessionSnapshot: async () => undefined,
    getApp: () => fakeApp as never,
    render: () => undefined,
    scheduleRender: () => undefined,
    uiMutationsAllowed: () => connected && !rehydrationPromise,
    newClientMutationId: () => "mut-1",
    activateWorkspace: () => undefined,
    renderEmpty: () => undefined,
    workspaceApprovalConfirmations: new Set<string>(),
    getActiveWorkspaceId: () => activeWorkspaceId,
    getSelectedWorkSessionId: () => selectedWorkSessionId,
    setSelectedWorkSessionId: () => undefined,
    setLastToolCard: () => undefined,
    replaceSurfaceChildren: () => undefined,
    maybeAppendAgentBar: () => undefined,
    rehydrateWorkspaceApprovals: (wsId) => { void rehydrateWorkspaceApprovals(wsId); },
  });

  // ── 1 & 2: Single-flight recovery + programmatic mutation guard during recovery ──
  queueSessionRehydration();
  const firstPromise = rehydrationPromise;
  assert.ok(firstPromise, "rehydrationPromise must be stored immediately");
  queueSessionRehydration();
  assert.equal(rehydrationPromise, firstPromise, "overlapping trigger must reuse single-flight promise");

  // Programmatic submitPolicyApproval during recovery must be blocked
  const center1 = ensureWorkSessionView(approvalCenterId("ws-1"), "ws-1", "");
  mergePendingApproval(center1, {
    approvalId: "app-during-recovery",
    workspaceId: "ws-1",
    tool: "bash",
    options: [{ id: "approve", label: "Approve", effect: "approve", scope: "once" }],
  }, "ws-1");
  await submitPolicyApproval(center1, "app-during-recovery", "approve");
  assert.equal(providedCalls.length, 0, "no mutation may escape the recovery fence");
  listSessionsDeferred.resolve({ structuredContent: { sessions: [] } });
  listApprovalsDeferred.resolve({ structuredContent: { approvals: [] } });
  listGrantsDeferred.resolve({ structuredContent: { grants: [] } });
  await firstPromise;

  // ── 4: Approval arrival during in-flight recovery (generation fence) ──
  listSessionsDeferred = deferred();
  listApprovalsDeferred = deferred();
  listApprovalsCalled = deferred();
  listGrantsDeferred = deferred();
  queueSessionRehydration();
  const fencePromise = rehydrationPromise!;
  listSessionsDeferred.resolve({ structuredContent: { sessions: [] } });
  await listApprovalsCalled.promise;
  // A new approval arrives locally before list_pending_approvals resolves
  bumpApprovalGeneration("ws-1");
  mergePendingApproval(center1, {
    approvalId: "app-arrived-inflight",
    workspaceId: "ws-1",
    tool: "write",
    options: [{ id: "approve", label: "Approve", effect: "approve", scope: "once" }],
  }, "ws-1");
  listApprovalsDeferred.resolve({ structuredContent: { approvals: [] } });
  listGrantsDeferred.resolve({ structuredContent: { grants: [] } });
  await fencePromise;
  assert.equal(center1.policyApprovals.has("app-arrived-inflight"), true, "stale listing must not erase inflight approval");

  // ── 3 & 5: Workspace switch during recovery & stale completion ──
  listSessionsDeferred = deferred();
  listApprovalsDeferred = deferred();
  listApprovalsCalled = deferred();
  listGrantsDeferred = deferred();
  queueSessionRehydration();
  const secondPromise = rehydrationPromise;
  assert.ok(secondPromise);
  activeWorkspaceId = "ws-2";
  listSessionsDeferred.resolve({ structuredContent: { sessions: [] } });
  listApprovalsDeferred.resolve({ structuredContent: { approvals: [] } });
  listGrantsDeferred.resolve({ structuredContent: { grants: [] } });
  await secondPromise;
  assert.equal(rehydrationPromise, null);

  // ── 7 & 8: Retry transitions degraded -> recovering -> forbidden/degraded/healthy & approval_recovery_unavailable ──
  activeWorkspaceId = "ws-1";
  const partialView = ensureWorkSessionView(approvalCenterId("ws-1"), "ws-1", "");
  mergePendingApproval(partialView, {
    approvalId: "app-partial",
    workspaceId: "ws-1",
    tool: "bash",
    command: "rm -rf /tmp/test",
  }, "ws-1");

  listApprovalsShouldFail = new Error("Forbidden: [review_context_missing]");
  await rehydrateWorkspaceApprovals("ws-1");
  assert.equal(approvalRecoveryState, "forbidden");
  const partialCard = partialView.policyApprovals.get("app-partial")!;
  assert.equal(partialCard.approvalRecoveryUnavailable, true);
  const renderedCard = renderPolicyApproval(partialView, partialCard);
  assert.equal(renderedCard.dataset.approvalCondition, "approval_recovery_unavailable");
  assert.match(renderedCard.textContent ?? "", /Retry authoritative retrieval/);
  assert.doesNotMatch(renderedCard.textContent ?? "", /Approve Once/);

  // Retry from degraded -> recovering -> healthy
  approvalRecoveryState = "degraded";
  const indicator = renderApprovalRecoveryIndicator();
  const retryBtn = indicator.querySelector("button")!;
  listSessionsDeferred = deferred();
  listApprovalsDeferred = deferred();
  listGrantsDeferred = deferred();
  listApprovalsShouldFail = null;
  retryBtn.click();
  assert.equal(approvalRecoveryState, "recovering", "Retry must transition to recovering, never healthy prematurely");
  listSessionsDeferred.resolve({ structuredContent: { sessions: [] } });
  listApprovalsDeferred.resolve({
    structuredContent: {
      approvals: [{
        approvalId: "app-partial",
        workspaceId: "ws-1",
        tool: "bash",
        options: [{ id: "approve", label: "Approve Once", effect: "approve", scope: "once" }],
      }],
    },
  });
  listGrantsDeferred.resolve({ structuredContent: { grants: [] } });
  await rehydrationPromise;
  assert.equal(
    approvalRecoveryState,
    "healthy",
    `expected healthy, got ${approvalRecoveryState}; recoveryError=${partialView.policyApprovals.get("app-partial")?.recoveryError}`,
  );
  assert.equal(partialView.policyApprovals.get("app-partial")?.approvalRecoveryUnavailable, false);

  workSessionViews.clear();
  console.log("recovery-concurrency.dom.test.ts: all assertions passed");
} finally {
  dom.cleanup();
}
process.exit(0);
