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
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { loadConfig } from "../config.js";
import { deriveAuth, resolveMcpResourceUrl } from "../server/auth.js";
import { createServer } from "../server.js";
import { INVOCATION_REVIEWER_TOOL_NAMES } from "../mcp/workspace-server.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import {
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
  SubscriptionSecretStoreError,
} from "./event-subscriptions.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { reconcileEventRecipient } from "./recovery.js";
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
  if (process.platform !== "win32") {
    chmodSync(secretFile, 0o644);
    assert.throws(
      () => badSecretStore.get("k1"),
      (e: unknown) => e instanceof SubscriptionSecretStoreError && e.code === "insecure_permissions",
      "secret store must fail closed on overly permissive file permissions",
    );
    chmodSync(secretFile, 0o600);
  }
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
    db.sqlite.prepare(`
      insert into workspace_sessions (id, root, status, mode, created_at, last_used_at)
      values ('ws-1', '/tmp/ws-1', 'active', 'checkout', datetime('now'), datetime('now'))
      on conflict(id) do nothing
    `).run();
    db.sqlite.prepare(`
      insert into work_sessions (id, workspace_session_id, submitted_by, title, status, created_at, updated_at)
      values ('wsess-ev-1', 'ws-1', 'owner-1', 'MCP Events Test', 'review', datetime('now'), datetime('now'))
      on conflict(id) do nothing
    `).run();
    db.sqlite.prepare(`
      insert into review_routes (id, work_session_id, owner_principal_id, owner_context_id, status, route_epoch, enrollment_id, created_at, updated_at)
      values ('route-ev-1', 'wsess-ev-1', 'owner-1', 'owner-ctx', 'active', 1, ?, datetime('now'), datetime('now'))
      on conflict(id) do update set enrollment_id = excluded.enrollment_id, updated_at = datetime('now')
    `).run(enrEv.id);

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
    // K20-OBS-2.1: Subscriber A accepted, subscriber B returned 500 (uncertain).
    // Wake delivery remains available for authenticated pickup (`accepted` with
    // degraded delivery health), while recipient B's uncertainty is preserved
    // durably without blindly resending.
    assert.equal(attempt1.status, "accepted", "healthy recipient A accepted; wake delivery stays available");
    assert.equal(attempt1.deliverySummary?.deliveryHealth, "degraded");
    assert.equal(attempt1.deliverySummary?.acceptedRecipients, 1);
    assert.equal(attempt1.deliverySummary?.uncertainRecipients, 1);
    assert.equal(hitsA, 1);
    assert.equal(hitsB, 1);
    const attempt1Receipt = await (async () => {
      const rows = db.sqlite.prepare(
        "select state from reviewer_event_deliveries where subscription_id = ? order by rowid desc limit 1",
      ).all(subB.subscription.id) as Array<{ state: string }>;
      return rows[0]?.state;
    })();
    assert.equal(attempt1Receipt, "uncertain", "recipient B's delivery receipt records uncertain, not failed");

    // K20-OBS-2.2: A blind retry without reconciliation MUST NOT resend to A (accepted)
    // AND MUST NOT blindly resend to B (uncertain)!
    failB = false;
    const blindRetry = await mcpEventsTransport.dispatch(evInv);
    assert.equal(blindRetry.status, "accepted");
    assert.equal(hitsA, 1, "subscriber A MUST NOT receive duplicate delivery on retry");
    assert.equal(hitsB, 1, "uncertain subscriber B MUST NOT be blindly resent before reconciliation");

    // K20-OBS-2.7: After recipient B is reconciled as not delivered, retry delivers ONLY to B!
    const curStateB = subscriptions.getRecipientDispatchState(evInv.id, subB.subscription.id, `evt_${evInv.id}_e${evInv.routeEpoch}`)!;
    const reconB = reconcileEventRecipient({
      db,
      stateDir,
      invocationId: evInv.id,
      subscriptionId: subB.subscription.id,
      eventId: `evt_${evInv.id}_e${evInv.routeEpoch}`,
      deliveryId: curStateB.deliveryId,
      expectedRevision: curStateB.revision,
      actorPrincipalId: "rev-ev-1",
      actorKind: "reviewer_installation",
      connectorIdentity: "chatgpt-events-1",
      enrollmentId: enrEv.id,
      action: "confirm_not_delivered",
      note: "Verified 500 occurred before processing.",
    });
    assert.equal(reconB.ok, true);
    const attempt2 = await mcpEventsTransport.dispatch(evInv);
    assert.equal(attempt2.status, "accepted", "retry completes remaining reconciled subscriber");
    assert.equal(attempt2.deliverySummary?.deliveryHealth, "healthy");
    assert.equal(hitsA, 1, "subscriber A MUST NOT receive duplicate delivery on retry");
    assert.equal(hitsB, 2, "subscriber B receives the retry after reconciliation");
  } finally {
    await new Promise<void>((resolve) => callbackServer.close(() => resolve()));
  }
  db.close();

  // =========================================================================
  // 2. K-WAKE-R2-011, K-WAKE-R2-005 & K-WAKE-INGRESS-001..005:
  //    Real `loadConfig()`-driven Dual-Ingress HTTP Matrix
  //    (Tunnel Owner/Supervisor Listener + Public OAuth/External-Reviewer Listener)
  // =========================================================================
  const dualStateDir = join(tmpRoot, "dual-state");
  const webuiSecret = "w".repeat(48);
  const dualConfig = loadConfig({
    KONTROL_ALLOWED_ROOTS: tmpRoot,
    KONTROL_STATE_DIR: dualStateDir,
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_PUBLIC_BASE_URL: "https://kontrol.example.test",
    PORT: "7676",
    HOST: "127.0.0.1",
    KONTROL_PUBLIC_MCP_ENABLED: "1",
    KONTROL_PUBLIC_MCP_BIND_HOST: "127.0.0.1",
    KONTROL_PUBLIC_MCP_PORT: "17678",
    KONTROL_ALLOWED_HOSTS: "127.0.0.1,localhost",
    KONTROL_TUNNEL_REVIEWER_SECRET: "tunnel-secret-test-1234",
    KONTROL_WEBUI_REVIEWER_SECRET: webuiSecret,
    KONTROL_OAUTH_OWNER_TOKEN: "owner-oauth-pass-1234",
    KONTROL_OAUTH_SCOPES: "kontrol,kontrol:external_reviewer",
    KONTROL_OAUTH_ALLOWED_REDIRECT_HOSTS: "chatgpt.com,127.0.0.1",
    KONTROL_ACP_AGENT_SECRET: "a".repeat(64),
    KONTROL_ACP_REVIEWER_SECRET: "b".repeat(64),
    KONTROL_ACP_ADAPTER_SECRET: "c".repeat(64),
  });
  assert.equal(dualConfig.publicMcp?.enabled, true, "loadConfig() must enable publicMcp alongside tunnel mode");
  assert.equal(dualConfig.publicMcp?.port, 17678);
  assert.equal(dualConfig.publicMcp?.bindHost, "127.0.0.1");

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
  const publicBase = `http://127.0.0.1:${publicPort}`;
  const publicUrl = `${publicBase}/mcp`;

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

    // (a) Trusted tunnel listener preserves existing owner tunnel & supervisor WebUI auth!
    const tunnelInit = await postJson(
      ownerUrl,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "tunnel-test", version: "1.0" } },
      },
      { "x-kontrol-tunnel-reviewer": "tunnel-secret-test-1234" },
    );
    assert.equal(tunnelInit.status, 200, `tunnel listener MUST still accept owner tunnel initialize (got ${tunnelInit.status})`);

    const supervisorInit = await postJson(
      ownerUrl,
      {
        jsonrpc: "2.0",
        id: 11,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "supervisor-test", version: "1.0" } },
      },
      { "x-kontrol-webui-reviewer-token": webuiSecret },
    );
    assert.equal(supervisorInit.status, 200, `owner listener MUST preserve supervisor WebUI auth (got ${supervisorInit.status})`);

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

    // (f) K-WAKE-INGRESS-002 & 005: Real OAuth `kontrol:external_reviewer`-only
    //     client (WITHOUT broad "kontrol" scope!):
    //     - Register narrow client via real HTTP POST /register
    //     - Verify client CANNOT authorize broad "kontrol" scope (per-client scope policy!)
    //     - Complete PKCE authorization + token exchange for "kontrol:external_reviewer" ONLY
    //     - Bind enrollment to `oauth-client:<client_id>` in shared canonical SQLite state
    //     - Verify public ingress admits token, resolves enrollment automatically, enforces
    //       narrow catalog on discovery + execution, and enforces immediate revocation!
    const regRes = await fetch(`${publicBase}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Scoped External Reviewer",
        redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: "kontrol:external_reviewer",
      }),
    });
    assert.equal(regRes.status, 201, `OAuth DCR /register must succeed (got ${regRes.status})`);
    const registeredClient = (await regRes.json()) as { client_id: string };
    assert.ok(registeredClient.client_id);

    const codeVerifier = "v".repeat(64);
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const resource = "https://kontrol.example.test/mcp";

    // Attempt to request broad "kontrol" scope with a narrow client -> MUST be rejected!
    const broadAuthRes = await fetch(
      `${publicBase}/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: registeredClient.client_id,
        redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        scope: "kontrol",
        resource,
      }).toString()}`,
      { redirect: "manual" },
    );
    assert.ok(
      broadAuthRes.status >= 400 || (broadAuthRes.status === 302 && (broadAuthRes.headers.get("location") ?? "").includes("error=")),
      `K-WAKE-INGRESS-002: narrow client requesting broad 'kontrol' scope MUST be rejected (got ${broadAuthRes.status})`,
    );

    // Authorize ONLY "kontrol:external_reviewer"
    const narrowAuthRes = await fetch(`${publicBase}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      redirect: "manual",
      body: new URLSearchParams({
        response_type: "code",
        client_id: registeredClient.client_id,
        redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        scope: "kontrol:external_reviewer",
        resource,
        owner_token: "owner-oauth-pass-1234",
      }).toString(),
    });
    assert.equal(narrowAuthRes.status, 302, `OAuth narrow authorize must redirect with code (got ${narrowAuthRes.status})`);
    const redirectLoc = new URL(narrowAuthRes.headers.get("location")!);
    const authCode = redirectLoc.searchParams.get("code");
    assert.ok(authCode, "OAuth authorize must issue authorization code");

    const tokenRes = await fetch(`${publicBase}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        client_id: registeredClient.client_id,
        redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
        code_verifier: codeVerifier,
        resource,
      }).toString(),
    });
    assert.equal(tokenRes.status, 200, `OAuth /token exchange must succeed (got ${tokenRes.status})`);
    const tokenBody = (await tokenRes.json()) as { access_token: string; scope?: string };
    assert.equal(tokenBody.scope, "kontrol:external_reviewer", "issued token must carry ONLY kontrol:external_reviewer");

    // Create matching enrollment in the shared canonical SQLite DB (same DB as owner listener)
    const oauthPrincipal = `oauth-client:${registeredClient.client_id}`;
    const sharedDb = openDatabase(dualStateDir);
    const oauthEnr = new ExternalReviewerEnrollmentStore(sharedDb).create({
      ownerPrincipalId: "owner-1",
      reviewerPrincipalId: oauthPrincipal,
      connectorIdentity: oauthPrincipal,
      provider: "chatgpt",
      transport: "scheduled_pull",
      allowedWorkspaceIds: ["ws-http-1"],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });
    sharedDb.close();

    // Connect to public MCP listener with ONLY the narrow OAuth access token (ZERO custom headers!)
    const oauthInit = await postJson(
      publicUrl,
      {
        jsonrpc: "2.0",
        id: 20,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "oauth-ext-rev", version: "1.0" } },
      },
      { authorization: `Bearer ${tokenBody.access_token}` },
    );
    assert.equal(
      oauthInit.status,
      200,
      `K-WAKE-INGRESS-002: kontrol:external_reviewer-only OAuth token MUST pass public bearer admission (got ${oauthInit.status}: ${oauthInit.text})`,
    );
    const oauthSessionId = oauthInit.headers.get("mcp-session-id");
    assert.ok(oauthSessionId);

    const oauthToolsRes = await postJson(
      publicUrl,
      { jsonrpc: "2.0", id: 21, method: "tools/list", params: {} },
      { authorization: `Bearer ${tokenBody.access_token}`, "mcp-session-id": oauthSessionId },
    );
    assert.equal(oauthToolsRes.status, 200);
    const oauthToolList = ((oauthToolsRes.json?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
    assert.ok(oauthToolList.includes("claim_next_review"));
    assert.equal(oauthToolList.includes("bash"), false);
    assert.equal(oauthToolList.includes("enroll_external_reviewer"), false);
    for (const name of oauthToolList) {
      assert.ok(INVOCATION_REVIEWER_TOOL_NAMES.has(name), `OAuth external reviewer tool ${name} must stay within narrow catalog`);
    }

    // Calling an unauthorized tool ("bash") MUST be rejected at execution!
    const oauthForbiddenTool = await postJson(
      publicUrl,
      { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "bash", arguments: { cmd: "echo nope" } } },
      { authorization: `Bearer ${tokenBody.access_token}`, "mcp-session-id": oauthSessionId },
    );
    assert.ok(
      oauthForbiddenTool.status >= 400
      || Boolean((oauthForbiddenTool.json as { error?: unknown })?.error)
      || Boolean((oauthForbiddenTool.json?.result as { isError?: boolean })?.isError),
      "Unauthorized tool 'bash' MUST be rejected for kontrol:external_reviewer OAuth session",
    );

    // Calling claim_next_review succeeds (resolved to oauthEnr automatically; returns empty queue, not forbidden!)
    const oauthClaimBeforeRevoke = await postJson(
      publicUrl,
      { jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "claim_next_review", arguments: {} } },
      { authorization: `Bearer ${tokenBody.access_token}`, "mcp-session-id": oauthSessionId },
    );
    assert.equal(oauthClaimBeforeRevoke.status, 200);
    assert.equal(
      Boolean((oauthClaimBeforeRevoke.json?.result as { isError?: boolean })?.isError),
      false,
      `claim_next_review must succeed for active OAuth enrollment (got ${oauthClaimBeforeRevoke.text})`,
    );

    // Revoke the enrollment in shared SQLite (WITHOUT restarting either listener!)
    const revokeDb = openDatabase(dualStateDir);
    new ExternalReviewerEnrollmentStore(revokeDb).revoke(oauthEnr.id);
    revokeDb.close();

    // Subsequent claim_next_review on a new request MUST fail closed immediately!
    const oauthClaimAfterRevoke = await postJson(
      publicUrl,
      { jsonrpc: "2.0", id: 24, method: "tools/call", params: { name: "claim_next_review", arguments: {} } },
      { authorization: `Bearer ${tokenBody.access_token}`, "mcp-session-id": oauthSessionId },
    );
    assert.equal(
      Boolean((oauthClaimAfterRevoke.json?.result as { isError?: boolean })?.isError),
      true,
      `Revoked OAuth enrollment MUST be rejected immediately without restart (got ${oauthClaimAfterRevoke.text})`,
    );

    // (g) K-WAKE-MULTI-INGRESS: Existing trusted OpenAI tunnel connector
    //     (`X-Kontrol-Tunnel-Reviewer`, ZERO custom enrollment header, ZERO OAuth)
    //     automatically binds to an unambiguous owner-authorized active enrollment
    //     for (tunnel-reviewer, tunnel-reviewer), blocks enrollment impersonation
    //     via tool args, preserves operator governance, and enforces revocation!
    const tunnelEnrDb = openDatabase(dualStateDir);
    const tunnelEnr = new ExternalReviewerEnrollmentStore(tunnelEnrDb).create({
      ownerPrincipalId: "owner-1",
      reviewerPrincipalId: "tunnel-reviewer",
      connectorIdentity: "tunnel-reviewer",
      provider: "chatgpt",
      transport: "scheduled_pull",
      allowedWorkspaceIds: ["ws-http-1"],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });
    tunnelEnrDb.close();

    const trustedInit = await postJson(
      ownerUrl,
      {
        jsonrpc: "2.0",
        id: 30,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "chatgpt-existing-tunnel", version: "1.0" } },
      },
      { "x-kontrol-tunnel-reviewer": "tunnel-secret-test-1234" },
    );
    assert.equal(trustedInit.status, 200);
    const trustedSessionId = trustedInit.headers.get("mcp-session-id");
    assert.ok(trustedSessionId);

    const trustedClaim = await postJson(
      ownerUrl,
      { jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "claim_next_review", arguments: {} } },
      { "x-kontrol-tunnel-reviewer": "tunnel-secret-test-1234", "mcp-session-id": trustedSessionId },
    );
    assert.equal(trustedClaim.status, 200);
    assert.equal(
      Boolean((trustedClaim.json?.result as { isError?: boolean })?.isError),
      false,
      `Trusted tunnel connector with active enrollment MUST execute claim_next_review without custom header (got ${trustedClaim.text})`,
    );

    // Attempting to impersonate another enrollment via tool args MUST be rejected!
    const trustedImpersonate = await postJson(
      ownerUrl,
      {
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: { name: "claim_next_review", arguments: { enrollmentId: liveEnr.enrollment.id } },
      },
      { "x-kontrol-tunnel-reviewer": "tunnel-secret-test-1234", "mcp-session-id": trustedSessionId },
    );
    assert.equal(
      Boolean((trustedImpersonate.json?.result as { isError?: boolean })?.isError),
      true,
      "Trusted tunnel connector MUST NOT impersonate another enrollment via tool arguments",
    );

    // Trusted tunnel connector retains existing operator governance capabilities!
    const trustedListEnr = await postJson(
      ownerUrl,
      { jsonrpc: "2.0", id: 33, method: "tools/call", params: { name: "list_external_reviewers", arguments: {} } },
      { "x-kontrol-tunnel-reviewer": "tunnel-secret-test-1234", "mcp-session-id": trustedSessionId },
    );
    assert.equal(trustedListEnr.status, 200);
    assert.equal(
      Boolean((trustedListEnr.json?.result as { isError?: boolean })?.isError),
      false,
      "Trusted tunnel connector must retain operator governance tools",
    );

    // Revoking the tunnel enrollment immediately blocks subsequent claim_next_review!
    const revokeTunnelDb = openDatabase(dualStateDir);
    new ExternalReviewerEnrollmentStore(revokeTunnelDb).revoke(tunnelEnr.id);
    revokeTunnelDb.close();

    const trustedClaimAfterRevoke = await postJson(
      ownerUrl,
      { jsonrpc: "2.0", id: 34, method: "tools/call", params: { name: "claim_next_review", arguments: {} } },
      { "x-kontrol-tunnel-reviewer": "tunnel-secret-test-1234", "mcp-session-id": trustedSessionId },
    );
    assert.equal(
      Boolean((trustedClaimAfterRevoke.json?.result as { isError?: boolean })?.isError),
      true,
      `Revoking trusted tunnel enrollment MUST immediately block claim_next_review (got ${trustedClaimAfterRevoke.text})`,
    );

    // (h) Path-prefixed OAuth resource URL preservation (e.g. Ocliv /r/<pub_id>)
    assert.equal(
      resolveMcpResourceUrl("https://bamnlabs.duckdns.org/r/AeKeMjLOjWI08UM2aM6Luw").href,
      "https://bamnlabs.duckdns.org/r/AeKeMjLOjWI08UM2aM6Luw/mcp",
    );
    assert.equal(
      resolveMcpResourceUrl("https://kontrol.example.test").href,
      "https://kontrol.example.test/mcp",
    );
    const prefixedDerived = deriveAuth({
      ...dualConfig,
      publicBaseUrl: "https://bamnlabs.duckdns.org/r/AeKeMjLOjWI08UM2aM6Luw",
    });
    assert.equal(
      prefixedDerived.resourceServerUrl?.href,
      "https://bamnlabs.duckdns.org/r/AeKeMjLOjWI08UM2aM6Luw/mcp",
      "deriveAuth must preserve Ocliv path prefix in OAuth resourceServerUrl",
    );
  } finally {
    await new Promise<void>((r) => ownerHttp.close(() => r()));
    await new Promise<void>((r) => publicHttp.close(() => r()));
    await srv.close();
  }

  console.log("http-ingress-and-events.test.ts: all K-WAKE-R2-005/010/011 & K-WAKE-INGRESS-001..005 live HTTP assertions passed");
} finally {
  try {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    if (process.platform !== "win32") throw error;
  }
}
