/**
 * Regression suite for standards-compatible WebUI catalog discovery assurance:
 * - Unobserved WebUI surface -> `unknown`, /internal/webui-readyz fails closed
 * - Recent authenticated `webui_reviewer_token` session completing `tools/list`
 *   for exact current toolSurfaceVersion & catalog fingerprint -> `discovered_current`
 *   (NEVER `accepted`!), passes /internal/webui-readyz discovery gate
 * - Diagnostics `toolCatalogHandshake.status` stays `pending` (never inferred as `accepted`)
 * - Explicit `notifications/experimental/kontrol/tool-catalog-accepted` mismatch -> `incompatible`
 * - Explicit valid `notifications/experimental/kontrol/tool-catalog-accepted` -> `qualified` + `toolCatalogAccepted: true`
 * - Current real `webui_round_trip` receipt upgrades `discovered_current` -> `qualified` while keeping `toolCatalogAccepted: false`
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";
import { openDatabase } from "./db/client.js";
import { RuntimeQualificationReceiptStore } from "./qualification/runtime-receipts.js";
import {
  fingerprintToolCatalog,
  TOOL_CATALOG_ACK_CAPABILITY,
  TOOL_CATALOG_ACK_METHOD,
} from "./mcp/tool-catalog-handshake.js";
import { readMcpToolSurface } from "./mcp/tool-names.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-webui-catalog-disc-"));
const stateDir = join(root, "state");
const workspaceDir = join(root, "workspace");
const { mkdirSync } = await import("node:fs");
mkdirSync(workspaceDir, { recursive: true });

const webuiSecret = "w".repeat(48);
const diagSecret = "d".repeat(48);
const reviewerSecret = "r".repeat(48);

const config = {
  ...loadConfig({
    KONTROL_HOST: "127.0.0.1",
    KONTROL_PORT: "0",
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_STATE_DIR: stateDir,
    KONTROL_ALLOWED_ROOTS: workspaceDir,
    KONTROL_POLICY_MODE: "allow",
    KONTROL_ACP_ENABLED: "true",
    KONTROL_ACP_REVIEWER_SECRET: reviewerSecret,
    KONTROL_ACP_AGENT_SECRET: "a".repeat(48),
    KONTROL_ACP_ADAPTER_SECRET: "b".repeat(48),
    KONTROL_WEBUI_REVIEWER_SECRET: webuiSecret,
    KONTROL_WEBUI_BROWSER_PROFILE_ID: "default-reviewer",
    KONTROL_DIAGNOSTICS_SECRET: diagSecret,
  }),
  expectedBuildId: "testbuild01234567",
};

const instance = createServer(config);
const server = instance.app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => server.once("listening", resolve));
const address = server.address();
assert.ok(address && typeof address === "object");
const baseUrl = `http://127.0.0.1:${address.port}`;

async function readWebUiReadyz() {
  const res = await fetch(`${baseUrl}/internal/webui-readyz`, {
    headers: { "x-kontrol-webui-reviewer-token": webuiSecret },
  });
  return { status: res.status, body: await res.json() as any };
}

async function mcpPost(headers: Record<string, string>, body: unknown) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any;
  if (text.trim().startsWith("event:") || text.includes("\ndata:")) {
    const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
    parsed = dataLine ? JSON.parse(dataLine.slice(5).trim()) : undefined;
  } else if (text.trim()) {
    parsed = JSON.parse(text);
  }
  return { status: res.status, sessionId: res.headers.get("mcp-session-id") ?? undefined, body: parsed };
}

try {
  // 1. Before any webui_reviewer_token session discovers tools/list: assurance is `unknown`.
  const initial = await readWebUiReadyz();
  assert.equal(initial.body.toolSurfaceAssurance, "unknown");
  assert.equal(initial.body.signals.toolCatalogDiscovered, false);
  assert.equal(initial.body.signals.toolCatalogAccepted, false);

  // 2. Authenticate a standards-only WebUI MCP client (like OpenAI Secure MCP Tunnel):
  //    initialize + notifications/initialized + tools/list (NO custom catalog-ack extension!).
  const init1 = await mcpPost(
    { "x-kontrol-webui-reviewer-token": webuiSecret },
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "openai-tunnel-client", version: "0.0.10" },
      },
    },
  );
  assert.equal(init1.status, 200);
  assert.ok(init1.sessionId, "stateful MCP session should return mcp-session-id");

  await mcpPost(
    { "x-kontrol-webui-reviewer-token": webuiSecret, "mcp-session-id": init1.sessionId! },
    { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
  );

  const list1 = await mcpPost(
    { "x-kontrol-webui-reviewer-token": webuiSecret, "mcp-session-id": init1.sessionId! },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  );
  assert.equal(list1.status, 200);
  const catalogFp = fingerprintToolCatalog(list1.body?.result);
  assert.ok(catalogFp && catalogFp.toolCount > 0, "tools/list must return narrow WebUI automation catalog");

  // Must be recorded as `discovered_current`, NEVER `accepted`!
  const afterDiscovery = await readWebUiReadyz();
  assert.equal(afterDiscovery.body.toolSurfaceAssurance, "discovered_current");
  assert.equal(afterDiscovery.body.signals.toolCatalogDiscovered, true);
  assert.equal(
    afterDiscovery.body.signals.toolCatalogAccepted,
    false,
    "standards-compatible tools/list MUST NEVER be reported as toolCatalogAccepted=true",
  );
  assert.equal(
    (afterDiscovery.body.failures as string[]).some((f) => f.includes("tool catalog")),
    false,
    "discovered_current must satisfy the /internal/webui-readyz tool catalog gate",
  );

  // Diagnostics must keep toolCatalogHandshake.status === "pending" (never inferred accepted!)
  // while reporting toolCatalogDiscovery.status === "discovered_current".
  const diagRes = await fetch(`${baseUrl}/diagnostics`, {
    headers: { "x-kontrol-diagnostics": diagSecret },
  });
  const diag = await diagRes.json() as any;
  const webuiDiagSession = (diag.mcpSessionMetrics?.sessions ?? []).find(
    (s: any) => s.authSource === "webui_reviewer_token",
  );
  assert.ok(webuiDiagSession, "diagnostics should include the webui_reviewer_token session");
  assert.equal(webuiDiagSession.toolCatalogHandshake?.status, "pending", "handshake must remain pending without explicit ack");
  assert.equal(webuiDiagSession.toolCatalogDiscovery?.status, "discovered_current");
  assert.equal(webuiDiagSession.toolCatalogDiscovery?.serverCatalogSha256, catalogFp.sha256);

  // 3. A current real `webui_round_trip` receipt upgrades `discovered_current` -> `qualified`
  //    while STILL keeping `toolCatalogAccepted: false` (since no explicit catalog-ack was sent).
  const db = openDatabase(stateDir);
  try {
    const store = new RuntimeQualificationReceiptStore(db.db);
    store.record({
      kind: "webui_round_trip",
      buildId: afterDiscovery.body.buildId,
      serverVersion: readMcpToolSurface().version,
      toolSurfaceVersion: afterDiscovery.body.toolSurfaceVersion,
      subjectFingerprint: afterDiscovery.body.webuiSubjectFingerprint,
      status: "passed",
      evidence: {
        authenticatedSettlement: true,
        protocols: {
          "kontrol.webui-agent-message.v1": { settled: true },
          "kontrol.review-browser-prompt.v1": { settled: true },
          "kontrol.webui-supervisor-decision.v1": { settled: true },
        },
      },
    });
  } finally {
    db.close();
  }
  const afterReceipt = await readWebUiReadyz();
  assert.equal(afterReceipt.body.toolSurfaceAssurance, "qualified");
  assert.equal(afterReceipt.body.signals.toolCatalogDiscovered, true);
  assert.equal(
    afterReceipt.body.signals.toolCatalogAccepted,
    false,
    "receipt upgrades assurance to qualified without faking explicit catalog-ack acceptance",
  );

  // 4. Explicit catalog-ack extension handshake with WRONG fingerprint -> `incompatible`
  //    (explicit handshake mismatches MUST ALWAYS override discovery and receipt!).
  const init2 = await mcpPost(
    { "x-kontrol-webui-reviewer-token": webuiSecret },
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: { extensions: { [TOOL_CATALOG_ACK_CAPABILITY]: { contractVersion: 1 } } },
        clientInfo: { name: "ack-capable-host", version: "1.0.0" },
      },
    },
  );
  await mcpPost(
    { "x-kontrol-webui-reviewer-token": webuiSecret, "mcp-session-id": init2.sessionId! },
    { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
  );
  await mcpPost(
    { "x-kontrol-webui-reviewer-token": webuiSecret, "mcp-session-id": init2.sessionId! },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  );
  await mcpPost(
    { "x-kontrol-webui-reviewer-token": webuiSecret, "mcp-session-id": init2.sessionId! },
    {
      jsonrpc: "2.0",
      method: TOOL_CATALOG_ACK_METHOD,
      params: {
        contractVersion: 1,
        serverVersion: readMcpToolSurface().version,
        hostCatalogSha256: "0".repeat(64),
        hostToolCount: catalogFp.toolCount,
      },
    },
  );
  const afterMismatch = await readWebUiReadyz();
  assert.equal(afterMismatch.body.toolSurfaceAssurance, "incompatible");
  assert.equal(afterMismatch.body.signals.toolCatalogDiscovered, false);
  assert.equal(afterMismatch.body.signals.toolCatalogAccepted, false);

  // 5. Explicit valid catalog-ack handshake on that session clears mismatch -> `qualified` + `toolCatalogAccepted: true`.
  await mcpPost(
    { "x-kontrol-webui-reviewer-token": webuiSecret, "mcp-session-id": init2.sessionId! },
    {
      jsonrpc: "2.0",
      method: TOOL_CATALOG_ACK_METHOD,
      params: {
        contractVersion: 1,
        serverVersion: readMcpToolSurface().version,
        hostCatalogSha256: catalogFp.sha256,
        hostToolCount: catalogFp.toolCount,
      },
    },
  );
  const afterValidAck = await readWebUiReadyz();
  assert.equal(afterValidAck.body.toolSurfaceAssurance, "qualified");
  assert.equal(afterValidAck.body.signals.toolCatalogDiscovered, true);
  assert.equal(afterValidAck.body.signals.toolCatalogAccepted, true);
  assert.equal(afterValidAck.body.signals.toolCatalogDiscoverySource, "live_session");

  // 6. Restart survival: a fresh server instance booted on the SAME stateDir and
  //    SAME buildId recovers `discovered_current` (upgraded to `qualified` by the
  //    recorded chatgpt receipt) from durable discovery without needing a new live
  //    tools/list call, while keeping `toolCatalogAccepted: false`, leaving Gemini
  //    at `unknown`, and invalidating back to `unknown` on a different buildId.
  const sameBuildInstance = createServer({ ...config, expectedBuildId: "testbuild01234567" });
  const sameBuildServer = sameBuildInstance.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => sameBuildServer.once("listening", resolve));
  try {
    const addr2 = sameBuildServer.address();
    assert.ok(addr2 && typeof addr2 === "object");
    const base2 = `http://127.0.0.1:${addr2.port}`;
    const chatgptRestart = await fetch(`${base2}/internal/webui-readyz?provider=chatgpt`, {
      headers: { "x-kontrol-webui-reviewer-token": webuiSecret },
    }).then((r) => r.json() as Promise<any>);
    assert.equal(chatgptRestart.signals.toolCatalogDiscovered, true, "same-build restart must recover durable catalog discovery");
    assert.equal(chatgptRestart.signals.toolCatalogDiscoverySource, "durable_record");
    assert.equal(chatgptRestart.signals.toolCatalogAccepted, false, "durable discovery never claims explicit catalog-ack");
    assert.equal(chatgptRestart.toolSurfaceAssurance, "qualified", "durable discovery + matching chatgpt receipt stays qualified");

    const geminiRestart = await fetch(`${base2}/internal/webui-readyz?provider=gemini`, {
      headers: { "x-kontrol-webui-reviewer-token": webuiSecret },
    }).then((r) => r.json() as Promise<any>);
    assert.equal(geminiRestart.toolSurfaceAssurance, "unknown", "chatgpt durable discovery must never qualify gemini");
    assert.equal(geminiRestart.signals.toolCatalogDiscovered, false);
  } finally {
    await sameBuildInstance.drain();
    await new Promise<void>((resolve) => sameBuildServer.close(() => resolve()));
  }

  const newBuildInstance = createServer({ ...config, expectedBuildId: "differentbuild999" });
  const newBuildServer = newBuildInstance.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => newBuildServer.once("listening", resolve));
  try {
    const addr3 = newBuildServer.address();
    assert.ok(addr3 && typeof addr3 === "object");
    const base3 = `http://127.0.0.1:${addr3.port}`;
    const afterUpgrade = await fetch(`${base3}/internal/webui-readyz?provider=chatgpt`, {
      headers: { "x-kontrol-webui-reviewer-token": webuiSecret },
    }).then((r) => r.json() as Promise<any>);
    assert.equal(afterUpgrade.toolSurfaceAssurance, "unknown", "different buildId must invalidate prior durable catalog discovery");
    assert.equal(afterUpgrade.signals.toolCatalogDiscovered, false);
    assert.equal(afterUpgrade.signals.toolCatalogDiscoverySource, "none");
  } finally {
    await newBuildInstance.drain();
    await new Promise<void>((resolve) => newBuildServer.close(() => resolve()));
  }
} finally {
  await instance.close().catch(() => undefined);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
}
console.log("webui-catalog-discovery.test.ts: all assertions passed");
