// K-006 — approval presentation reporting requires a CONNECTED card. A card
// that was constructed but never appended to the active document must NOT
// report its presentation; DOM visibility is the supporting evidence level
// between "app connected" and "human acknowledgement".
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
Object.defineProperty(globalThis, "window", { configurable: true, value: dom.window });
for (const [name, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, name, { configurable: true, value });
}

(globalThis as { __KONTROL_UI_TEST_MODE__?: boolean }).__KONTROL_UI_TEST_MODE__ = true;

const { setServerToolHost } = await import("./server-tool-call.js");
const { workSessionViews } = await import("./session-views.js");
const { setFeedbackHost, renderPolicyApproval } = await import("./review-feedback.js");
type WorkSessionViewState = import("./session-view-types.js").WorkSessionViewState;
type PolicyApprovalView = import("./session-view-types.js").PolicyApprovalView;

const reportCalls: Array<Record<string, unknown>> = [];

const fakeApp = {
  async callServerTool(request: { name?: string; arguments?: Record<string, unknown> }) {
    const name = String(request.name ?? "");
    if (name === "report_approval_presentation") {
      reportCalls.push((request.arguments ?? {}) as Record<string, unknown>);
    }
    return {
      isError: false,
      content: [],
      structuredContent: {
        status: "presented",
        approvalId: String((request.arguments as Record<string, unknown> | undefined)?.approvalId ?? ""),
        presentation: {
          state: "presented",
          deliveryCorrelationId: "apd-test",
          presentationCorrelationId: "apr-test",
          uiGeneration: "gen-1",
        },
      },
    };
  },
};

setServerToolHost({ getApp: () => fakeApp as never, reconnect: async () => undefined });
setFeedbackHost({
  hydrateWorkSessionSnapshot: async () => undefined,
  getApp: () => fakeApp as never,
  render: () => undefined,
  scheduleRender: () => undefined,
  uiMutationsAllowed: () => true,
  newClientMutationId: () => `mutation-${reportCalls.length}`,
  activateWorkspace: () => undefined,
  renderEmpty: () => undefined,
  workspaceApprovalConfirmations: new Set<string>(),
  getActiveWorkspaceId: () => "workspace-dom",
  getSelectedWorkSessionId: () => null,
  setSelectedWorkSessionId: () => undefined,
  setLastToolCard: () => undefined,
  replaceSurfaceChildren: () => undefined,
  maybeAppendAgentBar: () => undefined,
  rehydrateWorkspaceApprovals: () => undefined,
});

function viewWith(approval: PolicyApprovalView): WorkSessionViewState {
  const view = {
    workSessionId: "session-k006",
    workspaceSessionId: "workspace-dom",
    policyApprovals: new Map([[approval.approvalId, approval]]),
    pendingApprovalCount: 1,
    recentApprovalOutcomes: [],
  } as unknown as WorkSessionViewState;
  // The card re-reads its approval from the module-level view registry.
  workSessionViews.set("session-k006", view);
  return view;
}

function approvalWith(presentationState: string): PolicyApprovalView {
  return {
    approvalId: "approval-k006",
    workspaceId: "workspace-dom",
    kind: "tool",
    tool: "write",
    title: "k-006 visibility gate",
    origin: "direct_mcp",
    requestedAt: new Date().toISOString(),
    options: [
      { id: "approve", label: "Approve", effect: "approve", scope: "once" },
      { id: "deny", label: "Deny", effect: "deny" },
    ],
    presentation: {
      state: presentationState,
      deliveryCorrelationId: "apd-test",
      reviewerContextId: "ctx-k006",
    } as PolicyApprovalView["presentation"],
    presentationUiGeneration: "gen-1",
  } as unknown as PolicyApprovalView;
}

// queueMicrotask deferral in the card needs one macrotask boundary; jsdom has
// no exposed scheduler to fake here.
const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

// ── A card rendered but NOT appended reports nothing ──
{
  const view = viewWith(approvalWith("delivery_pending"));
  renderPolicyApproval(view, view.policyApprovals.get("approval-k006")!);
  // Deliberately NOT appended to document.body.
  await flush();
  assert.equal(reportCalls.length, 0, "a disconnected card must not report presentation");
}

// ── The same card, CONNECTED, reports exactly once ──
{
  const view = viewWith(approvalWith("delivery_pending"));
  document.body.append(renderPolicyApproval(view, view.policyApprovals.get("approval-k006")!));
  await flush();
  assert.equal(reportCalls.length, 1, "a connected card reports its presentation");
  assert.equal(reportCalls[0]!.approvalId, "approval-k006");
  assert.equal(reportCalls[0]!.deliveryCorrelationId, "apd-test");
  assert.equal(reportCalls[0]!.uiGeneration, "gen-1");
}

document.body.replaceChildren();
console.log("approval-card-visibility.dom.test.ts: all assertions passed");
