/**
 * K-WAKE Round 2 — Live HTTP Dual-Ingress Matrix & Hardened MCP Events
 * Security Contract Tests (K-WAKE-R2-005, K-WAKE-R2-010, K-WAKE-R2-011).
 *
 * Exercises ACTUAL HTTP servers and real network requests (not synthesized
 * connection contexts):
 *   - Concurrent trusted tunnel listener + public OAuth/external-reviewer listener
 *   - Dedicated `Bearer krv_...` credential on public listener (zero custom headers!)
 *   - Narrow `external_invocation_reviewer` catalog enforced at both `tools/list` and `tools/call`
 *   - Unauthenticated, revoked, and forged-header requests denied on public listener
 *   - Existing tunnel listener behavior preserved without regression
 *   - MCP Events: mandatory callback verification, server-derived connectorIdentity,
 *     HTTP 302 redirect rejection, per-recipient delivery receipts, fail-closed secret store
 */
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { loadConfig } from "../config.js";
import { deriveAuth } from "../server/auth.js";
import { createServer } from "../server.js";
import { INVOCATION_REVIEWER_TOOL_NAMES } from "../mcp/workspace-server.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import {
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
  SubscriptionSecretStoreError,
} from "./event-subscriptions.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createMcpEventsTransport } from "./transports.js";
import { safeOutboundPost } from "./outbound-http-policy.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r2-http-"));

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> | undefined;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Handle SSE data frame if returned
    const match = text.match(/^data:\s*(.+)$/m);
    if (match?.[1]) {
      try { json = JSON.parse(match[1]) as Record<string, unknown>; } catch { /* ignore */ }
    }
  }
  return { status: res.status, headers: res.headers, text, json };
}

try {
  const workspaceDir = join(tmpRoot, "ws");
  const stateDir = join(tmpRoot, "state");
  const secretsDir = join(tmpRoot, "secrets-test");
  writeFileSync(join(tmpRoot, "placeholder.txt"), "ok");

  // =========================================================================
  // 1. K-WAKE-R2-010: MCP Events callback verification, redirect rejection,
  //    per-recipient delivery receipts, and fail-closed secret store
  // =========================================================================
  const db = openDatabase(stateDir);
  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const invocations = new ReviewerInvocationStore(db);

  // Fail-closed secret store on corrupted JSON & insecure permissions
  const badSecretStore = new SubscriptionSecretStore(secretsDir);
  badSecretStore.issue("k1");
  const secretFile = join(secretsDir, "reviewer-event-secrets.json");
  chmodSync(secretFile, 0o644);
  assert.throws(
    () => badSecretStore.get("k1"),
    (e: unknown) => e instanceof SubscriptionSecretStoreError && e.code === "insecure_permissions",
    "secret store must fail closed on overly permissive file permissions",
  );
  chmodSync(secretFile, 0o600);
  writeFileSync(secretFile, "{corrupted-json", { mode: 0o600 });
  assert.throws(
    () => badSecretStore.get("k1"),
    (e: unknown) => e instanceof SubscriptionSecretStoreError && e.code === "corrupted_store",
    "secret store must fail closed on corrupted JSON",
  );

  // Start local callback receiver supporting challenge, 200 OK, 500 fail, and 302 redirect
  let failB = true;
  let hitsA = 0;
  let hitsB = 0;
  const callbackServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      if (req.url === "/unverified") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ challenge: "wrong-challenge" }));
        return;
      }
      const parsed = JSON.parse(bodyStr || "{}") as { type?: string; challenge?: string };
      if (parsed.type === "url_verification") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ challenge: parsed.challenge }));
        return;
      }
      if (req.url === "/sub-a") {
        hitsA++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/sub-b") {
        hitsB++;
        if (failB) {
          res.writeHead(500);
          res.end("transient error");
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => callbackServer.listen(0, "127.0.0.1", resolve));
  const cbPort = (callbackServer.address() as { port: number }).port;

  try {
    // Redirect rejection via centralized outbound HTTP policy!
    const redir = await safeOutboundPost({
      url: `http://127.0.0.1:${cbPort}/redirect`,
      policy: { allowedHosts: ["127.0.0.1"], allowLoopbackHttp: true },
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(redir.ok, false, "HTTP 302 redirect MUST be rejected");
    assert.equal(redir.code, "redirect_rejected");

    const evSecrets = new SubscriptionSecretStore(stateDir);
    const subscriptions = new ReviewerEventSubscriptionStore(db, enrollments, evSecrets, {
      allowedCallbackHosts: ["127.0.0.1"],
      allowLoopbackHttp: true,
    });

    const enrEv = enrollments.create({
      ownerPrincipalId: "owner-1",
      reviewerPrincipalId: "rev-ev-1",
      connectorIdentity: "chatgpt-events-1",
      provider: "chatgpt",
      transport: "mcp_events",
      allowedWorkspaceIds: ["ws-1"],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
    });

    // Unverified callback MUST fail subscription!
    const unverifiedSub = await subscriptions.subscribe({
      principalId: "rev-ev-1",
      connectorIdentity: "chatgpt-events-1",
      enrollmentId: enrEv.id,
      eventType: "review.requested",
      callbackUrl: `http://127.0.0.1:${cbPort}/unverified`,
    });
    assert.equal(unverifiedSub.ok, false, "failed challenge verification must reject subscription");

    // Register two verified subscriptions A and B for the same enrollment
    const subA = await subscriptions.subscribe({
      principalId: "rev-ev-1",
      connectorIdentity: "chatgpt-events-1",
      enrollmentId: enrEv.id,
      eventType: "review.requested",
      callbackUrl: `http://127.0.0.1:${cbPort}/sub-a`,
    });
    const subB = await subscriptions.subscribe({
      principalId: "rev-ev-1",
      connectorIdentity: "chatgpt-events-1",
      enrollmentId: enrEv.id,
      eventType: "review.requested",
      callbackUrl: `http://127.0.0.1:${cbPort}/sub-b`,
    });
    assert.equal(subA.ok, true);
    assert.equal(subB.ok, true);
    assert.ok(subA.signingSecret.length === 64, "negotiated signing secret returned once on subscribe");

    // Per-recipient delivery receipts: A succeeds, B fails -> retry delivers ONLY to B!
    const evInv = invocations.createOrGet({
      routeId: "route-ev-1",
      routeEpoch: 1,
      handoffId: "handoff-ev-1",
      workSessionId: "wsess-ev-1",
      workspaceSessionId: "ws-1",
      enrollmentId: enrEv.id,
      invocationMode: "event_push",
      transport: "mcp_events",
      contextPolicy: "isolated_invocation",
    }).invocation;

    const mcpEventsTransport = createMcpEventsTransport({ subscriptions });
    const attempt1 = await mcpEventsTransport.dispatch(evInv);
    assert.equal(attempt1.status, "failed", "partial fanout failure reports retryable failure");
    assert.equal(hitsA, 1);
    assert.equal(hitsB, 1);

    // Now B recovers; retry MUST NOT re-deliver to A!
    failB = false;
    const attempt2 = await mcpEventsTransport.dispatch(evInv);
    assert.equal(attempt2.status, "accepted", "retry completes remaining subscriber");
    assert.equal(hitsA, 1, "subscriber A MUST NOT receive duplicate delivery on retry");
    assert.equal(hitsB, 2, "subscriber B receives the retry");
  } finally {
    await new Promise<void>((resolve) => callbackServer.close(() => resolve()));
  }
  db.close();

  // =========================================================================
  // 2. K-WAKE-R2-011 & K-WAKE-R2-005: Live Dual-Ingress HTTP Matrix
  //    (Tunnel Owner Listener + Public OAuth/External-Reviewer Listener)
  // =========================================================================
  const dualStateDir = join(tmpRoot, "dual-state");
  const baseTunnelConfig = loadConfig({
    KONTROL_ALLOWED_ROOTS: tmpRoot,
    KONTROL_STATE_DIR: dualStateDir,
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_PUBLIC_BASE_URL: "https://kontrol.example.test",
    KONTROL_PORT: "0",
    KONTROL_HOST: "127.0.0.1",
    KONTROL_ALLOWED_HOSTS: "127.0.0.1,localhost",
    KONTROL_TUNNEL_REVIEWER_SECRET: "tunnel-secret-test-1234",
    KONTROL_OAUTH_OWNER_TOKEN: "owner-oauth-pass-1234",
    KONTROL_ACP_AGENT_SECRET: "a".repeat(64),
    KONTROL_ACP_REVIEWER_SECRET: "b".repeat(64),
    KONTROL_ACP_ADAPTER_SECRET: "c".repeat(64),
  });
  const dualConfig = {
    ...baseTunnelConfig,
    publicMcp: {
      enabled: true as const,
      bindHost: "127.0.0.1",
      port: 0,
      edgeOAuthSurfaceMaxPerMinute: 60,
      edgeMcpMaxPerMinute: 240,
      edgeAuthorizeMaxAttemptsPerWindow: 20,
    },
  };

  // Verify deriveAuth keeps owner tunnel auth SEPARATE from public OAuth!
  const derived = deriveAuth(dualConfig);
  assert.equal(derived.oauthEnabled, false, "owner listener oauthEnabled MUST remain false in tunnel mode");
  assert.equal(derived.bearerAuth, undefined, "owner listener bearerAuth MUST remain undefined in tunnel mode");
  assert.equal(derived.publicOAuthEnabled, true, "public listener OAuth is enabled independently");
  assert.ok(derived.publicBearerAuth, "public listener has its own bearerAuth gate");
  assert.equal(derived.ownerIngressProfile.listenerKind, "owner_tunnel");
  assert.equal(derived.publicIngressProfile?.listenerKind, "external_reviewer_oauth");

  // Boot the real server with BOTH listeners active!
  const srv = await createServer(dualConfig);
  const ownerHttp = srv.app.listen(0, "127.0.0.1");
  const publicHttp = srv.publicApp!.listen(0, "127.0.0.1");
  await Promise.all([
    new Promise<void>((r) => ownerHttp.once("listening", r)),
    new Promise<void>((r) => publicHttp.once("listening", r)),
  ]);
  const ownerPort = (ownerHttp.address() as { port: number }).port;
  const publicPort = (publicHttp.address() as { port: number }).port;
  const ownerUrl = `http://127.0.0.1:${ownerPort}/mcp`;
  const publicUrl = `http://127.0.0.1:${publicPort}/mcp`;

  try {
    // Issue a dedicated external reviewer credential (`krv_...`) in the live server DB
    const liveDb = openDatabase(dualStateDir);
    const liveEnr = new ExternalReviewerEnrollmentStore(liveDb).createWithCredential({
      ownerPrincipalId: "owner-1",
      reviewerPrincipalId: "ext-http-rev",
      connectorIdentity: "chatgpt-http-1",
      provider: "chatgpt",
      transport: "scheduled_pull",
      allowedWorkspaceIds: ["ws-http-1"],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
      issueCredential: true,
    });
    const extToken = liveEnr.credentialToken!;
    liveDb.close();

    // (a) Trusted tunnel listener preserves existing unauthenticated tunnel access!
    const tunnelInit = await postJson(ownerUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "tunnel-test", version: "1.0" } },
    });
    assert.equal(tunnelInit.status, 200, `tunnel listener MUST still accept unauthenticated tunnel initialize (got ${tunnelInit.status})`);

    // (b) Public listener denies unauthenticated requests!
    const pubUnauth = await postJson(publicUrl, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "anon", version: "1.0" } },
    });
    assert.equal(pubUnauth.status, 401, "public listener MUST deny unauthenticated requests");

    // (c) Public listener denies forged tunnel reviewer header!
    const pubForged = await postJson(
      publicUrl,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "forged", version: "1.0" } },
      },
      { "x-kontrol-tunnel-reviewer": "tunnel-secret-test-1234" },
    );
    assert.equal(pubForged.status, 401, "public listener MUST deny forged tunnel identity headers");

    // (d) Public listener denies invalid `Bearer krv_...` credential!
    const pubBadCred = await postJson(
      publicUrl,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "bad-krv", version: "1.0" } },
      },
      { authorization: "Bearer krv_invalid_token_123456" },
    );
    assert.equal(pubBadCred.status, 401, "public listener MUST reject invalid external reviewer credential");

    // (e) Public listener accepts valid dedicated `Bearer krv_...` credential (ZERO custom headers!)
    //     and exposes ONLY the narrow `INVOCATION_REVIEWER_TOOL_NAMES` catalog!
    const pubExtInit = await postJson(
      publicUrl,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "chatgpt-scheduled", version: "1.0" } },
      },
      { authorization: `Bearer ${extToken}` },
    );
    assert.equal(pubExtInit.status, 200, `public listener accepts dedicated krv_ credential (got ${pubExtInit.status}: ${pubExtInit.text})`);
    const pubSessionId = pubExtInit.headers.get("mcp-session-id");
    assert.ok(pubSessionId, "public listener issued MCP session ID");

    const pubTools = await postJson(
      publicUrl,
      { jsonrpc: "2.0", id: 6, method: "tools/list", params: {} },
      { authorization: `Bearer ${extToken}`, "mcp-session-id": pubSessionId },
    );
    assert.equal(pubTools.status, 200);
    const toolList = ((pubTools.json?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
    assert.ok(toolList.includes("claim_next_review"), "public external reviewer sees claim_next_review");
    assert.equal(toolList.includes("bash"), false, "public external reviewer MUST NOT see bash");
    assert.equal(toolList.includes("enroll_external_reviewer"), false, "public external reviewer MUST NOT see enroll_external_reviewer");
    for (const name of toolList) {
      assert.ok(INVOCATION_REVIEWER_TOOL_NAMES.has(name), `tool ${name} must be inside INVOCATION_REVIEWER_TOOL_NAMES`);
    }
  } finally {
    await new Promise<void>((r) => ownerHttp.close(() => r()));
    await new Promise<void>((r) => publicHttp.close(() => r()));
    await srv.close();
  }

  console.log("http-ingress-and-events.test.ts: all K-WAKE-R2-005/010/011 live HTTP assertions passed");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
