/**
 * A-006 — approval hydrator lifecycle regressions:
 * 1. Out-of-order listings: a stale listing must not erase a locally newer
 *    decision (generation fencing).
 * 2. Unknown terminal outcomes: a disappeared approval whose status lookup
 *    fails stays in outcome_unknown — never "executed".
 * 3. Workspace switches: another workspace's approvals never leak into the
 *    active surface during reconciliation.
 * 4. Reconnect: an authoritative listing that omits a resolved approval
 *    removes it while a listing that still includes it keeps it.
 *
 * Run: KONTROL_WORKSPACE_APP_HTML_PATH=... npx tsx src/ui/approval-hydrator-lifecycle.dom.test.ts
 */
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

const { setServerToolHost } = await import("./server-tool-call.js");
const { workSessionViews } = await import("./session-views.js");
const {
  mergeAuthoritativeApprovals,
  reconcileAuthoritativeApprovals,
  reconcileDisappearedApprovals,
} = await import("./data/approval-hydrator.js");
type PendingApprovalRecord = import("./session-view-types.js").PendingApprovalRecord;
type PolicyApprovalView = import("./session-view-types.js").PolicyApprovalView;

const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
let statusFailure = false;

const fakeApp = {
  async callServerTool(request: { name?: string; arguments?: Record<string, unknown> }) {
    const name = String(request.name ?? "");
    const args = (request.arguments ?? {}) as Record<string, unknown>;
    toolCalls.push({ name, args });
    if (name === "list_pending_approvals") return { isError: false, content: [], structuredContent: { approvals: [] } };
    if (name === "get_approval_status") {
      if (statusFailure) throw new Error("connection closed");
      return {
        isError: false,
        content: [],
        structuredContent: { approval: { approvalId: args.approvalId, found: true, status: "approved", consumed: false } },
      };
    }
    return { isError: false, content: [], structuredContent: {} };
  },
};
setServerToolHost({ getApp: () => fakeApp as never, reconnect: async () => undefined });
const feedbackHost = {
  hydrateWorkSessionSnapshot: async () => undefined,
  getApp: () => fakeApp,
  render: () => undefined,
  scheduleRender: () => undefined,
  uiMutationsAllowed: () => true,
  newClientMutationId: () => `mutation-${toolCalls.length}`,
  activateWorkspace: () => undefined,
  renderEmpty: () => undefined,
  workspaceApprovalConfirmations: new Set<string>(),
  getActiveWorkspaceId: () => "workspace-hyd",
  getSelectedWorkSessionId: () => null,
  setSelectedWorkSessionId: () => undefined,
  setLastToolCard: () => undefined,
  replaceSurfaceChildren: () => undefined,
  maybeAppendAgentBar: () => undefined,
  rehydrateWorkspaceApprovals: () => undefined,
};
const { setFeedbackHost } = await import("./review-feedback.js");
setFeedbackHost(feedbackHost as never);
const host = {
  hydrateWorkSessionSnapshot: async () => undefined,
  getApp: () => fakeApp,
  render: () => undefined,
  scheduleRender: () => undefined,
  uiMutationsAllowed: () => true,
  newClientMutationId: () => `mutation-${toolCalls.length}`,
  activateWorkspace: () => undefined,
  renderEmpty: () => undefined,
  workspaceApprovalConfirmations: new Set<string>(),
  getActiveWorkspaceId: () => "workspace-hyd",
  getSelectedWorkSessionId: () => null,
  setSelectedWorkSessionId: () => undefined,
  setLastToolCard: () => undefined,
  replaceSurfaceChildren: () => undefined,
  maybeAppendAgentBar: () => undefined,
  rehydrateWorkspaceApprovals: () => undefined,
  approvalAttentionDelivered: new Set<string>(),
  setApprovalRecoveryState: () => undefined,
  connected: () => true,
};
// The hydrator reads its host through the hydration-host module.
const { setHydrationHost } = await import("./data/hydration-host.js");
setHydrationHost(host as never);

const flush = () => new Promise((resolve) => setTimeout(resolve, 25));
const ensureCenter = (workspaceId = "workspace-hyd") => {
  let view = workSessionViews.get(`__approval_center__:${workspaceId}`);
  if (!view) {
    view = {
      workSessionId: `__approval_center__:${workspaceId}`, workspaceSessionId: workspaceId,
      policyApprovals: new Map(), pendingApprovalCount: 0,
    } as never;
    workSessionViews.set(`__approval_center__:${workspaceId}`, view);
  }
  return view as { policyApprovals: Map<string, PendingApprovalRecord & { tool: string }>; pendingApprovalCount: number; recentApprovalOutcomes?: Array<{ outcome: string; approvalId: string }> };
};
const center = () => ensureCenter() as {
  policyApprovals: Map<string, PolicyApprovalView>;
  pendingApprovalCount: number;
  recentApprovalOutcomes?: Array<{ outcome: string; approvalId: string }>;
};
const seedApproval = (approvalId: string, workspaceId = "workspace-hyd") => {
  const view = ensureCenter(workspaceId);
  view.policyApprovals.set(approvalId, {
    approvalId, workspaceId, workspaceSessionId: workspaceId, tool: "write",
  } as PolicyApprovalView);
  view.pendingApprovalCount = view.policyApprovals.size;
};

// ── 1. Out-of-order listing: allowDeletions=false keeps locally newer state ──
{
  const view = workSessionViews.get("__approval_center__:workspace-hyd");
  workSessionViews.set("ws-hyd-a", {
    workSessionId: "ws-hyd-a", workspaceSessionId: "workspace-hyd",
    policyApprovals: new Map(), pendingApprovalCount: 0,
  } as never);
  const wsA = workSessionViews.get("ws-hyd-a")!;
  wsA.policyApprovals.set("approval-local-new", {
    approvalId: "approval-local-new", workspaceId: "workspace-hyd", tool: "write",
  } as PolicyApprovalView);
  // allowDeletions=false: a stale in-flight listing may not erase it.
  reconcileAuthoritativeApprovals([], new Set(), "workspace-hyd", { allowDeletions: false });
  assert.equal(wsA.policyApprovals.has("approval-local-new"), true, "a stale listing cannot erase a newer local decision");
  // allowDeletions=true: the authoritative listing wins.
  reconcileAuthoritativeApprovals([], new Set(), "workspace-hyd", { allowDeletions: true });
  assert.equal(wsA.policyApprovals.has("approval-local-new"), false, "the authoritative listing removes resolved approvals");
}

// ── 2. Unknown terminal outcome on lookup failure: outcome_unknown ──
{
  seedApproval("approval-unknown-fate");
  statusFailure = true;
  await reconcileDisappearedApprovals("workspace-hyd", [center()!.policyApprovals.get("approval-unknown-fate") as PendingApprovalRecord]);
  await flush();
  statusFailure = false;
  const kept = center()!.policyApprovals.get("approval-unknown-fate");
  assert.ok(kept, "a lookup failure must not delete the record");
  assert.equal(kept?.uiState, "outcome_unknown", "the record stays in outcome_unknown");
  assert.match(String(kept?.error ?? ""), /unknown/i);
  assert.equal(
    [...(center()!.recentApprovalOutcomes ?? [])].some((o) => o.outcome === "executed"),
    false,
    "disappearance must never be recorded as executed",
  );
}

// ── 3. Workspace switch isolation ──
{
  // Approvals of another workspace must not be touched by this workspace's
  // reconciliation pass.
  workSessionViews.set("__approval_center__:workspace-other", {
    workSessionId: "__approval_center__:workspace-other", workspaceSessionId: "workspace-other",
    policyApprovals: new Map(), pendingApprovalCount: 0,
  } as never);
  seedApproval("approval-other-ws", "workspace-other");
  mergeAuthoritativeApprovals([], "workspace-hyd", { allowDeletions: true });
  assert.equal(
    workSessionViews.get("__approval_center__:workspace-other")!.policyApprovals.has("approval-other-ws"),
    true,
    "another workspace's approvals are untouched by this workspace's reconciliation",
  );
}

// ── 4. Reconnect: authoritative listing still listing keeps the card ──
{
  seedApproval("approval-still-pending");
  mergeAuthoritativeApprovals(
    [{ approvalId: "approval-still-pending", workspaceId: "workspace-hyd", workspaceSessionId: "workspace-hyd", tool: "write" } as PendingApprovalRecord],
    "workspace-hyd",
    { allowDeletions: true },
  );
  assert.equal(
    center()!.policyApprovals.has("approval-still-pending"),
    true,
    "an approval the server still lists survives reconciliation",
  );
}

document.body.replaceChildren();
console.log("approval-hydrator-lifecycle.dom.test.ts: all assertions passed");
