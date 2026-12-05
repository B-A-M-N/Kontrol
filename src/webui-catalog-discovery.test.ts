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

const instance = createServer(config, {
  // Test isolation: resolveDeploymentContext() would inherit ambient
  // KONTROL_ARTIFACT_PATH (any qualification-deployment session), mounting
  // that release's build ID for BOTH instances and defeating the
  // different-build invalidation fixture below. Pin an empty context so the
  // mounted build ID comes from the fixture's expectedBuildId only.
  artifactPath: undefined,
});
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
  const sameBuildInstance = createServer({ ...config, expectedBuildId: "testbuild01234567" }, { artifactPath: undefined });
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

  const newBuildInstance = createServer({ ...config, expectedBuildId: "differentbuild999" }, { artifactPath: undefined });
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

  // 7. Exact browserProfileId matching + independent per-provider files (no overwrite/clobber):
  {
    const { createDurableWebUiCatalogStore } = await import("./qualification/webui-catalog-store.js");
    const { existsSync } = await import("node:fs");
    const storeDir = join(root, "durable-profile-check");
    const durable = createDurableWebUiCatalogStore(storeDir);
    const nowMs = Date.now();
    const observedAt = new Date(nowMs).toISOString();

    // Entry recorded WITHOUT browserProfileId MUST NOT match when caller expects a specific profile!
    durable.record({
      provider: "chatgpt",
      buildId: "build-exact-1",
      toolSurfaceVersion: "1.0.0",
      serverCatalogSha256: "a".repeat(64),
      toolCount: 6,
      requiredProtocolToolsPresent: true,
      authenticatedPrincipalId: "webui-reviewer",
      observedAt,
      observedAtMs: nowMs,
    });
    assert.equal(
      durable.getMatching({
        provider: "chatgpt",
        buildId: "build-exact-1",
        toolSurfaceVersion: "1.0.0",
        authenticatedPrincipalId: "webui-reviewer",
        browserProfileId: "default-reviewer",
        nowMs,
      }),
      undefined,
      "durable catalog record without browserProfileId must NOT match when caller expects default-reviewer",
    );

    // Record exact browserProfileId for chatgpt AND independently record gemini:
    // separate atomic per-provider files prevent concurrent provider writes from clobbering each other.
    durable.record({
      provider: "chatgpt",
      buildId: "build-exact-1",
      toolSurfaceVersion: "1.0.0",
      serverCatalogSha256: "a".repeat(64),
      toolCount: 6,
      requiredProtocolToolsPresent: true,
      authenticatedPrincipalId: "webui-reviewer",
      browserProfileId: "default-reviewer",
      observedAt,
      observedAtMs: nowMs,
    });
    durable.record({
      provider: "gemini",
      buildId: "build-exact-1",
      toolSurfaceVersion: "1.0.0",
      serverCatalogSha256: "b".repeat(64),
      toolCount: 6,
      requiredProtocolToolsPresent: true,
      authenticatedPrincipalId: "webui-reviewer",
      browserProfileId: "default-reviewer",
      observedAt,
      observedAtMs: nowMs,
    });
    assert.ok(existsSync(durable.providerFilePath("chatgpt")), "chatgpt must persist in its own provider file");
    assert.ok(existsSync(durable.providerFilePath("gemini")), "gemini must persist in its own provider file");
    assert.notEqual(durable.providerFilePath("chatgpt"), durable.providerFilePath("gemini"));
    assert.ok(
      durable.getMatching({
        provider: "chatgpt",
        buildId: "build-exact-1",
        toolSurfaceVersion: "1.0.0",
        authenticatedPrincipalId: "webui-reviewer",
        browserProfileId: "default-reviewer",
        nowMs,
      }),
      "exact browserProfileId matches chatgpt",
    );
    assert.equal(
      durable.getMatching({
        provider: "chatgpt",
        buildId: "build-exact-1",
        toolSurfaceVersion: "1.0.0",
        authenticatedPrincipalId: "webui-reviewer",
        browserProfileId: "other-reviewer",
        nowMs,
      }),
      undefined,
      "mismatched browserProfileId must be rejected",
    );
    assert.ok(
      durable.getMatching({
        provider: "gemini",
        buildId: "build-exact-1",
        toolSurfaceVersion: "1.0.0",
        authenticatedPrincipalId: "webui-reviewer",
        browserProfileId: "default-reviewer",
        nowMs,
      }),
      "gemini record must remain intact after chatgpt write",
    );
  }

  // 8. WebUI readiness visibility for `uncertain` and `verification_pending` Project bindings
  //    (scoped by provider and optional workspaceSessionId):
  {
    const { createWebUiProjectBindingStore } = await import("./webui-projects/store.js");
    const dbReady = openDatabase(stateDir);
    try {
      const now = new Date().toISOString();
      dbReady.sqlite.prepare(
        "insert into workspace_projects (id, canonical_root, created_at, last_used_at) values (?, ?, ?, ?)",
      ).run("wproj_ready_1", workspaceDir, now, now);
      dbReady.sqlite.prepare(
        "insert into workspace_projects (id, canonical_root, created_at, last_used_at) values (?, ?, ?, ?)",
      ).run("wproj_ready_2", join(root, "workspace-2"), now, now);
      dbReady.sqlite.prepare(
        "insert into workspace_sessions (id, project_id, root, status, mode, managed, created_at, last_used_at) values (?, ?, ?, 'active', 'checkout', 'false', ?, ?)",
      ).run("wsess_ready_1", "wproj_ready_1", workspaceDir, now, now);
      dbReady.sqlite.prepare(
        "insert into workspace_sessions (id, project_id, root, status, mode, managed, created_at, last_used_at) values (?, ?, ?, 'active', 'checkout', 'false', ?, ?)",
      ).run("wsess_ready_2", "wproj_ready_2", join(root, "workspace-2"), now, now);
      dbReady.sqlite.prepare(
        "insert or ignore into review_browser_profiles (id, owner_principal_id, browser_engine, mode, status, auth_state, auth_revision, generation, created_at, updated_at) values ('default-reviewer', 'owner-1', 'chromium', 'headed', 'ready', 'authenticated', 1, 1, ?, ?)",
      ).run(now, now);

      const store = createWebUiProjectBindingStore(dbReady);
      // Seed a verification_pending ChatGPT binding on wproj_ready_1
      const pendingBinding = store.reserveVerificationPending({
        workspaceProjectId: "wproj_ready_1",
        browserProfileId: "default-reviewer",
        provider: "chatgpt",
        webuiProjectKey: "g-p-pending-1",
        webuiProjectUrl: "https://chatgpt.com/g/g-p-pending-1/project",
        contextPolicyVersion: 1,
        contextPolicySha256: "c".repeat(64),
        memoryMode: "project_only",
        contextIsolationAssurance: "verified",
        sharingStatus: "private",
      });
      assert.equal(pendingBinding.status, "verification_pending");

      const chatgptPendingRes = await fetch(`${baseUrl}/internal/webui-readyz?provider=chatgpt&workspaceSessionId=wsess_ready_1`, {
        headers: { "x-kontrol-webui-reviewer-token": webuiSecret },
      }).then((r) => r.json() as Promise<any>);
      assert.equal(
        chatgptPendingRes.signals.noUnresolvedProjectBindingState,
        false,
        "verification_pending ChatGPT binding MUST fail readiness for chatgpt/wsess_ready_1",
      );
      assert.ok(
        (chatgptPendingRes.failures as string[]).some((f) => f.includes("verification_pending")),
        `expected verification_pending failure detail, got ${JSON.stringify(chatgptPendingRes.failures)}`,
      );

      // Unrelated workspace project (wsess_ready_2) and unrelated provider (gemini) must NOT be polluted:
      const chatgptOtherWsRes = await fetch(`${baseUrl}/internal/webui-readyz?provider=chatgpt&workspaceSessionId=wsess_ready_2`, {
        headers: { "x-kontrol-webui-reviewer-token": webuiSecret },
      }).then((r) => r.json() as Promise<any>);
      assert.equal(
        chatgptOtherWsRes.signals.noUnresolvedProjectBindingState,
        true,
        "unrelated workspaceSessionId must not fail because of wproj_ready_1's verification_pending binding",
      );

      const geminiPendingRes = await fetch(`${baseUrl}/internal/webui-readyz?provider=gemini&workspaceSessionId=wsess_ready_1`, {
        headers: { "x-kontrol-webui-reviewer-token": webuiSecret },
      }).then((r) => r.json() as Promise<any>);
      assert.equal(
        geminiPendingRes.signals.noUnresolvedProjectBindingState,
        true,
        "chatgpt verification_pending binding must not fail gemini readiness",
      );

      // Transition to `uncertain` -> must also fail readiness!
      store.markUncertain(pendingBinding.id, "Remote create outcome unknown");
      const chatgptUncertainRes = await fetch(`${baseUrl}/internal/webui-readyz?provider=chatgpt`, {
        headers: { "x-kontrol-webui-reviewer-token": webuiSecret },
      }).then((r) => r.json() as Promise<any>);
      assert.equal(
        chatgptUncertainRes.signals.noUnresolvedProjectBindingState,
        false,
        "uncertain ChatGPT binding MUST fail readiness for provider=chatgpt",
      );
      assert.ok(
        (chatgptUncertainRes.failures as string[]).some((f) => f.includes("uncertain")),
        `expected uncertain failure detail, got ${JSON.stringify(chatgptUncertainRes.failures)}`,
      );

      // 9. Mode-aware WebUI readiness (`?mode=isolated_review` vs `?mode=persistent_project_thread`)
      //    and explicit 5-layer readiness breakdown:
      const geminiIsolated = await fetch(`${baseUrl}/internal/webui-readyz?provider=gemini&mode=isolated_review`, {
        headers: { "x-kontrol-webui-reviewer-token": webuiSecret },
      }).then((r) => r.json() as Promise<any>);
      assert.equal(geminiIsolated.mode, "isolated_review");
      assert.ok(geminiIsolated.readinessLayers, "readinessLayers must be present");
      assert.equal(geminiIsolated.signals.projectPolicyRequired, false, "isolated_review does not require Project policy");
      assert.equal(geminiIsolated.readinessLayers.projectPolicyReady, true, "isolated_review does not fail projectPolicyReady");
      assert.ok(
        !(geminiIsolated.failures as string[]).some((f) => /project policy|project policy adapter/i.test(f)),
        `isolated_review must not fail on Project policy/adapter, got ${JSON.stringify(geminiIsolated.failures)}`,
      );

      const geminiPersistent = await fetch(`${baseUrl}/internal/webui-readyz?provider=gemini&mode=persistent_project_thread`, {
        headers: { "x-kontrol-webui-reviewer-token": webuiSecret },
      }).then((r) => r.json() as Promise<any>);
      assert.equal(geminiPersistent.mode, "persistent_project_thread");
      assert.equal(geminiPersistent.readinessLayers.projectPolicyReady, false, "Gemini persistent_project_thread must fail projectPolicyReady");
      assert.ok(
        (geminiPersistent.failures as string[]).some((f) => /project policy|does not support/i.test(f)),
        `expected provider project-policy failure for gemini persistent_project_thread, got ${JSON.stringify(geminiPersistent.failures)}`,
      );

      // 10. Settlement-mode-aware readiness (`?settlementMode=delivery_scoped_client` vs `reviewer_only`):
      //     `webui_reviewer_token` discovery for `reviewer_only` must NEVER silently qualify
      //     `delivery_scoped_client` readiness.
      const clientReadyBefore = await fetch(`${baseUrl}/internal/webui-readyz?provider=chatgpt&settlementMode=delivery_scoped_client`, {
        headers: { "x-kontrol-webui-reviewer-token": webuiSecret },
      }).then((r) => r.json() as Promise<any>);
      assert.equal(clientReadyBefore.settlementMode, "delivery_scoped_client");
      assert.ok(clientReadyBefore.catalogAssurance, "catalogAssurance breakdown must be present");
      assert.equal(clientReadyBefore.catalogAssurance.settlementMode, "delivery_scoped_client");
      assert.equal(clientReadyBefore.catalogAssurance.catalogDiscovered, false, "reviewer_only discovery must not bleed into delivery_scoped_client");
      assert.equal(clientReadyBefore.catalogAssurance.protocolRoundTripQualified, false);

      // 11. Partitioned catalog storage + multi-connector disambiguation + protocol compatibility
      //     + unsigned header spoofing resistance (P0 #4 & P1 #5):
      {
        const { createWebUiToolSurfaceAuthority } = await import("./webui/tool-surface-authority.js");
        const { readMcpServerVersion } = await import("./mcp/tool-logging.js");
        const { authenticatedConnection } = await import("./server/session-authority.js");
        const partDir = join(root, "partitioned-connectors");
        const partServerVersion = readMcpServerVersion();
        const nowMs = Date.now();
        const observedAt = new Date(nowMs).toISOString();

        const auth1 = createWebUiToolSurfaceAuthority({
          stateDir: partDir,
          effectiveBuildId: "build-part-1",
          webuiBrowserProfileId: "default-reviewer",
          getMcpSessions: () => [],
          hasCurrentWebUiRoundTripReceipt: () => false,
        });

        // Two distinct ChatGPT connectors under delivery_scoped_client:
        auth1.recordModernCatalogEvent({
          kind: "discovered_current",
          provider: "chatgpt",
          settlementMode: "delivery_scoped_client",
          authenticatedPrincipalId: "oauth-client:connector-a",
          connectorIdentity: "oauth-client:connector-a",
          serverVersion: partServerVersion,
          serverCatalogSha256: "a".repeat(64),
          toolCount: 12,
          requiredProtocolToolsPresent: true,
          supportedProtocols: [
            "kontrol.review-browser-prompt.v1",
            "kontrol.webui-agent-message.v1",
            "kontrol.webui-supervisor-decision.v1",
          ],
          observedAt,
          observedAtMs: nowMs,
        });
        auth1.recordModernCatalogEvent({
          kind: "discovered_current",
          provider: "chatgpt",
          settlementMode: "delivery_scoped_client",
          authenticatedPrincipalId: "oauth-client:connector-b",
          connectorIdentity: "oauth-client:connector-b",
          serverVersion: partServerVersion,
          serverCatalogSha256: "b".repeat(64),
          toolCount: 8,
          requiredProtocolToolsPresent: true,
          // Connector B lacks supervisor decision tools!
          supportedProtocols: [
            "kontrol.review-browser-prompt.v1",
            "kontrol.webui-agent-message.v1",
          ],
          observedAt,
          observedAtMs: nowMs,
        });

        // Unconstrained query across two distinct delivery_scoped_client connectors MUST fail closed!
        const ambiguous = auth1.inspectStatus("chatgpt", {
          settlementMode: "delivery_scoped_client",
        });
        assert.equal(ambiguous.assurance, "unknown", "multiple distinct delivery_scoped_client connectors without explicit identity must fail closed");

        // Exact connector A supports supervisor decisions:
        const connASup = auth1.inspectStatus("chatgpt", {
          settlementMode: "delivery_scoped_client",
          authenticatedPrincipalId: "oauth-client:connector-a",
          connectorIdentity: "oauth-client:connector-a",
          requiredProtocolSet: ["kontrol.webui-supervisor-decision.v1"],
        });
        assert.equal(connASup.assurance, "discovered_current", "connector A must satisfy supervisor protocol");

        // Exact connector B satisfies review prompt, but is INCOMPATIBLE for supervisor decisions:
        const connBReview = auth1.inspectStatus("chatgpt", {
          settlementMode: "delivery_scoped_client",
          authenticatedPrincipalId: "oauth-client:connector-b",
          connectorIdentity: "oauth-client:connector-b",
          requiredProtocolSet: ["kontrol.review-browser-prompt.v1"],
        });
        assert.equal(connBReview.assurance, "discovered_current", "connector B must satisfy review prompt protocol");
        const connBSup = auth1.inspectStatus("chatgpt", {
          settlementMode: "delivery_scoped_client",
          authenticatedPrincipalId: "oauth-client:connector-b",
          connectorIdentity: "oauth-client:connector-b",
          requiredProtocolSet: ["kontrol.webui-supervisor-decision.v1"],
        });
        assert.equal(connBSup.assurance, "incompatible", "connector B missing supervisor tools MUST report incompatible for supervisor protocol");

        // Rejecting connector B's handshake must NOT poison connector A:
        auth1.recordModernCatalogEvent({
          kind: "handshake_rejected",
          provider: "chatgpt",
          settlementMode: "delivery_scoped_client",
          authenticatedPrincipalId: "oauth-client:connector-b",
          connectorIdentity: "oauth-client:connector-b",
          serverVersion: partServerVersion,
          observedAt,
          observedAtMs: nowMs + 10,
        });
        assert.equal(
          auth1.inspectStatus("chatgpt", {
            settlementMode: "delivery_scoped_client",
            authenticatedPrincipalId: "oauth-client:connector-b",
            connectorIdentity: "oauth-client:connector-b",
          }).assurance,
          "incompatible",
          "connector B handshake rejection marks connector B incompatible",
        );
        assert.equal(
          auth1.inspectStatus("chatgpt", {
            settlementMode: "delivery_scoped_client",
            authenticatedPrincipalId: "oauth-client:connector-a",
            connectorIdentity: "oauth-client:connector-a",
          }).assurance,
          "discovered_current",
          "connector B handshake rejection MUST NOT affect connector A",
        );

        // Restart persistence: fresh authority instance recovers BOTH partitioned connectors independently!
        const authAfterRestart = createWebUiToolSurfaceAuthority({
          stateDir: partDir,
          effectiveBuildId: "build-part-1",
          webuiBrowserProfileId: "default-reviewer",
          getMcpSessions: () => [],
          hasCurrentWebUiRoundTripReceipt: () => false,
        });
        assert.equal(
          authAfterRestart.inspectStatus("chatgpt", {
            settlementMode: "delivery_scoped_client",
            authenticatedPrincipalId: "oauth-client:connector-a",
            connectorIdentity: "oauth-client:connector-a",
            requiredProtocolSet: ["kontrol.webui-supervisor-decision.v1"],
          }).assurance,
          "discovered_current",
          "connector A durable record must survive restart independently",
        );
        assert.equal(
          authAfterRestart.inspectStatus("chatgpt", {
            settlementMode: "delivery_scoped_client",
            authenticatedPrincipalId: "oauth-client:connector-b",
            connectorIdentity: "oauth-client:connector-b",
            requiredProtocolSet: ["kontrol.webui-supervisor-decision.v1"],
          }).assurance,
          "incompatible",
          "connector B durable supportedProtocols must enforce protocol incompatibility after restart",
        );

        // Security check: generic authenticated `client` cannot spoof connectorIdentity via unsigned header!
        const fakeClientReq = {
          header: (name: string) => {
            const lower = name.toLowerCase();
            if (lower === "x-kontrol-connector-id") return "spoofed-connector-id";
            if (lower === "user-agent") return "openai-mcp/1.0";
            return undefined;
          },
          auth: {
            token: "tok_test",
            clientId: "real-oauth-client",
            scopes: ["mcp:tools"],
          },
        } as any;
        const connResult = authenticatedConnection(fakeClientReq, {
          config: {
            ...config,
            oauth: { ...config.oauth, enabled: true },
          },
          oauthEnabled: () => true,
        } as any);
        assert.equal(connResult.context.authenticatedRole, "client");
        assert.equal(
          connResult.context.connectorIdentity,
          connResult.context.authenticatedPrincipalId,
          "generic client connectorIdentity MUST be derived from server-authenticated principal, never spoofed header",
        );
        assert.notEqual(connResult.context.connectorIdentity, "spoofed-connector-id");
      }
    } finally {
      dbReady.close();
    }
  }
} finally {
  await instance.close().catch(() => undefined);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
}
console.log("webui-catalog-discovery.test.ts: all assertions passed");
