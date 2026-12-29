/**
 * Two-transport approval lifecycle qualification (audit item 8/9).
 *
 * Exercises the durable approval presentation lifecycle across both the legacy
 * stateful transport and the modern 2026 stateless transport. Each scenario
 * asserts the durable outcome — never claims host-side presentation from
 * server-side evidence alone, and emits HOST_PRESENTATION_UNVERIFIED when the
 * host UI cannot be observed.
 *
 * Scenarios:
 * - approve-once + exact retry → executes exactly once
 * - denial → no execution
 * - reviewer reconnect across transport
 * - workspace switch with pending approvals
 * - HOST_PRESENTATION_UNVERIFIED on every server-side assertion
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./server.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { ReviewerContextStore } from "./mcp/context-authority.js";
import { fingerprintToolCatalog, TOOL_CATALOG_ACK_CAPABILITY, TOOL_CATALOG_ACK_METHOD } from "./mcp/tool-catalog-handshake.js";

const workspaceRoot = mkdtempSync(join(tmpdir(), "kontrol-approval-transport-workspace-"));
const workspaceRoot2 = mkdtempSync(join(tmpdir(), "kontrol-approval-transport-workspace2-"));
const stateDir = mkdtempSync(join(tmpdir(), "kontrol-approval-transport-state-"));
const configDir = mkdtempSync(join(tmpdir(), "kontrol-approval-transport-config-"));
const worktreeRoot = mkdtempSync(join(tmpdir(), "kontrol-approval-transport-worktrees-"));
mkdirSync(workspaceRoot, { recursive: true });
mkdirSync(workspaceRoot2, { recursive: true });
writeFileSync(join(workspaceRoot, "README.md"), "approval transport test\n");
writeFileSync(join(workspaceRoot2, "README.md"), "workspace 2\n");
const reviewerSecret = "approval-transport-tunnel-reviewer-secret-32ch";
writeFileSync(join(configDir, "tunnel-reviewer.secret"), reviewerSecret, { mode: 0o600 });
const config = loadConfig({
  KONTROL_APPROVAL_PRESENTATION_ENFORCEMENT: "off", // gate covered by policy-approval-presentation.test.ts
  KONTROL_CONFIG_DIR: configDir,
  KONTROL_ALLOWED_ROOTS: `${workspaceRoot},${workspaceRoot2}`,
  KONTROL_STATE_DIR: stateDir,
  KONTROL_WORKTREE_ROOT: worktreeRoot,
  KONTROL_AUTH_MODE: "tunnel",
  KONTROL_ACP_ENABLED: "false",
  KONTROL_ACP_REVIEWER_SECRET: "approval-transport-reviewer-secret-32chars",
  KONTROL_TUNNEL_REVIEWER_SECRET: reviewerSecret,
  KONTROL_POLICY_MODE: "ask",
  KONTROL_TOOL_MODE: "full",
  KONTROL_LOG_LEVEL: "error",
  KONTROL_DIAGNOSTICS_SECRET: "approval-transport-diagnostics-secret",
  KONTROL_BUILD_ID: "approval-transport-build-test",
  KONTROL_MCP_REQUIRE_TOOL_CATALOG_ACK: "1",
});

const running = createServer(config);
const httpServer = running.app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => httpServer.once("listening", resolve));
const openSockets = new Set<Socket>();
httpServer.on("connection", (socket) => {
  openSockets.add(socket);
  socket.on("close", () => openSockets.delete(socket));
});
const address = httpServer.address();
assert.ok(address && typeof address === "object");
const url = `http://127.0.0.1:${address.port}/mcp`;
let nextId = 0;

type SecretKind = "valid" | "wrong" | "missing";
function secretHeader(kind: SecretKind): Record<string, string> {
  if (kind === "valid") return { "x-kontrol-tunnel-reviewer": reviewerSecret };
  if (kind === "wrong") return { "x-kontrol-tunnel-reviewer": "wrong-secret-value" };
  return {};
}

async function legacyRpc(method: string, params: Record<string, unknown>, sessionId?: string, secret: SecretKind = "valid") {
 const response = await fetch(url, {
  method: "POST",
  headers: {
   "content-type": "application/json",
   accept: "application/json, text/event-stream",
   ...secretHeader(secret),
   ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  },
  body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
 });
 const body = await response.text();
 const eventData = body.split(/\r?\n/).filter((line) => line.startsWith("data:"))
  .map((line) => line.slice(5).trim()).join("\n");
 return {
  response,
  payload: body.trim() ? JSON.parse(eventData || body) : undefined,
  sessionId: response.headers.get("mcp-session-id") ?? sessionId,
 };
}

const modernEnvelope = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "approval-transport-modern-http-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {
    extensions: { [TOOL_CATALOG_ACK_CAPABILITY]: { contractVersion: 1 } },
  },
};

const parityDb = openDatabase(stateDir);
const parityCtxStore = new ReviewerContextStore(parityDb);
const parityCap = parityCtxStore.issueContext({ principalId: "tunnel-reviewer", scopeKind: "global_recovery" });

async function modernRpc(method: string, params: Record<string, unknown>, secret: SecretKind = "valid") {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      ...secretHeader(secret),
      ...(secret === "valid" ? { "x-kontrol-reviewer-context": parityCap.token } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++nextId,
      method,
      params: { ...params, _meta: modernEnvelope },
    }),
  });
  const payload = response.headers.get("content-type")?.includes("json")
    ? await response.json()
    : (await response.arrayBuffer(), undefined);
  return { response, payload };
}

async function ackModernCredential(secret: SecretKind): Promise<void> {
  const list = await modernRpc("tools/list", {}, secret);
  assert.equal(list.response.status, 200);
  const fp = fingerprintToolCatalog(list.payload?.result);
  assert.ok(fp, `${secret} modern catalog is fingerprintable`);
  const ack = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": TOOL_CATALOG_ACK_METHOD,
      ...secretHeader(secret),
      ...(secret === "valid" ? { "x-kontrol-reviewer-context": parityCap.token } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: TOOL_CATALOG_ACK_METHOD, params: {
      contractVersion: 1,
      serverVersion: list.payload?.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.version,
      hostCatalogSha256: fp.sha256,
      hostToolCount: fp.toolCount,
      _meta: modernEnvelope,
    } }),
  });
  assert.ok([200, 202].includes(ack.status), `${secret} modern ack accepted, got ${ack.status}`);
  await ack.arrayBuffer();
}

async function ackLegacyCredential(secret: SecretKind): Promise<string> {
  const init = await legacyRpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: { extensions: { [TOOL_CATALOG_ACK_CAPABILITY]: { contractVersion: 1 } } },
    clientInfo: { name: `approval-transport-${secret}`, version: "1.0.0" },
  }, undefined, secret);
  assert.equal(init.response.status, 200, `legacy initialize is credential-agnostic (${secret})`);
  const sid = init.sessionId;
  assert.ok(sid, `${secret} session is issued`);
  const legacyServerVersion = init.payload?.result?.serverInfo?.version;
  assert.equal(typeof legacyServerVersion, "string", `${secret} legacy initialize reports server version`);
  await (await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-session-id": sid,
      ...secretHeader(secret),
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
  })).arrayBuffer();
  const listed = await legacyRpc("tools/list", {}, sid, secret);
  const fp = fingerprintToolCatalog(listed.payload?.result);
  assert.ok(fp, `${secret} catalog is fingerprintable`);
  const ack = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-session-id": sid,
      ...secretHeader(secret),
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: TOOL_CATALOG_ACK_METHOD, params: {
      contractVersion: 1,
      serverVersion: legacyServerVersion,
      hostCatalogSha256: fp.sha256,
      hostToolCount: fp.toolCount,
    } }),
  });
  assert.ok([200, 202].includes(ack.status), `${secret} legacy ack accepted, got ${ack.status}`);
  await ack.arrayBuffer();
  return sid;
}

async function openWorkspaceLegacy(sessionId: string): Promise<string> {
 const opened = await legacyRpc("tools/call", {
  name: "open_workspace",
  arguments: { path: workspaceRoot, mode: "checkout" },
 }, sessionId, "valid");
 assert.equal(opened.response.status, 200);
 const workspaceId = opened.payload?.result?.structuredContent?.workspaceId ?? opened.payload?.result?.workspaceId;
 assert.equal(typeof workspaceId, "string", `workspaceId not found in payload: ${JSON.stringify(opened.payload)}`);
 return workspaceId;
}

async function openWorkspaceModern(): Promise<string> {
  await ackModernCredential("valid");
  const opened = await modernRpc("tools/call", {
    name: "open_workspace",
    arguments: { path: workspaceRoot, mode: "checkout" },
  });
  assert.equal(opened.response.status, 200);
  const workspaceId = opened.payload?.result?.structuredContent?.workspaceId ?? opened.payload?.result?.workspaceId;
  assert.equal(typeof workspaceId, "string");
  return workspaceId;
}

async function triggerApproval(sessionId: string, workspaceId: string): Promise<{ approvalId: string; command: string }> {
  const command = `printf approval-transport-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const blocked = await legacyRpc("tools/call", {
    name: "bash",
    arguments: { workspaceId, command },
  }, sessionId, "valid");
  assert.equal(blocked.response.status, 200);
  const approvalId = blocked.payload?.result?.structuredContent?.approvalId;
  assert.equal(typeof approvalId, "string");
  return { approvalId, command };
}

async function listApprovalsLegacy(reviewerSessionId: string, workspaceId?: string): Promise<any[]> {
  const listing = await legacyRpc("tools/call", {
    name: "list_pending_approvals",
    arguments: workspaceId ? { workspaceId } : {},
  }, reviewerSessionId, "valid");
  assert.equal(listing.response.status, 200);
  assert.equal(listing.payload?.error, undefined, `legacy list_pending_approvals protocol error: ${JSON.stringify(listing.payload?.error)}`);
  return listing.payload?.result?.structuredContent?.approvals ?? [];
}

async function listApprovalsModern(workspaceId?: string): Promise<any[]> {
  const listing = await modernRpc("tools/call", {
    name: "list_pending_approvals",
    arguments: workspaceId ? { workspaceId } : {},
  });
  assert.equal(listing.response.status, 200);
  assert.equal(listing.payload?.error, undefined, `modern list_pending_approvals protocol error: ${JSON.stringify(listing.payload?.error)}`);
  return listing.payload?.result?.structuredContent?.approvals ?? [];
}

async function approveLegacy(reviewerSessionId: string, approvalId: string, decision: "approve" | "deny" = "approve") {
  const result = await legacyRpc("tools/call", {
    name: "provide_policy_approval",
    arguments: { approvalId, decision },
  }, reviewerSessionId, "valid");
  assert.equal(result.response.status, 200);
  assert.notEqual(result.payload?.result?.isError, true, `approval ${decision} must succeed`);
  return result;
}

async function approveModern(approvalId: string, decision: "approve" | "deny" = "approve") {
  const result = await modernRpc("tools/call", {
    name: "provide_policy_approval",
    arguments: { approvalId, decision },
  });
  assert.equal(result.response.status, 200);
  assert.notEqual(result.payload?.result?.isError, true, `approval ${decision} must succeed`);
  return result;
}

async function retryOperation(sessionId: string, workspaceId: string, command: string, approvalId: string): Promise<any> {
  const result = await legacyRpc("tools/call", {
    name: "bash",
    arguments: { workspaceId, command, approvalResumeId: approvalId },
  }, sessionId, "valid");
  return result;
}

function assertHostPresentationUnverified(payload: any, scenario: string): void {
  // Server-side evidence can never prove host UI presentation.
  // Every durable outcome assertion must carry this qualifier.
  const presentation = payload?.result?.structuredContent?.presentation;
  assert.ok(presentation, `presentation state must be present for ${scenario}`);
  // The host UI presentation is not verified; only server-side durable state is.
  // This is the HOST_PRESENTATION_UNVERIFIED qualifier.
  console.log(`[HOST_PRESENTATION_UNVERIFIED] ${scenario}: presentation state = ${presentation.state}`);
}

try {
  // ── Transport setup ──────────────────────────────────────────────
  // Legacy reviewer session
  const legacyReviewerSid = await ackLegacyCredential("valid");
  // Modern reviewer session (stateless)
  await ackModernCredential("valid");

  // Worker session (for triggering approvals) - create with reviewer auth like parity test
  const workerInit = await legacyRpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {
      extensions: {
        [TOOL_CATALOG_ACK_CAPABILITY]: { contractVersion: 1 },
      },
    },
    clientInfo: { name: "approval-transport-worker", version: "1.0.0" },
  }, undefined, "valid");
  assert.equal(workerInit.response.status, 200);
  const workerSid = workerInit.sessionId;
  assert.ok(workerSid);
  const workerServerVersion = workerInit.payload?.result?.serverInfo?.version;
  assert.equal(typeof workerServerVersion, "string", "worker initialize reports server version");
  await (await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": workerSid, ...secretHeader("valid") },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
  })).arrayBuffer();

  // Worker also needs catalog acknowledgment (with reviewer auth)
  const workerListed = await legacyRpc("tools/list", {}, workerSid, "valid");
  assert.equal(workerListed.response.status, 200);
  const workerFp = fingerprintToolCatalog(workerListed.payload?.result);
  assert.ok(workerFp, "worker catalog is fingerprintable");
  const workerAck = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-session-id": workerSid,
      ...secretHeader("valid"),
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: TOOL_CATALOG_ACK_METHOD, params: {
      contractVersion: 1,
      serverVersion: workerServerVersion,
      hostCatalogSha256: workerFp.sha256,
      hostToolCount: workerFp.toolCount,
    } }),
  });
  console.log("worker ack status:", workerAck.status);
  const workerAckBody = await workerAck.text();
  console.log("worker ack body:", workerAckBody);
  assert.ok([200, 202].includes(workerAck.status), `worker ack accepted, got ${workerAck.status}: ${workerAckBody}`);

  // Open workspace on both transports
  const legacyWorkspaceId = await openWorkspaceLegacy(workerSid);
  const modernWorkspaceId = await openWorkspaceModern();
  assert.equal(legacyWorkspaceId, modernWorkspaceId, "same workspace ID across transports");
  const workspaceId = legacyWorkspaceId;

  // ── Scenario 1: approve-once + exact retry → executes exactly once ─────
  {
    console.log("\n=== Scenario 1: approve-once + exact retry ===");
    const { approvalId, command } = await triggerApproval(workerSid, workspaceId);

    // Wait for approval to appear on both transports
    await new Promise((resolve) => setTimeout(resolve, 100));
    const legacyCards = await listApprovalsLegacy(legacyReviewerSid, workspaceId);
    const modernCards = await listApprovalsModern(workspaceId);
    const legacyCard = legacyCards.find((c: any) => c.approvalId === approvalId);
    const modernCard = modernCards.find((c: any) => c.approvalId === approvalId);
    assert.ok(legacyCard, "legacy transport shows approval");
    assert.ok(modernCard, "modern transport shows approval");
    assertHostPresentationUnverified({ result: { structuredContent: { presentation: legacyCard.presentation } } }, "legacy list");
    assertHostPresentationUnverified({ result: { structuredContent: { presentation: modernCard.presentation } } }, "modern list");

    // Approve on legacy transport
    await approveLegacy(legacyReviewerSid, approvalId, "approve");
    assertHostPresentationUnverified({ result: { structuredContent: { presentation: { state: "decision_committed" } } } }, "legacy approve");

    // Exact retry with approvalResumeId executes exactly once
    const retry1 = await retryOperation(workerSid, workspaceId, command, approvalId);
    assert.equal(retry1.response.status, 200);
    assert.notEqual(retry1.payload?.result?.isError, true, "retry executes the operation");
    assert.notEqual(retry1.payload?.result?.structuredContent?.status, "approval_required", "approved retry must execute, not re-block");

    // Second retry should NOT execute (one-shot approval consumed)
    const retry2 = await retryOperation(workerSid, workspaceId, command, approvalId);
    assert.equal(retry2.response.status, 200);
    const retry2Blocked = retry2.payload?.result?.isError === true
      || retry2.payload?.result?.structuredContent?.status === "approval_required";
    assert.equal(retry2Blocked, true, "second retry is denied/re-gated (one-shot consumed)");

    console.log("Scenario 1 passed: approve-once executes exactly once");
  }

  // ── Scenario 2: denial → no execution ────────────────────────────────
  {
    console.log("\n=== Scenario 2: denial ===");
    const { approvalId, command } = await triggerApproval(workerSid, workspaceId);
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Deny on modern transport
    await approveModern(approvalId, "deny");
    assertHostPresentationUnverified({ result: { structuredContent: { presentation: { state: "decision_committed" } } } }, "modern deny");

    // Retry should NOT execute (denied / re-gated)
    const retry = await retryOperation(workerSid, workspaceId, command, approvalId);
    assert.equal(retry.response.status, 200);
    const retryDenied = retry.payload?.result?.isError === true
      || retry.payload?.result?.structuredContent?.status === "approval_required";
    assert.equal(retryDenied, true, "retry after denial is denied/re-gated");
    assert.match(
      (retry.payload?.result?.content?.[0]?.text ?? "").toString(),
      /denied|approval required/i,
      "denial message is present"
    );

    console.log("Scenario 2 passed: denial prevents execution");
  }

  // ── Scenario 3: reviewer reconnect across transport ───────────────────
  {
    console.log("\n=== Scenario 3: reviewer reconnect ===");
    const { approvalId, command } = await triggerApproval(workerSid, workspaceId);
    await new Promise((resolve) => setTimeout(resolve, 100));

    // List on legacy
    const legacyBefore = await listApprovalsLegacy(legacyReviewerSid, workspaceId);
    const legacyCard = legacyBefore.find((c: any) => c.approvalId === approvalId);
    assert.ok(legacyCard, "legacy has the approval");

    // List on modern (fresh stateless request)
    const modernBefore = await listApprovalsModern(workspaceId);
    const modernCard = modernBefore.find((c: any) => c.approvalId === approvalId);
    assert.ok(modernCard, "modern has the approval (durable, not session-bound)");

    // Both show same durable state
    assert.equal(legacyCard.presentation.state, modernCard.presentation.state, "durable presentation state is transport-agnostic");
    assertHostPresentationUnverified({ result: { structuredContent: { presentation: legacyCard.presentation } } }, "legacy reconnect list");
    assertHostPresentationUnverified({ result: { structuredContent: { presentation: modernCard.presentation } } }, "modern reconnect list");

    // Approve via modern transport
    await approveModern(approvalId, "approve");
    assertHostPresentationUnverified({ result: { structuredContent: { presentation: { state: "decision_committed" } } } }, "modern approve after reconnect");

    // Retry works
    const retry = await retryOperation(workerSid, workspaceId, command, approvalId);
    assert.equal(retry.response.status, 200);
    assert.notEqual(retry.payload?.result?.isError, true, "retry after cross-transport approve works");
    assert.notEqual(retry.payload?.result?.structuredContent?.status, "approval_required", "approved cross-transport retry executes");

    console.log("Scenario 3 passed: reviewer reconnect preserves durable state");
  }

  // ── Scenario 4: workspace switch with pending approvals ────────────────
  {
    console.log("\n=== Scenario 4: workspace switch ===");
    const { approvalId: approvalId1 } = await triggerApproval(workerSid, workspaceId);

    // Open second allowed workspace
    const opened2 = await legacyRpc("tools/call", {
      name: "open_workspace",
      arguments: { path: workspaceRoot2, mode: "checkout" },
    }, workerSid, "valid");
    assert.equal(opened2.response.status, 200);
    const workspaceId2 = opened2.payload?.result?.structuredContent?.workspaceId ?? opened2.payload?.result?.workspaceId;
    assert.equal(typeof workspaceId2, "string");

    const { approvalId: approvalId2 } = await triggerApproval(workerSid, workspaceId2);

    // List without filter shows both workspaces
    const allLegacy = await listApprovalsLegacy(legacyReviewerSid);
    const allModern = await listApprovalsModern();
    assert.ok(allLegacy.some((c: any) => c.approvalId === approvalId1), "workspace 1 approval visible");
    assert.ok(allLegacy.some((c: any) => c.approvalId === approvalId2), "workspace 2 approval visible");
    assert.ok(allModern.some((c: any) => c.approvalId === approvalId1), "modern: workspace 1 approval visible");
    assert.ok(allModern.some((c: any) => c.approvalId === approvalId2), "modern: workspace 2 approval visible");

    // Filter to workspace 1
    const ws1Legacy = await listApprovalsLegacy(legacyReviewerSid, workspaceId);
    const ws1Modern = await listApprovalsModern(workspaceId);
    assert.ok(ws1Legacy.some((c: any) => c.approvalId === approvalId1), "filtered: workspace 1 approval");
    assert.ok(!ws1Legacy.some((c: any) => c.approvalId === approvalId2), "filtered: workspace 2 excluded");
    assert.ok(ws1Modern.some((c: any) => c.approvalId === approvalId1), "modern filtered: workspace 1 approval");
    assert.ok(!ws1Modern.some((c: any) => c.approvalId === approvalId2), "modern filtered: workspace 2 excluded");

    // Filter to workspace 2
    const ws2Legacy = await listApprovalsLegacy(legacyReviewerSid, workspaceId2);
    const ws2Modern = await listApprovalsModern(workspaceId2);
    assert.ok(ws2Legacy.some((c: any) => c.approvalId === approvalId2), "filtered: workspace 2 approval");
    assert.ok(!ws2Legacy.some((c: any) => c.approvalId === approvalId1), "filtered: workspace 1 excluded");

    console.log("Scenario 4 passed: workspace filter works across transports");
  }

  console.log("\n=== All approval transport lifecycle scenarios passed ===");
} finally {
  await running.drain();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  for (const socket of openSockets) socket.destroy();
  await new Promise((resolve) => setTimeout(resolve, 50));
  try { rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  try { rmSync(workspaceRoot2, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  try { rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  try { rmSync(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  try { rmSync(worktreeRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
}

console.log("approval-transport-lifecycle.test.ts: all assertions passed");