import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db/client.js";
import { createEventStore } from "./event-log.js";
import { createApprovalRequestManager } from "./approval-requests.js";
import { createPolicyEngine, type ToolApprovalRequest } from "./policy.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { registerPolicyTools } from "./policy-tools.js";
import { brandWorkspaceId } from "./branded.js";
import { createMutationReceiptStore } from "./mutation-receipts.js";

function fakeServer(): {
  registerTool: (name: string, config: unknown, handler: (input: any) => any) => undefined;
  handlers: Map<string, (input: any) => any>;
} {
  const handlers = new Map<string, (input: any) => any>();
  return {
    registerTool: (name, _config, handler) => {
      handlers.set(name, handler);
      return undefined;
    },
    handlers,
  };
}

const root = mkdtempSync(join(tmpdir(), "kontrol-approval-presentation-"));
const database = openDatabase(root);
const workspaceStore = new SqliteWorkspaceStore(database);
const workspace = workspaceStore.createSession({ id: "ws-presentation", root: "/tmp/approval-presentation" });
const eventStore = createEventStore(database);
const approvalRequests = createApprovalRequestManager(database);
const policyEngine = createPolicyEngine(
  { defaultMode: "ask", toolRules: { bash: "ask" }, pathRules: [] },
  undefined,
  approvalRequests,
);

const mutationReceipts = createMutationReceiptStore(database);
const OWNER = "v2:principal:reviewer-a|ctx:presentation-a";
const OTHER_OWNER = "v2:principal:reviewer-b|ctx:presentation-b";

function reviewerServer(ownerContextId: string, mcpSessionId: string) {
  const server = fakeServer();
  registerPolicyTools(server as any, {
    eventStore,
    policyEngine,
    approvalRequests,
    mutationReceipts,
    principalRole: "reviewer",
    principalId: ownerContextId.includes("reviewer-a") ? "reviewer-a" : "reviewer-b",
    connectionContext: {
      authenticatedPrincipalId: ownerContextId.includes("reviewer-a") ? "reviewer-a" : "reviewer-b",
      trustedOwnerContextId: ownerContextId,
      mcpSessionId,
    } as any,
  });
  return server;
}

function addApproval(id: string): ToolApprovalRequest {
  const request: ToolApprovalRequest = {
    id,
    principalId: "principal-a",
    workspaceId: brandWorkspaceId(workspace.id),
    approvalKey: "bash",
    waiterKey: `operation:${id}`,
    origin: "direct_mcp",
    tool: "bash",
    ownerContextId: OWNER,
    requestedAt: new Date().toISOString(),
    options: [
      { id: "approve", label: "Approve Once", effect: "approve", scope: "once" },
      { id: "deny", label: "Deny", effect: "deny" },
    ],
  };
  policyEngine.addPending(request);
  return request;
}

const server = reviewerServer(OWNER, "sess-presentation-a");
const otherServer = reviewerServer(OTHER_OWNER, "sess-presentation-b");
const workerServer = fakeServer();
registerPolicyTools(workerServer as any, {
  eventStore,
  policyEngine,
  approvalRequests,
  principalRole: "worker",
  principalId: "worker-a",
  connectionContext: { authenticatedPrincipalId: "worker-a", mcpSessionId: "sess-worker" } as any,
});

const list = async (target = server) => {
  const result = await target.handlers.get("open_approval_center")!({ workspaceId: workspace.id }) as any;
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent.approvals as any[];
};
const report = async (target: any, input: Record<string, unknown>) => target.handlers.get("report_approval_presentation")!(input) as Promise<any>;
const acknowledge = async (target: any, input: Record<string, unknown>) => target.handlers.get("acknowledge_approval_presentation")!(input) as Promise<any>;

const approvalId = "approval-presentation-main";
addApproval(approvalId);
const card = (await list()).find((candidate) => candidate.approvalId === approvalId);
assert.ok(card, "the pending approval is listed");
assert.equal(card.presentation.state, "delivery_pending");
assert.equal(card.presentation.reviewerContextId, OWNER);
assert.ok(card.presentation.deliveryCorrelationId, "the card carries a durable delivery correlation");

const base = {
  approvalId,
  workspaceId: workspace.id,
  reviewerContextId: card.presentation.reviewerContextId,
  uiGeneration: "ui-generation-1",
  deliveryCorrelationId: card.presentation.deliveryCorrelationId,
};

const beforePresentation = await acknowledge(server, {
  ...base,
  presentationCorrelationId: "not-presented",
});
assert.equal(beforePresentation.isError, true);
assert.equal(beforePresentation.structuredContent.reason, "unpresented");

const presented = await report(server, base);
assert.notEqual(presented.isError, true, JSON.stringify(presented));
assert.equal(presented.structuredContent.status, "presented");
assert.equal(presented.structuredContent.presentation.state, "presented");
const presentationCorrelationId = presented.structuredContent.presentation.presentationCorrelationId;
assert.ok(presentationCorrelationId, "presentation returns its durable correlation");

const stale = await acknowledge(server, {
  ...base,
  uiGeneration: "ui-generation-stale",
  presentationCorrelationId,
});
assert.equal(stale.isError, true);
assert.equal(stale.structuredContent.reason, "stale");

const acknowledged = await acknowledge(server, {
  ...base,
  presentationCorrelationId,
});
assert.notEqual(acknowledged.isError, true, JSON.stringify(acknowledged));
assert.equal(acknowledged.structuredContent.presentation.state, "acknowledged");

const foreign = await acknowledge(otherServer, {
  ...base,
  presentationCorrelationId,
});
assert.equal(foreign.isError, true);
assert.equal(foreign.structuredContent.reason, "unauthorized");

const worker = await acknowledge(workerServer, {
  ...base,
  presentationCorrelationId,
});
assert.equal(worker.isError, true);
assert.match(JSON.stringify(worker.content ?? ""), /reviewer authority/);

const missing = await acknowledge(server, {
  ...base,
  approvalId: "approval-presentation-missing",
  presentationCorrelationId,
});
assert.equal(missing.isError, true);
assert.equal(missing.structuredContent.reason, "missing");

const diagnostics = approvalRequests.presentationDiagnostics();
assert.equal(diagnostics.acknowledgementAttempts.missing, 1);
assert.equal(diagnostics.acknowledgementAttempts.stale, 1);
assert.equal(diagnostics.acknowledgementAttempts.unauthorized, 1);
assert.equal(diagnostics.acknowledgementAttempts.unpresented, 1);

// ── Server-side presentation gate: the decision is authorized only for the exact
// acknowledged card; no UI affordance is part of the authorization boundary. ──
const decide = (target: any, input: Record<string, unknown>) => target.handlers.get("provide_policy_approval")!(input) as Promise<any>;
const exact = {
  workspaceId: workspace.id,
  uiGeneration: "ui-generation-1",
  deliveryCorrelationId: card.presentation.deliveryCorrelationId,
  presentationCorrelationId,
};
const rejected = (result: any, pattern: RegExp, label: string) => {
  assert.equal(result.isError, true, `${label}: must be rejected (${JSON.stringify(result)})`);
  assert.match(JSON.stringify(result.content ?? ""), pattern, label);
};

// Unpresented: listed (delivery_pending) but never reported by a UI.
const unpresentedId = "approval-presentation-unpresented";
addApproval(unpresentedId);
const unpresentedCard = (await list()).find((candidate) => candidate.approvalId === unpresentedId)!;
rejected(await decide(server, { approvalId: unpresentedId, decision: "approve" }), /not been presented and acknowledged/, "unpresented decision");
rejected(await decide(server, { approvalId: unpresentedId, decision: "approve", ...exact, deliveryCorrelationId: unpresentedCard.presentation.deliveryCorrelationId }), /not been presented and acknowledged/, "unpresented decision with borrowed identities");
assert.equal(approvalRequests.getPresentation(unpresentedId)?.state, "delivery_pending", "a rejected decision never advances presentation state");
assert.ok(policyEngine.getPendingApprovals().some((a) => a.id === unpresentedId), "the rejected decision left the approval pending");

// Presented but unacknowledged.
const presentedOnlyId = "approval-presentation-presented-only";
addApproval(presentedOnlyId);
const presentedOnlyCard = (await list()).find((candidate) => candidate.approvalId === presentedOnlyId)!;
const presentedOnly = await report(server, { ...base, approvalId: presentedOnlyId, deliveryCorrelationId: presentedOnlyCard.presentation.deliveryCorrelationId });
rejected(await decide(server, {
  approvalId: presentedOnlyId, decision: "approve", workspaceId: workspace.id, uiGeneration: "ui-generation-1",
  deliveryCorrelationId: presentedOnlyCard.presentation.deliveryCorrelationId,
  presentationCorrelationId: presentedOnly.structuredContent.presentation.presentationCorrelationId,
}), /not been presented and acknowledged \(state presented\)/, "presented but unacknowledged decision");

// The exact acknowledged card, with each bound identity wrong in turn.
rejected(await decide(server, { approvalId, decision: "approve" }), /does not bind the approval's workspace/, "decision with no presentation identities");
rejected(await decide(server, { approvalId, decision: "approve", ...exact, uiGeneration: "ui-generation-stale" }), /UI generation/, "stale UI generation");
rejected(await decide(server, { approvalId, decision: "approve", ...exact, workspaceId: "ws-other" }), /workspace/, "wrong workspace");
rejected(await decide(server, { approvalId, decision: "approve", ...exact, presentationCorrelationId: "apr_forged" }), /presentation correlation/, "wrong presentation correlation");
rejected(await decide(server, { approvalId, decision: "approve", ...exact, deliveryCorrelationId: "apd_forged" }), /delivery correlation/, "wrong delivery correlation");
rejected(await decide(otherServer, { approvalId, decision: "approve", ...exact }), /./, "wrong reviewer context");
assert.ok(policyEngine.getPendingApprovals().some((a) => a.id === approvalId), "every rejected decision left the approval pending");
assert.equal(approvalRequests.getPresentation(approvalId)?.state, "acknowledged", "rejected decisions never change presentation state");

// Expired presentation: an acknowledged card whose approval then expired.
const expiredId = "approval-presentation-expired";
addApproval(expiredId);
const expiredCard = (await list()).find((candidate) => candidate.approvalId === expiredId)!;
const expiredPresented = await report(server, { ...base, approvalId: expiredId, deliveryCorrelationId: expiredCard.presentation.deliveryCorrelationId });
const expiredCorrelation = expiredPresented.structuredContent.presentation.presentationCorrelationId;
await acknowledge(server, { ...base, approvalId: expiredId, deliveryCorrelationId: expiredCard.presentation.deliveryCorrelationId, presentationCorrelationId: expiredCorrelation });
approvalRequests.resolve(expiredId, { status: "expired", reason: "approval timed out" });
assert.equal(approvalRequests.getPresentation(expiredId)?.state, "expired");
rejected(await decide(server, {
  approvalId: expiredId, decision: "approve", workspaceId: workspace.id, uiGeneration: "ui-generation-1",
  deliveryCorrelationId: expiredCard.presentation.deliveryCorrelationId, presentationCorrelationId: expiredCorrelation,
}), /expired/, "expired presentation");

// The acknowledged exact card is accepted, and its retry is idempotent.
const decided = await decide(server, { approvalId, decision: "approve", ...exact, clientMutationId: "decision-1" });
assert.notEqual(decided.isError, true, JSON.stringify(decided));
assert.equal(approvalRequests.getPresentation(approvalId)?.state, "decision_committed");
const retried = await decide(server, { approvalId, decision: "approve", ...exact, clientMutationId: "decision-1" });
assert.notEqual(retried.isError, true, "a duplicate decision with the same mutation ID replays the committed result");
assert.deepEqual(retried.structuredContent, decided.structuredContent);

console.log("policy-approval-presentation.test.ts: all assertions passed");
