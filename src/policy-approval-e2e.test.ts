// Phase F — real reviewer-authorized approval interaction evidence.
//
// Boots a REAL Kontrol MCP server (isolated temp state, not the production
// service) and drives the complete approval flow over Streamable HTTP MCP:
//   1. an authenticated reviewer connection (the production Workspace App
//      shape: the reviewer session both triggers and resolves) opens a
//      workspace and calls a policy-gated tool, receiving a durable
//      approval_required result that names the open_approval_center action;
//   2. a FOREIGN conversation cannot see or decide the approval (isolation);
//   3. the reviewer discovers the pending approval through
//      open_approval_center with explicit workspace context and
//      server-authorized options;
//   4. an unauthorized decision is rejected and leaves the approval pending;
//   5. exactly one server-authorized decision (Approve Workspace) is
//      submitted through provide_policy_approval;
//   6. the original operation retries with approvalResumeId and executes;
//   7. the durable workspace grant is listed and exactly-one revocation is
//      verified.
// No production service, deployment, or migration is touched.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./server.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { ReviewerContextStore } from "./mcp/context-authority.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-approval-e2e-root-"));
const stateDir = mkdtempSync(join(tmpdir(), "kontrol-approval-e2e-state-"));
const worktreeRoot = mkdtempSync(join(tmpdir(), "kontrol-approval-e2e-worktrees-"));
const configDir = mkdtempSync(join(tmpdir(), "kontrol-approval-e2e-config-"));
writeFileSync(join(root, "marker.txt"), "approval-e2e-marker\n");

const reviewerToken = "approval-e2e-reviewer-token-that-is-long-enough";
const config = loadConfig({
  KONTROL_APPROVAL_PRESENTATION_ENFORCEMENT: "off", // gate covered by policy-approval-presentation.test.ts
  KONTROL_CONFIG_DIR: configDir,
  KONTROL_ALLOWED_ROOTS: root,
  KONTROL_STATE_DIR: stateDir,
  KONTROL_WORKTREE_ROOT: worktreeRoot,
  KONTROL_AUTH_MODE: "tunnel",
  KONTROL_ACP_ENABLED: "false",
  KONTROL_POLICY_MODE: "ask",
  KONTROL_LOG_LEVEL: "error",
  KONTROL_LOG_REQUESTS: "0",
  KONTROL_WIDGETS: "changes",
  KONTROL_OAUTH_OWNER_TOKEN: reviewerToken,
  KONTROL_ACP_REVIEWER_SECRET: reviewerToken,
  KONTROL_DIAGNOSTICS_SECRET: "approval-e2e-test-secret",
});

const running = createServer(config);
const httpServer = running.app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => httpServer.once("listening", resolve));
const address = httpServer.address();
assert.ok(address && typeof address === "object");
const url = `http://127.0.0.1:${address.port}/mcp`;

const testDb = openDatabase(stateDir);
const ctxStore = new ReviewerContextStore(testDb);
const reviewerContexts = new Map<string, string>([
  ["approval-e2e-main", ctxStore.issueContext({ principalId: "reviewer-token", scopeKind: "scoped" }).token],
  ["approval-e2e-foreign", ctxStore.issueContext({ principalId: "reviewer-token", scopeKind: "scoped" }).token],
]);

let nextId = 0;
function parseRpc(text: string): any {
  const data = text.split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("\n");
  return JSON.parse(data || text);
}

async function rpc(
  method: string,
  params: Record<string, unknown>,
  opts: { sessionId?: string; reviewer?: boolean; conversation: string },
): Promise<{ response: Response; payload?: any; sessionId?: string }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(opts.sessionId ? { "mcp-session-id": opts.sessionId } : {}),
    "x-kontrol-conversation-id": opts.conversation,
    ...(opts.reviewer ? { "x-kontrol-reviewer-token": reviewerToken } : {}),
    ...(opts.reviewer && reviewerContexts.get(opts.conversation)
      ? { "x-kontrol-reviewer-context": reviewerContexts.get(opts.conversation)! }
      : {}),
  };
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
  });
  const text = await response.text();
  return {
    response,
    payload: text.trim() ? parseRpc(text) : undefined,
    sessionId: response.headers.get("mcp-session-id") ?? opts.sessionId,
  };
}

async function openSession(reviewer: boolean, conversation: string): Promise<string> {
  const initialized = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: reviewer ? "approval-e2e-reviewer" : "approval-e2e-client", version: "1.0.0" },
  }, { reviewer, conversation });
  assert.equal(initialized.response.status, 200, JSON.stringify(initialized.payload));
  assert.ok(initialized.sessionId, "initialize did not return mcp-session-id");
  await rpc("notifications/initialized", {}, { sessionId: initialized.sessionId, reviewer, conversation });
  return initialized.sessionId!;
}

async function callTool(
  sessionId: string,
  reviewer: boolean,
  conversation: string,
  name: string,
  args: Record<string, unknown>,
): Promise<any> {
  const result = await rpc("tools/call", { name, arguments: args }, { sessionId, reviewer, conversation });
  assert.equal(result.response.status, 200, JSON.stringify(result.payload));
  return result.payload?.result;
}

const evidence: Record<string, unknown> = {};
try {
  // ── 1. the reviewer session creates a real pending approval ──
  const reviewerSession = await openSession(true, "approval-e2e-main");
  const opened = await callTool(reviewerSession, true, "approval-e2e-main", "open_workspace", { path: root, mode: "checkout" });
  const workspaceId = opened?.structuredContent?.workspaceId ?? opened?.workspaceId;
  assert.equal(typeof workspaceId, "string", `open_workspace returned a workspace id: ${JSON.stringify(opened)}`);
  evidence.workspaceId = workspaceId;

  const blocked = await callTool(reviewerSession, true, "approval-e2e-main", "bash", { workspaceId, command: "printf approval-e2e-ran" });
  assert.equal(blocked?.structuredContent?.status, "approval_required", JSON.stringify(blocked));
  const approvalId = blocked?.structuredContent?.approvalId;
  assert.equal(typeof approvalId, "string", `the durable approval id is returned: ${JSON.stringify(blocked)}`);
  evidence.approvalId = approvalId;

  // Phase E: the approval_required card names the renderer action so a host
  // that does not mount the widget still has a discoverable path.
  const card = blocked?._meta?.card;
  assert.equal(card?.rendererAction, "open_approval_center",
    `the approval_required card explains the open_approval_center renderer action: ${JSON.stringify(card)}`);
  assert.match(blocked?.content?.[0]?.text ?? "", /open_approval_center/,
    "the model-facing text names the renderer entry point");
  evidence.rendererAction = card?.rendererAction;

  // ── 2. a foreign conversation cannot see or decide the approval ──
  const foreignSession = await openSession(true, "approval-e2e-foreign");
  const foreignCenter = await callTool(foreignSession, true, "approval-e2e-foreign", "open_approval_center", {});
  assert.equal(foreignCenter?.structuredContent?.count, 0,
    `a foreign conversation's center is isolated: ${JSON.stringify(foreignCenter?.structuredContent)}`);
  const foreignDecision = await callTool(foreignSession, true, "approval-e2e-foreign", "provide_policy_approval", {
    approvalId, decision: "approve",
  });
  assert.equal(foreignDecision?.isError, true, "a foreign conversation cannot decide the approval");
  evidence.foreignIsolation = { centerCount: foreignCenter?.structuredContent?.count, decisionError: String(foreignDecision?.content?.[0]?.text ?? "") };

  // ── 3. the reviewer discovers it with explicit workspace context ──
  const center = await callTool(reviewerSession, true, "approval-e2e-main", "open_approval_center", {});
  const centerApprovals = center?.structuredContent?.approvals ?? [];
  assert.equal(center?.structuredContent?.count, 1, `the center lists the pending approval: ${JSON.stringify(center?.structuredContent?.count)}`);
  const listed = centerApprovals.find((entry: any) => entry.approvalId === approvalId);
  assert.ok(listed, `the exact approval is discoverable: ${JSON.stringify(centerApprovals)}`);
  assert.equal(center?.structuredContent?.workspaceId, workspaceId,
    "open_approval_center returns explicit workspace context");
  assert.deepEqual(center?.structuredContent?.workspaces, [{ workspaceId, count: 1 }],
    "the chooser set matches the single populated workspace");
  evidence.center = {
    count: center?.structuredContent?.count,
    workspaceId: center?.structuredContent?.workspaceId,
    workspaces: center?.structuredContent?.workspaces,
    options: listed.options,
    state: listed.state,
    origin: listed.origin,
    tool: listed.tool,
  };

  // Only server-authorized options exist.
  const authorized = (listed.options ?? []).map((option: any) => option.id);
  assert.ok(authorized.includes("approve_workspace"), `Approve Workspace is server-authorized: ${JSON.stringify(listed.options)}`);
  assert.ok(authorized.includes("deny"), "Deny is server-authorized");
  assert.ok(!authorized.includes("approve_session"), "Approve Session is not fabricated for a direct MCP approval");

  // ── 4. an unauthorized decision is rejected and leaves it pending ──
  const rejected = await callTool(reviewerSession, true, "approval-e2e-main", "provide_policy_approval", {
    approvalId, decision: "approve_session",
  });
  assert.equal(rejected?.isError, true, "an unauthorized session decision is rejected");
  const stillPending = await callTool(reviewerSession, true, "approval-e2e-main", "open_approval_center", {});
  assert.equal(stillPending?.structuredContent?.count, 1, "the rejected decision leaves the approval pending");
  evidence.rejectedUnauthorizedDecision = String(rejected?.content?.[0]?.text ?? "");

  // ── 5. exactly one server-authorized workspace-wide decision ──
  const decided = await callTool(reviewerSession, true, "approval-e2e-main", "provide_policy_approval", {
    approvalId, decision: "approve_workspace", clientMutationId: "approval-e2e-decision-1",
  });
  assert.notEqual(decided?.isError, true, JSON.stringify(decided));
  const status = await callTool(reviewerSession, true, "approval-e2e-main", "get_approval_status", { approvalId });
  assert.equal(status?.structuredContent?.approval?.status, "approved", JSON.stringify(status));
  assert.equal(status?.structuredContent?.approval?.scope, "workspace", JSON.stringify(status));
  evidence.decision = {
    status: status?.structuredContent?.approval?.status,
    scope: status?.structuredContent?.approval?.scope,
    reviewerId: status?.structuredContent?.approval?.reviewerId,
    optionId: status?.structuredContent?.approval?.optionId,
  };

  // ── 6. the original operation retries and executes ──
  const retried = await callTool(reviewerSession, true, "approval-e2e-main", "bash", {
    workspaceId, command: "printf approval-e2e-ran", approvalResumeId: approvalId,
  });
  assert.notEqual(retried?.isError, true, `the retry executes: ${JSON.stringify(retried)}`);
  const retriedText = JSON.stringify(retried);
  assert.match(retriedText, /approval-e2e-ran/, `the operation actually ran: ${retriedText}`);
  evidence.retriedExecution = retriedText.slice(0, 400);

  // ── 6b. K18-026: the DIRECT-OPERATION chain for a policy-gated edit —
  //      approval_required → human decision → exact resume → the edit
  //      executes once → authoritative outcome. This is the practical
  //      surface the visibility defect originally broke.
  writeFileSync(join(root, "k18-resume-target.txt"), "before\n");
  const editArgs = {
    workspaceId,
    path: "k18-resume-target.txt",
    edits: [{ oldText: "before", newText: "after-approved-edit" }],
  };
  const editBlocked = await callTool(reviewerSession, true, "approval-e2e-main", "edit", editArgs);
  const editCard = (editBlocked?.structuredContent ?? {}) as Record<string, unknown>;
  const editApprovalId = typeof editCard.approvalId === "string" ? editCard.approvalId : "";
  assert.equal(editBlocked?.structuredContent?.status, "approval_required",
    `a policy-gated edit returns approval_required: ${JSON.stringify(editCard)}`);
  assert.ok(editApprovalId, "the edit approval carries a durable ID");
  evidence.editApproval = { approvalId: editApprovalId, rendererAction: editCard.rendererAction };

  const editCenter = await callTool(reviewerSession, true, "approval-e2e-main", "open_approval_center", { workspaceId });
  const editListed = (editCenter?.structuredContent?.approvals ?? []).find((entry: unknown) =>
    typeof entry === "object" && entry !== null && (entry as Record<string, unknown>).approvalId === editApprovalId,
  );
  assert.ok(editListed, `the edit approval is discoverable: ${JSON.stringify(editCenter?.structuredContent)}`);
  const editOptions = ((editListed as Record<string, unknown> | undefined)?.options ?? []) as Array<Record<string, unknown>>;
  const editOptionId = editOptions.find((option) => option.id !== "deny")?.id;
  assert.ok(typeof editOptionId === "string", `an approve option is server-authorized: ${JSON.stringify(editOptions)}`);
  const editDecided = await callTool(reviewerSession, true, "approval-e2e-main", "provide_policy_approval", {
    approvalId: editApprovalId, decision: editOptionId, clientMutationId: "approval-e2e-edit-decision-1",
  });
  assert.notEqual(editDecided?.isError, true, `the edit decision commits: ${JSON.stringify(editDecided)}`);
  const editResumed = await callTool(reviewerSession, true, "approval-e2e-main", "edit", {
    ...editArgs,
    approvalResumeId: editApprovalId,
  });
  assert.notEqual(editResumed?.isError, true, `the edit resume executes: ${JSON.stringify(editResumed)}`);
  // K18-026: authoritative outcome — read the file from disk (a follow-up
  // MCP read would itself be policy-gated and produce its own approval).
  const editOutcome = readFileSync(join(root, "k18-resume-target.txt"), "utf8");
  assert.match(editOutcome, /after-approved-edit/, `the approved edit actually landed: ${JSON.stringify(editOutcome)}`);
  evidence.editResumeOutcome = editOutcome.trim();

  // ── 7. the durable workspace grant is visible and revocable ──
  const grants = await callTool(reviewerSession, true, "approval-e2e-main", "list_policy_grants", { workspaceId });
  const workspaceGrants = (grants?.structuredContent?.grants ?? []).filter((grant: any) => grant.scope === "workspace");
  assert.equal(workspaceGrants.length, 1, `exactly one durable workspace grant exists: ${JSON.stringify(grants)}`);
  const grantId = workspaceGrants[0].id;
  evidence.grant = { id: grantId, scope: workspaceGrants[0].scope, approvalKey: workspaceGrants[0].approvalKey };

  const revoked = await callTool(reviewerSession, true, "approval-e2e-main", "revoke_policy_grant", { grantId });
  assert.notEqual(revoked?.isError, true, JSON.stringify(revoked));
  const grantsAfter = await callTool(reviewerSession, true, "approval-e2e-main", "list_policy_grants", { workspaceId });
  assert.equal((grantsAfter?.structuredContent?.grants ?? []).length, 0, "revocation removes exactly that grant");
  evidence.revokedGrantId = grantId;

  console.log("approval-e2e evidence:");
  console.log(JSON.stringify(evidence, null, 2));
  console.log("real approval interaction: PASS");
} finally {
  testDb.close();
  await running.drain?.();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
}
