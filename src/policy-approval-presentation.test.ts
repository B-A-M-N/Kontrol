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

const OWNER = "v2:principal:reviewer-a|ctx:presentation-a";
const OTHER_OWNER = "v2:principal:reviewer-b|ctx:presentation-b";

function reviewerServer(ownerContextId: string, mcpSessionId: string) {
  const server = fakeServer();
  registerPolicyTools(server as any, {
    eventStore,
    policyEngine,
    approvalRequests,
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

const decided = await server.handlers.get("provide_policy_approval")!({
  approvalId,
  decision: "approve",
});
assert.notEqual(decided.isError, true, JSON.stringify(decided));
assert.equal(approvalRequests.getPresentation(approvalId)?.state, "decision_committed");

console.log("policy-approval-presentation.test.ts: all assertions passed");
