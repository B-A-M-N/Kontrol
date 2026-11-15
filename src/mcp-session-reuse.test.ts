import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./server.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { ReviewerContextStore } from "./mcp/context-authority.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-mcp-session-reuse-root-"));
const stateDir = mkdtempSync(join(tmpdir(), "kontrol-mcp-session-reuse-state-"));
const worktreeRoot = mkdtempSync(join(tmpdir(), "kontrol-mcp-session-reuse-worktrees-"));
const config = loadConfig({
  KONTROL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "kontrol-mcp-session-reuse-config-")),
  KONTROL_ALLOWED_ROOTS: root,
  KONTROL_STATE_DIR: stateDir,
  KONTROL_WORKTREE_ROOT: worktreeRoot,
  KONTROL_AUTH_MODE: "tunnel",
  KONTROL_ACP_ENABLED: "false",
  // This suite exercises transport/session plumbing, not the approval
  // boundary; the ask baseline would also trip the tunnel reviewer gate.
  KONTROL_POLICY_MODE: "allow",
  KONTROL_LOG_LEVEL: "error",
  KONTROL_LOG_REQUESTS: "0",
  // Leave enough setup grace for the first notification, while keeping the
  // useful one-tool session TTL short enough for this regression to finish.
  KONTROL_MCP_UNUSED_SESSION_IDLE_MS: "10000",
  KONTROL_MCP_EPHEMERAL_SESSION_IDLE_MS: "5000",
  KONTROL_MCP_REUSABLE_SESSION_IDLE_MS: "10000",
  KONTROL_MCP_SESSION_REAPER_INTERVAL_MS: "25",
  KONTROL_MCP_SESSION_MAX_PER_CLIENT: "20",
  KONTROL_DIAGNOSTICS_SECRET: "session-reuse-test-secret",
  KONTROL_TUNNEL_REVIEWER_SECRET: "session-reuse-reviewer-secret",
});

const running = createServer(config);
const httpServer = running.app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => httpServer.once("listening", resolve));
const address = httpServer.address();
assert.ok(address && typeof address === "object");
const url = `http://127.0.0.1:${address.port}/mcp`;

const ctxDb = openDatabase(stateDir);
const ctxStore = new ReviewerContextStore(ctxDb);
const capReconnect = ctxStore.issueContext({ principalId: "tunnel-reviewer", scopeKind: "scoped" });

let nextId = 0;
async function rpc(method: string, params: Record<string, unknown>, sessionId?: string, conversationId?: string, reviewerContextToken?: string): Promise<{ response: Response; payload?: any; sessionId?: string }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      ...(conversationId ? { "x-kontrol-conversation-id": conversationId } : {}),
      ...(reviewerContextToken ? {
        "x-kontrol-tunnel-reviewer": "session-reuse-reviewer-secret",
        "x-kontrol-reviewer-context": reviewerContextToken,
        "x-kontrol-client-instance": "reconnect-instance-a",
      } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
  });
  const text = await response.text();
  const data = text.trim().split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("\n");
  return {
    response,
    payload: data || text.trim() ? JSON.parse(data || text) : undefined,
    sessionId: response.headers.get("mcp-session-id") ?? sessionId,
  };
}

async function notify(method: string, sessionId: string, conversationId?: string, reviewerContextToken?: string): Promise<void> {
  const result = await rpc(method, {}, sessionId, conversationId, reviewerContextToken);
  assert.ok(result.response.status === 202 || result.response.status === 200, `${method} returned HTTP ${result.response.status}`);
}

async function openSession(conversationId?: string, reviewerContextToken?: string): Promise<{ sessionId: string; workspaceId: string }> {
  const initialized = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp:openai-mcp", version: "1.0.0" },
  }, undefined, conversationId, reviewerContextToken);
  assert.equal(initialized.response.status, 200);
  const sessionId = initialized.sessionId;
  assert.ok(sessionId, "initialize did not return mcp-session-id");
  await notify("notifications/initialized", sessionId, conversationId, reviewerContextToken);
  const opened = await rpc("tools/call", {
    name: "open_workspace",
    arguments: { path: root, mode: "checkout" },
  }, sessionId, conversationId, reviewerContextToken);
  assert.equal(opened.response.status, 200);
  assert.equal(opened.payload?.error, undefined, JSON.stringify(opened.payload));
  const workspaceId = opened.payload?.result?.structuredContent?.workspaceId ?? opened.payload?.result?.workspaceId;
  assert.equal(typeof workspaceId, "string", `open_workspace did not return a workspaceId: ${JSON.stringify(opened.payload)}`);
  return { sessionId, workspaceId };
}

async function closeSession(sessionId: string): Promise<void> {
  const response = await fetch(url, {
    method: "DELETE",
    headers: { "mcp-session-id": sessionId },
  });
  assert.ok([200, 202, 204].includes(response.status), `DELETE returned HTTP ${response.status}`);
}

async function closeSessionIfPresent(sessionId: string): Promise<void> {
  const response = await fetch(url, {
    method: "DELETE",
    headers: { "mcp-session-id": sessionId },
  });
  assert.ok([200, 202, 204, 404].includes(response.status), `DELETE returned HTTP ${response.status}`);
}

async function diagnostics(): Promise<any> {
  const response = await fetch(new URL("/diagnostics", url), {
    headers: { "x-kontrol-diagnostics": "session-reuse-test-secret" },
  });
  assert.equal(response.status, 200);
  return await response.json() as any;
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for MCP continuity state: ${JSON.stringify((await diagnostics()).mcpSessionMetrics.logicalContinuity)}`);
}

try {
  // A reused client keeps one transport and the second useful operation makes
  // it a reusable multi-tool session instead of an ephemeral one-tool session.
  const reusable = await openSession("review-a");
  const mismatch = await rpc("tools/call", {
    name: "open_workspace",
    arguments: { path: root, mode: "checkout" },
  }, reusable.sessionId, "review-b");
  assert.equal(mismatch.response.status, 403, "a session must reject a different explicit conversation context");
  const secondCall = await rpc("tools/call", {
    name: "open_workspace",
    arguments: { path: root, mode: "checkout" },
  }, reusable.sessionId, "review-a");
  assert.equal(secondCall.response.status, 200);

  const firstToolList = await rpc("tools/list", {}, reusable.sessionId, "review-a");
  assert.equal(firstToolList.response.status, 200);
  assert.ok(Array.isArray(firstToolList.payload?.result?.tools));
  assert.ok(firstToolList.payload.result.tools.length > 0);

  const before = await diagnostics();
  const beforeReuse = before.mcpSessionMetrics.reuse;
  const labels = before.mcpSessionMetrics.sessions.map((session: any) => session.sessionLabel);
  assert.equal(new Set(labels).size, labels.length, "MCP session labels must be unique even for the same logical client");
  assert.ok(labels.some((label: string) => label.startsWith("conversation:review-a/mcp:")));
  assert.ok(beforeReuse.perClient.some((client: any) => client.currentMultiToolSessions >= 1));

  // A transport loss does not require the host to reuse an expired MCP
  // session ID. A fresh initialize with the same trusted conversation gets a
  // new isolated transport while the server-side continuity index records the
  // predecessor and reconnect.
  const reconnectBefore = await openSession("reconnect-a", capReconnect.token);
  await closeSession(reconnectBefore.sessionId);
  await waitFor(async () => (await diagnostics()).mcpSessionMetrics.logicalContinuity.records.some(
    (record: any) => record.identity === capReconnect.record.ownerContextId && record.detachedTransportCount >= 1,
  ));
  const reconnectAfter = await openSession("reconnect-a", capReconnect.token);
  assert.notEqual(reconnectAfter.sessionId, reconnectBefore.sessionId);
  const durableReadAfterReconnect = await rpc("tools/call", {
    name: "read",
    arguments: { workspaceId: reconnectBefore.workspaceId, path: "missing-after-reconnect.txt" },
  }, reconnectAfter.sessionId, "reconnect-a", capReconnect.token);
  assert.equal(durableReadAfterReconnect.response.status, 200, "a fresh MCP initialize must retain access to the explicit durable workspace ID");
  assert.notEqual(durableReadAfterReconnect.payload?.error?.code, -32001, JSON.stringify(durableReadAfterReconnect.payload));
  const continuitySnapshot = await diagnostics();
  const continuityRecord = continuitySnapshot.mcpSessionMetrics.logicalContinuity.records.find(
    (record: any) => record.identity === capReconnect.record.ownerContextId,
  );
  assert.equal(continuityRecord?.source, "instance_header");
  assert.ok((continuityRecord?.reconnectCount ?? 0) >= 1);
  assert.equal(continuityRecord?.activeTransportCount, 1);
  await closeSession(reconnectAfter.sessionId);

  // Meaningful application traffic keeps one MCP transport reusable past both
  // the one-tool and reusable idle cutoffs. The reaper must not mistake age
  // for idleness or create a replacement transport behind the caller's back.
  const sustained = await openSession("sustained-a");
  const sequentialCreated = (await diagnostics()).mcpSessionMetrics.created;
  for (let index = 0; index < 100; index++) {
    const result = await rpc("tools/list", {}, sustained.sessionId, "sustained-a");
    assert.equal(result.response.status, 200, `same transport failed on sequential call ${index}`);
    assert.equal(result.sessionId, sustained.sessionId, `sequential call ${index} replaced the session ID`);
  }
  const concurrent = await Promise.all(Array.from({ length: 16 }, () => rpc("tools/list", {}, sustained.sessionId, "sustained-a")));
  assert.ok(concurrent.every((result) => result.response.status === 200 && result.sessionId === sustained.sessionId),
    "16 concurrent calls must share the same healthy transport");
  assert.equal((await diagnostics()).mcpSessionMetrics.created, sequentialCreated,
    "100 sequential and 16 concurrent calls must not create replacement transports");
  const lifecycleTimeline = (await diagnostics()).mcpSessionMetrics.connectionRecovery.timeline;
  assert.ok(lifecycleTimeline.some((event: any) => event.kind === "tool_call_started" && event.requestKind === "tools/call"));
  assert.ok(lifecycleTimeline.some((event: any) => event.kind === "response_finished"));
  assert.ok(lifecycleTimeline.every((event: any) => !("body" in event) && !("arguments" in event) && !("headers" in event)),
    "lifecycle timeline contains correlation metadata only");
  const sustainedSecondTool = await rpc("tools/call", {
    name: "open_workspace",
    arguments: { path: root, mode: "checkout" },
  }, sustained.sessionId, "sustained-a");
  assert.equal(sustainedSecondTool.response.status, 200);
  const sustainedCreated = (await diagnostics()).mcpSessionMetrics.created;
  for (let index = 0; index < 3; index++) {
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    const sustainedRead = await rpc("tools/list", {}, sustained.sessionId, "sustained-a");
    assert.equal(sustainedRead.response.status, 200, `same transport failed on sustained reuse ${index}`);
  }
  const sustainedSnapshot = await diagnostics();
  assert.equal(sustainedSnapshot.mcpSessionMetrics.created, sustainedCreated, "reaper must not replace an actively reused transport");
  assert.ok(sustainedSnapshot.mcpSessionMetrics.sessions.some(
    (session: any) => session.sessionLabel.endsWith(`/mcp:${sustained.sessionId.slice(0, 8)}`),
  ));
  await closeSession(sustained.sessionId);

  // Closing one GET SSE response must not detach or finalize the shared
  // transport. A fresh request must still use the same session ID; explicit
  // DELETE is the terminal continuity path.
  const capSocket = ctxStore.issueContext({ principalId: "tunnel-reviewer", scopeKind: "scoped" });
  const socketSession = await openSession("socket-loss-a", capSocket.token);
  const sse = await fetch(url, {
    headers: { accept: "text/event-stream", "mcp-session-id": socketSession.sessionId },
  });
  assert.equal(sse.status, 200);
  const attachedSession = (await diagnostics()).mcpSessionMetrics.sessions.find(
    (session: any) => session.sessionLabel.endsWith(`/mcp:${socketSession.sessionId.slice(0, 8)}`),
  );
  assert.equal(attachedSession?.transportAttached, true, "diagnostics distinguish a live GET SSE attachment from a retained idle session");
  await sse.body?.cancel();
  await waitFor(async () => (await diagnostics()).mcpSessionMetrics.activeSseStreams === 0);
  const detachedSession = (await diagnostics()).mcpSessionMetrics.sessions.find(
    (session: any) => session.sessionLabel.endsWith(`/mcp:${socketSession.sessionId.slice(0, 8)}`),
  );
  assert.equal(detachedSession?.transportAttached, false);
  const socketReuse = await rpc("tools/list", {}, socketSession.sessionId, "socket-loss-a", capSocket.token);
  assert.equal(socketReuse.response.status, 200, "SSE disconnect must leave the shared session reusable");
  assert.equal(socketReuse.sessionId, socketSession.sessionId);
  await closeSession(socketSession.sessionId);
  await waitFor(async () => (await diagnostics()).mcpSessionMetrics.logicalContinuity.records.some(
    (record: any) => record.identity === capSocket.record.ownerContextId && record.detachedTransportCount >= 1,
  ));
  const socketReconnect = await openSession("socket-loss-a", capSocket.token);
  assert.notEqual(socketReconnect.sessionId, socketSession.sessionId);
  await closeSession(socketReconnect.sessionId);

  // An active SSE response remains protected even after the reusable idle TTL;
  // once it closes, genuine idleness becomes eligible for the normal reaper.
  const sseProtected = await openSession("sse-ttl-a");
  const protectedStream = await fetch(url, {
    headers: { accept: "text/event-stream", "mcp-session-id": sseProtected.sessionId },
  });
  assert.equal(protectedStream.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 11_000));
  const protectedSnapshot = await diagnostics();
  const protectedLabel = (session: any) => session.sessionLabel.endsWith(`/mcp:${sseProtected.sessionId.slice(0, 8)}`);
  assert.ok(protectedSnapshot.mcpSessionMetrics.sessions.some(protectedLabel), "active SSE must not be reaped past its idle TTL");
  await protectedStream.body?.cancel();
  await waitFor(async () => !(await diagnostics()).mcpSessionMetrics.sessions.some(protectedLabel), 3_000);

  // Remove the reusable fixture, then reproduce the live one-session-per-tool
  // pattern without a trustworthy instance/conversation header. The 21st
  // initialization must not evict an unrelated transport merely because all
  // share the generic clientInfo name/version fallback.
  await closeSessionIfPresent(reusable.sessionId);
  const ephemeral = [];
  for (let index = 0; index < 20; index++) {
    ephemeral.push(await openSession());
  }
  assert.equal(new Set(ephemeral.map(({ sessionId }) => sessionId)).size, 20);
  const twentyFirst = await openSession();
  assert.ok(twentyFirst.sessionId);
  const secondToolList = await rpc("tools/list", {}, twentyFirst.sessionId);
  assert.equal(secondToolList.response.status, 200);
  const capSnapshot = await diagnostics();
  const capReuse = capSnapshot.mcpSessionMetrics.reuse;
  const capSingleToolSessions = capReuse.perClient.reduce((sum: number, client: any) => sum + client.currentSingleToolSessions, 0);
  assert.ok(capSnapshot.mcpSessionMetrics.sessions.some((session: any) => session.identitySource === "client_info_fallback"));
  assert.ok(capSnapshot.mcpSessionMetrics.logicalContinuity.records.every(
    (record: any) => record.source !== "client_info_fallback",
  ), "generic clientInfo fallback must not create logical continuity records");
  assert.ok(capSingleToolSessions + capReuse.singleToolSessions >= 20);
  // A global LRU/memory bound may still reclaim one session, but the generic
  // fallback must not be treated as a single trustworthy client owner for
  // the aggressive per-client eviction policy.
  assert.ok(capSnapshot.totalMcpSessions <= config.mcpSessionHardCap);
  assert.ok(capSnapshot.mcpSessionMetrics.toolListDescriptorCache.hits >= 1, "static tools/list descriptor cache was not reused");
  const timing = capSnapshot.mcpSessionMetrics.timing;
  assert.ok(timing.initialization.totalMs.p95 < 1_000, `MCP initialization regression exceeded 1s p95: ${JSON.stringify(timing.initialization)}`);
  assert.ok(timing.phaseTimings["mcp.tool_registration"], "tool-registration timing is exposed");
  assert.ok(timing.phaseTimings["mcp.response"], "response timing is exposed");

  await new Promise((resolve) => setTimeout(resolve, 5300));
  const after = await diagnostics();
  const afterReuse = after.mcpSessionMetrics.reuse;
  assert.equal(afterReuse.perClient.reduce((sum: number, client: any) => sum + client.currentSingleToolSessions, 0), 0);
  assert.ok(afterReuse.sessionsExpired >= 20, `expected ephemeral sessions to expire: ${JSON.stringify(afterReuse)}`);

  // An expired transport is a recoverable protocol event, not a reason to
  // restart the core. The obsolete ID must be rejected, then a fresh
  // initialize must be able to reuse the durable workspace identity.
  const unknownBefore = after.mcpSessionMetrics.connectionRecovery?.unknownSessionRequests ?? 0;
  const expiredTransport = ephemeral[0];
  const staleRequest = await rpc("tools/list", {}, expiredTransport.sessionId);
  assert.equal(staleRequest.response.status, 404, "an expired MCP transport must reject its obsolete session ID");
  const afterUnknown = await diagnostics();
  assert.ok(
    (afterUnknown.mcpSessionMetrics.connectionRecovery?.unknownSessionRequests ?? 0) > unknownBefore,
    "unknown-session recovery must be visible in diagnostics",
  );
  assert.ok(
    (afterUnknown.mcpSessionMetrics.connectionRecovery?.events?.unknown_session_404 ?? 0) >= 1,
    "unknown-session recovery event must be categorized",
  );
  const freshAfterExpiry = await openSession("expired-reconnect");
  assert.notEqual(freshAfterExpiry.sessionId, expiredTransport.sessionId);
  const readAfterExpiry = await rpc("tools/call", {
    name: "read",
    arguments: { workspaceId: expiredTransport.workspaceId, path: "missing-after-expiry.txt" },
  }, freshAfterExpiry.sessionId, "expired-reconnect");
  assert.equal(readAfterExpiry.response.status, 200, "fresh initialization must recover workspace use after transport expiry");
  const watcherAfterExpiry = await rpc("tools/call", {
    name: "await_workspace_events",
    arguments: { workspaceId: expiredTransport.workspaceId, afterSeq: 0, timeoutMs: 1_000 },
  }, freshAfterExpiry.sessionId, "expired-reconnect");
  assert.equal(watcherAfterExpiry.response.status, 200, "workspace watcher must return through the fresh transport");
  const watcherMetrics = (await diagnostics()).mcpSessionMetrics.connectionRecovery;
  assert.ok(watcherMetrics.watcherRequests >= 1, "watcher starts must be visible in diagnostics");
  assert.ok(watcherMetrics.watcherCompletions >= 1, "watcher completions must be visible in diagnostics");
  await closeSession(freshAfterExpiry.sessionId);

  const continuityConversation = "session-reuse-continuity";
  const capContinuity = ctxStore.issueContext({ principalId: "tunnel-reviewer", scopeKind: "scoped" });
  const continuityFirst = await openSession(continuityConversation, capContinuity.token);
  await closeSession(continuityFirst.sessionId);
  const continuitySecond = await openSession(continuityConversation, capContinuity.token);
  const afterContinuity = await diagnostics();
  const connectionRecovery = afterContinuity.mcpSessionMetrics.connectionRecovery;
  assert.ok(connectionRecovery.reconnectAttempts >= 1, "trusted reconnect attempts must be visible");
  assert.ok(connectionRecovery.reconnects >= 1, "trusted reconnect success must be visible");
  assert.ok(connectionRecovery.events.reconnect_success >= 1, "reconnect success must be categorized");
  assert.ok(connectionRecovery.byGeneration, "connection events must be grouped by generation");
  assert.ok(Object.values(connectionRecovery.byGeneration).some((bucket: any) => bucket.reconnect_success >= 1));
  await closeSession(continuitySecond.sessionId);

  console.log("mcp-session-reuse.test.ts: all assertions passed");
} finally {
  await running.drain();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
}
