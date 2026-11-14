// P1 regression: the shared pending-approval notice is scoped to the canonical
// approval-center identity.
//
// Two workspaces can report the SAME pending count and the SAME operation
// names. A notice reused across that boundary keeps the previous workspace's
// onOpen selection and focus key, so clicking it opens (or fails to open) the
// wrong workspace's approval center. The reuse check must therefore include
// the approval-center identity, and an unchanged identity must still reuse the
// node so a rebuild never steals keyboard focus mid-interaction.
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

const { approvalCenterId } = await import("./approval-center.js");
const { ensureWorkSessionView } = await import("./session-views.js");
const { renderApprovalNotificationInto } = await import("./approval-notification.js");

/** Seed one workspace's approval center with a single pending approval. */
function seedCenter(workspaceId: string, approvalId: string) {
  const center = ensureWorkSessionView(approvalCenterId(workspaceId), workspaceId, "");
  center.policyApprovals.set(approvalId, {
    approvalId,
    workspaceId,
    kind: "tool",
    tool: "bash",
    title: "bash: restart the service",
    description: "identical operation in both workspaces",
    origin: "direct_mcp",
    requestedAt: new Date().toISOString(),
    options: [
      { id: "approve", label: "Approve", effect: "approve", scope: "once" },
      { id: "deny", label: "Deny", effect: "deny" },
    ],
  });
  center.pendingApprovalCount = 1;
  return center;
}

const container = document.createElement("div");
document.body.append(container);
const opened: string[] = [];
const onOpen = (centerWorkSessionId: string) => opened.push(centerWorkSessionId);
const input = (workspaceId: string) => ({ activeWorkspaceId: workspaceId, visibleApprovalCount: 0, onOpen });

// Two workspaces with IDENTICAL counts and operation names: the only difference
// is the approval-center identity.
seedCenter("wsA", "approval-wsA");
seedCenter("wsB", "approval-wsB");

// ── Workspace A renders its own notice, and its click opens A's center ──
assert.equal(renderApprovalNotificationInto(container, input("wsA")), true);
const first = container.querySelector<HTMLElement>(".approval-gate");
assert.ok(first, "the notice renders for workspace A");
assert.equal(first.dataset.approvalCenterId, approvalCenterId("wsA"),
  "the notice records the canonical approval-center identity");
first.querySelector<HTMLButtonElement>(".approval-gate-action")!.click();
assert.deepEqual(opened, [approvalCenterId("wsA")], "the click opens workspace A's approval center");

// ── An unchanged identity and message reuse the node (focus survives) ──
assert.equal(renderApprovalNotificationInto(container, input("wsA")), true);
assert.equal(container.querySelector<HTMLElement>(".approval-gate"), first,
  "an unchanged identity and message reuse the node instead of stealing focus");

// ── Workspace B has the same count and names but a different center: rebuild ──
assert.equal(renderApprovalNotificationInto(container, input("wsB")), true);
const second = container.querySelector<HTMLElement>(".approval-gate");
assert.ok(second, "the notice still renders for workspace B");
assert.notEqual(second, first,
  "a different approval-center identity rebuilds the notice rather than reusing the stale node");
assert.equal(second.dataset.approvalCenterId, approvalCenterId("wsB"),
  "the rebuilt notice carries workspace B's identity");
assert.equal(second.querySelector<HTMLElement>(".approval-gate-action")?.dataset.focusKey,
  `approval-gate:${approvalCenterId("wsB")}`,
  "the rebuilt action targets workspace B's center");
second.querySelector<HTMLButtonElement>(".approval-gate-action")!.click();
assert.deepEqual(opened, [approvalCenterId("wsA"), approvalCenterId("wsB")],
  "after the switch the click opens workspace B's approval center, not the stale workspace A");

console.log("approval-notification.dom.test.ts: all assertions passed");
