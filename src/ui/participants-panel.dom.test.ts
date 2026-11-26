/**
 * DOM acceptance test for the Workspace App Federated Participants panel (Section 14).
 */
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { renderParticipantsPanel } from "./features/participants/participants-panel.js";
import type { ParticipantRecord } from "../participants/types.js";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
Object.defineProperty(globalThis, "window", { configurable: true, value: dom.window });
Object.defineProperty(globalThis, "document", { configurable: true, value: dom.window.document });
Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: dom.window.HTMLElement });

const now = new Date().toISOString();
const pendingParticipant: ParticipantRecord = {
  participantId: "part_pending_01",
  displayName: "External Worker A",
  principalId: "peer:worker-a",
  transportType: "remote_peer",
  peerId: "worker-a",
  enrollmentStatus: "pending",
  advertisedCapabilities: ["task:execute", "workspace:inspect"],
  verifiedCapabilities: [],
  grantedCapabilities: [],
  effectiveCapabilities: [],
  workspaceScope: { kind: "none" },
  allowedWorkspaceIds: [],
  credentialGeneration: 1,
  alive: false,
  dispatchable: false,
  createdAt: now,
  updatedAt: now,
};

const approvedParticipant: ParticipantRecord = {
  participantId: "part_approved_02",
  displayName: "Hermes Local ACP",
  principalId: "oauth-client:hermes",
  transportType: "local_acp",
  acpAgentId: "agent-hermes-1",
  enrollmentStatus: "approved",
  advertisedCapabilities: ["task:execute", "task:delegate", "session:resume"],
  verifiedCapabilities: ["task:execute", "session:resume"],
  grantedCapabilities: ["task:execute", "task:delegate", "session:resume"],
  effectiveCapabilities: ["task:execute", "task:delegate", "session:resume"],
  workspaceScope: { kind: "selected", workspaceIds: ["ws-1"] },
  allowedWorkspaceIds: ["ws-1"],
  acpVerifiedAt: now,
  credentialGeneration: 1,
  lastHeartbeatAt: now,
  leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  alive: true,
  dispatchable: true,
  createdAt: now,
  updatedAt: now,
};

let refreshed = 0;
const approvedIds: string[] = [];
const revokedIds: string[] = [];

const root = renderParticipantsPanel(
  {
    participants: [pendingParticipant, approvedParticipant],
    localAcpAgents: [
      { agentId: "agent-hermes-1", name: "hermes-agent", role: "agent", alive: true, enrolledParticipantId: "part_approved_02" },
    ],
  },
  {
    canAdminister: true,
    onRefresh: () => { refreshed += 1; },
    onApprove: (p) => approvedIds.push(p.participantId),
    onRevoke: (p) => revokedIds.push(p.participantId),
  },
);
document.body.replaceChildren(root);

const panel = document.querySelector('[data-testid="participants-panel"]');
assert.ok(panel, "participants-panel renders");
assert.equal(document.querySelectorAll(".participant-card").length, 2, "renders both participants");

const pendingCard = document.querySelector('[data-participant-id="part_pending_01"]')!;
assert.ok(pendingCard.textContent?.includes("External Worker A"));
assert.ok(pendingCard.textContent?.includes("pending"));
const approveBtn = pendingCard.querySelector<HTMLButtonElement>(".participant-approve-button");
assert.ok(approveBtn, "pending participant displays Approve Enrollment button for reviewer");
approveBtn.click();
assert.deepEqual(approvedIds, ["part_pending_01"]);

const approvedCard = document.querySelector('[data-participant-id="part_approved_02"]')!;
assert.equal(approvedCard.querySelector(".participant-approve-button"), null, "approved participant has no Approve button");
const revokeBtn = approvedCard.querySelector<HTMLButtonElement>(".participant-revoke-button");
assert.ok(revokeBtn, "approved participant displays Revoke button");
revokeBtn.click();
assert.deepEqual(revokedIds, ["part_approved_02"]);
assert.ok(approvedCard.textContent?.includes("session:resume"), "shows verified/effective session:resume capability");
assert.ok(panel.textContent?.includes("hermes-agent"), "shows projected local ACP agents");

document.querySelector<HTMLButtonElement>(".participants-refresh-button")!.click();
assert.equal(refreshed, 1);

// Non-reviewer cannot see admin controls
const readOnlyRoot = renderParticipantsPanel(
  { participants: [pendingParticipant] },
  { canAdminister: false, onRefresh: () => {} },
);
document.body.replaceChildren(readOnlyRoot);
assert.equal(document.querySelector(".participant-approve-button"), null, "non-reviewer never sees Approve button");
assert.equal(document.querySelector(".participant-revoke-button"), null, "non-reviewer never sees Revoke button");

console.log("participants-panel.dom.test.ts: all assertions passed");
