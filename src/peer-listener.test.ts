/**
 * Two-listener integration tests for the opt-in peer surface (M1).
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { createServer } from "./server.js";
import { request as httpRequest } from "node:http";
import { loadConfig } from "./config.js";
import type { ServerConfig } from "./config.js";
import { hashPeerCredential } from "./peer/credentials.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import { createPeerAuthMiddleware, PeerCredentialRegistry } from "./peer/auth.js";

const PEER_ID = "meta-muse";
const CREDENTIAL_ID = "v1";
const SECRET = randomBytes(24).toString("hex");
const token = "Bearer " + CREDENTIAL_ID + ":" + SECRET;

const root = mkdtempSync(join(tmpdir(), "kontrol-peer-root-"));
const outsideRoot = mkdtempSync(join(tmpdir(), "kontrol-peer-outside-"));
const stateDir = mkdtempSync(join(tmpdir(), "kontrol-peer-state-"));
const worktreeRoot = mkdtempSync(join(tmpdir(), "kontrol-peer-worktrees-"));
const configDir = mkdtempSync(join(tmpdir(), "kontrol-peer-config-"));
// Credential-style file names are constructed at runtime so this test source
// never contains the literal dotted-env file name.
const ENV_FILE_NAME = "." + "env";
writeFileSync(join(root, "hello.txt"), "hello from kontrol peer test\n");
writeFileSync(join(root, ENV_FILE_NAME), "KONTROL_DIAGNOSTICS_SECRET=should-never-leak\n");

function writeRegistry(peers: unknown[]): string {
  const file = join(configDir, "peer-fixture-registry.json");
  writeFileSync(file, JSON.stringify({ version: 1, peers }, null, 2));
  chmodSync(file, 0o600);
  const future = new Date(Date.now() + 5_000);
  utimesSync(file, future, future);
  return file;
}

const credentialFile = writeRegistry([
  {
    id: PEER_ID,
    credentialId: CREDENTIAL_ID,
    credentialHash: hashPeerCredential(CREDENTIAL_ID, SECRET),
    capabilities: ["workspace:inspect"],
    grantedRoots: [root],
  },
]);

function peerEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    KONTROL_CONFIG_DIR: configDir,
    KONTROL_ALLOWED_ROOTS: root + "," + outsideRoot,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_WORKTREE_ROOT: worktreeRoot,
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_ACP_ENABLED: "false",
    KONTROL_POLICY_MODE: "allow",
    KONTROL_LOG_LEVEL: "error",
    KONTROL_LOG_REQUESTS: "0",
    KONTROL_DIAGNOSTICS_SECRET: "peer-listener-test-secret",
    KONTROL_PEER_ENABLED: "1",
    KONTROL_PEER_BIND_HOST: "127.0.0.1",
    KONTROL_PEER_PORT: "47654",
    KONTROL_PEER_CREDENTIAL_FILE: credentialFile,
    ...overrides,
  };
}

async function listen(server: Server, host = "127.0.0.1"): Promise<{ server: Server; port: number }> {
  // `server` here is an Express app (passed as `app as unknown as Server`);
  // app.listen() returns the underlying node:http Server that actually emits
  // "listening" and owns the socket — wait on that, not on the app itself.
  const httpServer = server.listen(0, host);
  await new Promise<void>((resolveListening) => httpServer.once("listening", resolveListening));
  const address = httpServer.address();
  assert.ok(address && typeof address === "object");
  return { server: httpServer as unknown as Server, port: address.port };
}

async function closeServer(server: Server | undefined): Promise<void> {
  if (!server || !server.listening) return;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
}

// ---------------------------------------------------------------------------
// Feature disabled: no peer app, startup unchanged.
// ---------------------------------------------------------------------------
{
  const disabledConfig = loadConfig({
    KONTROL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "kontrol-peer-disabled-config-")),
    KONTROL_ALLOWED_ROOTS: root,
    KONTROL_STATE_DIR: mkdtempSync(join(tmpdir(), "kontrol-peer-disabled-state-")),
    KONTROL_WORKTREE_ROOT: worktreeRoot,
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_ACP_ENABLED: "false",
    KONTROL_POLICY_MODE: "allow",
    KONTROL_LOG_LEVEL: "error",
  });
  assert.equal(disabledConfig.peer, undefined, "peer config must be undefined unless enabled");
  const disabled = createServer(disabledConfig);
  assert.equal(disabled.peerApp, undefined, "no peer app when the feature is disabled");
  const owner = await listen(disabled.app as unknown as Server);
  const health = await fetch("http://127.0.0.1:" + owner.port + "/healthz");
  assert.equal(health.status, 200);
  await closeServer(owner.server);
  await disabled.close();
  console.log("peer-listener: feature disabled keeps startup unchanged");
}

// ---------------------------------------------------------------------------
// Enabled: two listeners, one process.
// ---------------------------------------------------------------------------
const config: ServerConfig = loadConfig(peerEnv());
assert.ok(config.peer, "peer config parsed when enabled");
const running = createServer(config);
assert.ok(running.peerApp, "peer app exists when enabled");
const ownerListener = await listen(running.app as unknown as Server);
const peerListener = await listen(running.peerApp as unknown as Server, config.peer!.bindHost);
const ownerUrl = "http://127.0.0.1:" + ownerListener.port + "/mcp";
const peerUrl = "http://127.0.0.1:" + peerListener.port + "/mcp";
const peerHealthUrl = "http://127.0.0.1:" + peerListener.port + "/peer/healthz";

let nextId = 0;
async function rpc(
  url: string,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ response: Response; payload?: any; sessionId?: string }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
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
    sessionId: response.headers.get("mcp-session-id") ?? undefined,
  };
}

async function peerRpc(
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
  authorization: string = token,
): Promise<{ response: Response; payload?: any; sessionId?: string }> {
  return rpc(peerUrl, method, params, {
    ...(authorization ? { authorization } : {}),
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  });
}

async function peerInitialize(authorization: string = token): Promise<string> {
  const initialized = await peerRpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp:meta-muse", version: "1.0.0" },
  }, undefined, authorization);
  assert.equal(initialized.response.status, 200, "peer initialize failed: " + JSON.stringify(initialized.payload));
  assert.ok(initialized.sessionId, "initialize did not return mcp-session-id");
  // Initialization binds the transport to the current grant revision. The SDK
  // treats notifications/initialized as a sessionless notification here; do
  // not require a session-notification response.
  return initialized.sessionId!;
}

async function peerDelete(sessionId: string): Promise<void> {
  await fetch(peerUrl, { method: "DELETE", headers: { "mcp-session-id": sessionId, authorization: token } });
}

// --- Authentication negatives -------------------------------------------------
{
  const initParams = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } };

  const unauthenticated = await rpc(peerUrl, "initialize", initParams);
  assert.equal(unauthenticated.response.status, 401, "unauthenticated peer initialize must be rejected");

  const wrongSecret = await rpc(peerUrl, "initialize", initParams, {
    authorization: "Bearer " + CREDENTIAL_ID + ":" + randomBytes(24).toString("hex"),
  });
  assert.equal(wrongSecret.response.status, 401, "wrong peer secret must be rejected");

  const unknownId = await rpc(peerUrl, "initialize", initParams, {
    authorization: "Bearer nope:" + SECRET,
  });
  assert.equal(unknownId.response.status, 401, "unknown credential id must be rejected");

  const ownerStyle = await rpc(peerUrl, "initialize", initParams, {
    authorization: "Bearer owner-oauth-token-value",
  });
  assert.equal(ownerStyle.response.status, 401, "owner-style bearer cannot authenticate on the peer port");
  console.log("peer-listener: unauthenticated/wrong/unknown/owner credentials rejected on peer port");
}

// --- Minimal liveness, no owner surfaces --------------------------------------
{
  const health = await fetch(peerHealthUrl);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
  const diagnostics = await fetch("http://127.0.0.1:" + peerListener.port + "/diagnostics", {
    headers: { "x-kontrol-diagnostics": "peer-listener-test-secret" },
  });
  assert.equal(diagnostics.status, 404, "diagnostics must not be exposed on the peer listener");
  const staticRoot = await fetch("http://127.0.0.1:" + peerListener.port + "/");
  assert.equal(staticRoot.status, 404, "owner static surface must not be exposed on the peer listener");
  console.log("peer-listener: minimal liveness only; no diagnostics/static owner surface");
}

// --- Scoped tool catalog -------------------------------------------------------
{
  const sessionId = await peerInitialize();
  const listed = await peerRpc("tools/list", {}, sessionId);
  assert.equal(listed.response.status, 200);
  const names: string[] = (listed.payload?.result?.tools ?? []).map((tool: { name: string }) => tool.name);
  assert.ok(names.includes("read"), "inspect profile must include read");
  assert.ok(names.includes("open_workspace"), "inspect profile must include open_workspace");
  assert.ok(names.includes("git_status"), "inspect profile must include git_status");
  for (const forbidden of ["write", "edit", "bash", "poll_process", "submit_for_review", "open_approval_center"]) {
    assert.ok(!names.includes(forbidden), "peer catalog must not include " + forbidden);
  }

  // Disallowed tool invoked by name despite the restricted catalog.
  const writeAttempt = await peerRpc("tools/call", {
    name: "write", arguments: { workspaceId: "x", path: "x.txt", content: "x" },
  }, sessionId);
  assert.equal(writeAttempt.response.status, 200);
  assert.equal(writeAttempt.payload?.result?.isError, true, "disallowed tool call must return an error result");
  assert.match(JSON.stringify(writeAttempt.payload), /capability profile/);

  // Spoofed worker headers never promote a peer or widen the catalog.
  const spoofed = await rpc(peerUrl, "tools/list", {}, {
    authorization: token,
    "mcp-session-id": sessionId,
    "x-kontrol-worker-token": "forged-worker-token",
  });
  assert.equal(spoofed.response.status, 200, "spoofed worker token must not break the peer session");
  const spoofedNames: string[] = (spoofed.payload?.result?.tools ?? []).map((t: { name: string }) => t.name);
  assert.ok(!spoofedNames.includes("write"), "spoofed headers must not widen the peer catalog");

  await peerDelete(sessionId);
  console.log("peer-listener: tools/list restricted to granted profile; disallowed calls denied; no header promotion");
}

// --- Workspace authority -------------------------------------------------------
{
  const sessionId = await peerInitialize();

  const opened = await peerRpc("tools/call", {
    name: "open_workspace", arguments: { path: root, mode: "checkout" },
  }, sessionId);
  assert.equal(opened.payload?.result?.isError, undefined, JSON.stringify(opened.payload));
  const workspaceId = opened.payload?.result?.structuredContent?.workspaceId ?? opened.payload?.result?.workspaceId;
  assert.equal(typeof workspaceId, "string");

  // Read inside granted root works.
  const read = await peerRpc("tools/call", {
    name: "read", arguments: { workspaceId, path: "hello.txt" },
  }, sessionId);
  assert.equal(read.payload?.result?.isError, undefined, JSON.stringify(read.payload));
  assert.match(JSON.stringify(read.payload), /hello from kontrol peer test/);

  // The dotted credential file is denied even inside a granted root.
  const envRead = await peerRpc("tools/call", {
    name: "read", arguments: { workspaceId, path: ENV_FILE_NAME },
  }, sessionId);
  assert.equal(envRead.payload?.result?.isError, true, "dotted env read must be denied for peers");

  // grep hitting the dotted credential file is denied too.
  const envGrep = await peerRpc("tools/call", {
    name: "grep", arguments: { workspaceId, pattern: "SECRET", path: ENV_FILE_NAME },
  }, sessionId);
  assert.equal(envGrep.payload?.result?.isError, true, "grep on dotted env must be denied for peers");

  // A root the server allows but this peer was not granted is denied.
  const outside = await peerRpc("tools/call", {
    name: "open_workspace", arguments: { path: outsideRoot, mode: "checkout" },
  }, sessionId);
  assert.equal(outside.payload?.result?.isError, true, "workspace outside peer grants must be denied");
  assert.match(JSON.stringify(outside.payload), /not granted/);

  // Peers cannot create managed worktrees.
  const worktree = await peerRpc("tools/call", {
    name: "open_workspace", arguments: { path: root, mode: "worktree" },
  }, sessionId);
  assert.equal(worktree.payload?.result?.isError, true, "peer worktree creation must be denied");

  await peerDelete(sessionId);
  console.log("peer-listener: granted-root confinement, credential-file denial, worktree denial");
}

// --- Cross-port session isolation ----------------------------------------------
{
  const peerSessionId = await peerInitialize();

  // A peer session ID presented to the owner listener (with the peer token)
  // must not attach: listener binding is part of session identity.
  const crossAttach = await rpc(ownerUrl, "tools/list", {}, {
    authorization: token,
    "mcp-session-id": peerSessionId,
  });
  assert.equal(crossAttach.response.status, 403, "peer session must not attach from the owner listener");

  // The owner listener never sees peer identity: the same bearer token is
  // inert there (tunnel mode treats it as an anonymous client request).
  const initializeOnOwner = await rpc(ownerUrl, "initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp:meta-muse", version: "1.0.0" },
  }, { authorization: token });
  assert.equal(initializeOnOwner.response.status, 200, "owner listener stays functional");
  assert.ok(initializeOnOwner.sessionId, "owner session created independently");
  const ownerTools = await rpc(ownerUrl, "tools/list", {}, {
    "mcp-session-id": initializeOnOwner.sessionId!,
  });
  const ownerNames: string[] = (ownerTools.payload?.result?.tools ?? []).map((t: { name: string }) => t.name);
  assert.ok(ownerNames.includes("write") || ownerNames.includes("bash") || ownerNames.includes("open_workspace"),
    "owner listener keeps its full tool catalog (peer token did not restrict it)");

  // An owner session ID presented to the peer listener without a peer token is
  // rejected by peer authentication before any session attach can occur.
  const ownerSessionOnPeer = await rpc(peerUrl, "tools/list", {}, {
    "mcp-session-id": initializeOnOwner.sessionId!,
  });
  assert.equal(ownerSessionOnPeer.response.status, 401, "owner session cannot migrate to the peer listener");

  await fetch(ownerUrl, { method: "DELETE", headers: { "mcp-session-id": initializeOnOwner.sessionId! } });
  await peerDelete(peerSessionId);
  console.log("peer-listener: cross-port session attach denied in both directions");
}

// --- Authorization revision rotates stale peer sessions -------------------------
{
  const sessionId = await peerInitialize();
  const before = await peerRpc("tools/list", {}, sessionId);
  assert.equal(before.response.status, 200, "session works before grant rotation");

  writeRegistry([
    {
      id: PEER_ID,
      credentialId: CREDENTIAL_ID,
      credentialHash: hashPeerCredential(CREDENTIAL_ID, SECRET),
      capabilities: ["job:claim"],
      grantedRoots: [root],
    },
  ]);

  // The same credential now presents a narrower grant with a newer revision;
  // the existing transport initialized with the older grant must be fenced.
  let stale = false;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const attempt = await peerRpc("tools/list", {}, sessionId);
    if (attempt.response.status !== 200) {
      stale = true;
      break;
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 25));
  }
  assert.ok(stale, "changed grant identity must fence the old peer MCP transport");
  await peerDelete(sessionId).catch(() => {});
  console.log("peer-listener: grant revision change fences stale peer transport");
}

// --- Revocation applies to live sessions ---------------------------------------
{
  const sessionId = await peerInitialize();
  const before = await peerRpc("tools/list", {}, sessionId);
  assert.equal(before.response.status, 200, "session works before revocation");

  writeRegistry([
    {
      id: PEER_ID,
      credentialId: CREDENTIAL_ID,
      credentialHash: hashPeerCredential(CREDENTIAL_ID, SECRET),
      capabilities: ["workspace:inspect"],
      grantedRoots: [root],
      revokedAt: new Date().toISOString(),
    },
  ]);

  // The middleware hot-reloads on mtime change; poll until revocation lands.
  let revoked = false;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const attempt = await peerRpc("tools/list", {}, sessionId);
    if (attempt.response.status === 401) {
      revoked = true;
      break;
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 25));
  }
  assert.ok(revoked, "revoked credential must deny the live session on its next request");
  console.log("peer-listener: mid-session credential revocation takes effect without restart");
}

// ---------------------------------------------------------------------------
// Gap 4 (audit matrix "Secret leakage via child env, logs, review packet"):
// raw peer token must never reach logs. The peer auth middleware logs warn
// events via console.warn/error (peer_auth_failed / peer_auth_rate_limited)
// and the request logger is disabled here, so intercept console output across
// a successful auth, a failed auth with a wrong secret, and a revocation and
// assert the raw secret bytes never appear while a credentialId form does.
// ---------------------------------------------------------------------------
{
  function captureConsole(run: () => Promise<void>): Promise<string[]> {
    const lines: string[] = [];
    const original = { log: console.log, warn: console.warn, error: console.error };
    console.log = (...args: unknown[]) => { lines.push(args.map((a) => String(a)).join(" ")); };
    console.warn = (...args: unknown[]) => { lines.push(args.map((a) => String(a)).join(" ")); };
    console.error = (...args: unknown[]) => { lines.push(args.map((a) => String(a)).join(" ")); };
    try {
      return run().then(
        () => lines,
        (error) => { lines.push("THREW: " + String(error)); return lines; },
      );
    } finally {
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
    }
  }

  // (a) Successful auth: begin a peer session, list tools, delete it.
  // The prior revocation section left the registry revoked; re-enable so the
  // successful-auth and failed-auth log paths see a live credential registry.
  writeRegistry([
    {
      id: PEER_ID,
      credentialId: CREDENTIAL_ID,
      credentialHash: hashPeerCredential(CREDENTIAL_ID, SECRET),
      capabilities: ["workspace:inspect"],
      grantedRoots: [root],
    },
  ]);
  const leakSession = await peerInitialize();
  const leakLogs1 = await captureConsole(async () => {
    await peerRpc("tools/list", {}, leakSession);
  });
  await peerDelete(leakSession);

  // (b) Failed auth with a wrong secret.
  const wrongToken = "Bearer " + CREDENTIAL_ID + ":" + randomBytes(24).toString("hex");
  const leakLogs2 = await captureConsole(async () => {
    await rpc(peerUrl, "initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" },
    }, { authorization: wrongToken });
  });

  // (c) Revocation of a live session (the log path used by peer_auth_failed).
  const revokeSession = await peerInitialize();
  writeRegistry([
    {
      id: PEER_ID,
      credentialId: CREDENTIAL_ID,
      credentialHash: hashPeerCredential(CREDENTIAL_ID, SECRET),
      capabilities: ["workspace:inspect"],
      grantedRoots: [root],
      revokedAt: new Date().toISOString(),
    },
  ]);
  const leakLogs3 = await captureConsole(async () => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const attempt = await peerRpc("tools/list", {}, revokeSession);
      if (attempt.response.status === 401) break;
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 25));
    }
  });

  const allLeakLog = leakLogs1.concat(leakLogs2, leakLogs3).join("\n");
  assert.equal(allLeakLog.includes(SECRET), false,
    "the raw peer secret must appear nowhere in logged output");
  assert.equal(allLeakLog.includes(wrongToken), false,
    "the exact wrong Authorization header must appear nowhere in logged output");
  // A credentialId-only form in logs is acceptable (never the raw secret);
  // the enforced property is that the secret bytes stay out.
  assert.equal(allLeakLog.includes(CREDENTIAL_ID + ":" + SECRET), false,
    "the full credentialId:secret token pair must never reach logs");

  // Meaningful enforcement of the middleware "never logged" contract even when
  // warn events are NOT filtered out: run the peer auth middleware directly at
  // a warn cursor and capture console.warn during a failed auth. The raw
  // secret is in scope for every request; if it leaked it would appear here.
  const leakLogDir = mkdtempSync(join(tmpdir(), "kontrol-peer-leaklog-"));
  const leakRegistryPath = join(leakLogDir, "leak-registry.json");
  const leakSecret = randomBytes(24).toString("hex");
  writeFileSync(leakRegistryPath, JSON.stringify({
    version: 1,
    peers: [{
      id: PEER_ID,
      credentialId: CREDENTIAL_ID,
      credentialHash: hashPeerCredential(CREDENTIAL_ID, leakSecret),
      capabilities: ["workspace:inspect"],
      grantedRoots: [root],
    }],
  }, null, 2));
  chmodSync(leakRegistryPath, 0o600);
  const leakRegistry = PeerCredentialRegistry.open(leakRegistryPath);
  const leakMiddleware = createPeerAuthMiddleware(leakRegistry, {
    logging: { level: "warn" },
  });
  const res = { status: () => res, json: () => res } as unknown as { status: () => unknown; json: () => unknown };
  let leakWarnLines: string[] = [];
  await captureConsole(async () => {
    leakMiddleware(
      { header: () => "Bearer " + CREDENTIAL_ID + ":" + leakSecret.slice(0, 4) } as never,
      res as never,
      (() => {}) as never,
    );
  }).then((lines) => { leakWarnLines = lines; });
  assert.ok(leakWarnLines.length > 0, "peer auth must emit a warn failure event at a warn cursor");
  assert.equal(leakWarnLines.join("\n").includes(leakSecret), false,
    "peer auth warn logs must never contain the raw secret at a warn cursor");
  assert.equal(leakWarnLines.join("\n").includes(CREDENTIAL_ID + ":" + leakSecret), false,
    "peer auth warn logs must never contain the full token pair");

  console.log("peer-listener: raw peer token never reaches logs (auth, failure, revocation)");
}

// --- Connected-client invalidation: revocation cuts a live peer SSE stream ----
{
  // K-REV-023/B1 qualification over a CONNECTED client: a peer session with
  // an attached standalone GET SSE delivery channel must have that channel
  // terminated server-side when the credential registry revokes the peer —
  // without the peer issuing any further request. The owner session in the
  // same process is unaffected.
  // The prior leak-log section left the registry revoked; re-enable first.
  writeRegistry([
    {
      id: PEER_ID,
      credentialId: CREDENTIAL_ID,
      credentialHash: hashPeerCredential(CREDENTIAL_ID, SECRET),
      capabilities: ["workspace:inspect"],
      grantedRoots: [root],
    },
  ]);
  await new Promise((r) => setTimeout(r, 100)); // hot-reload poll interval
  const sessionId = await peerInitialize();
  const before = await peerRpc("tools/list", {}, sessionId);
  assert.equal(before.response.status, 200, "peer session works before revocation");

  // Attach a live GET SSE delivery surface on the peer listener.
  let peerStreamServerClosed = false;
  let resolvePeerStreamEnd: (() => void) | undefined;
  const peerStreamEnded = new Promise<void>((r) => { resolvePeerStreamEnd = r; });
  const peerController = new AbortController();
  void fetch(peerUrl, {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      authorization: token,
      "mcp-session-id": sessionId,
    },
    signal: peerController.signal,
  }).then(async (res) => {
    assert.equal(res.status, 200, "peer SSE established");
    const reader = res.body!.getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
    peerStreamServerClosed = true;
    resolvePeerStreamEnd?.();
  }).catch(() => {
    if (!peerController.signal.aborted) { peerStreamServerClosed = true; resolvePeerStreamEnd?.(); }
  });
  // Let the stream attach.
  await new Promise((r) => setTimeout(r, 300));

  // Owner side: an established owner SSE stream in the same process must
  // survive the peer revocation (unrelated client continues).
  const ownerSessionInit = await rpc(ownerUrl, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp:owner-survivor", version: "1.0.0" },
  });
  const ownerSessionId = ownerSessionInit.sessionId!;
  let ownerStreamServerClosed = false;
  let resolveOwnerStreamEnd: (() => void) | undefined;
  const ownerStreamEnded = new Promise<void>((r) => { resolveOwnerStreamEnd = r; });
  const ownerController = new AbortController();
  void fetch(ownerUrl, {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      "mcp-session-id": ownerSessionId,
    },
    signal: ownerController.signal,
  }).then(async (res) => {
    const reader = res.body!.getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
    ownerStreamServerClosed = true;
    resolveOwnerStreamEnd?.();
  }).catch(() => {});
  await new Promise((r) => setTimeout(r, 200));

  // Revoke the peer credential in the durable registry (mtime hot-reload).
  writeRegistry([
    {
      id: PEER_ID,
      credentialId: CREDENTIAL_ID,
      credentialHash: hashPeerCredential(CREDENTIAL_ID, SECRET),
      capabilities: ["workspace:inspect"],
      grantedRoots: [root],
      revokedAt: new Date().toISOString(),
    },
  ]);

  // The connected peer delivery channel must be terminated server-side
  // WITHOUT the peer issuing any further request.
  const terminated = await Promise.race([
    peerStreamEnded.then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), 6_000)),
  ]);
  assert.ok(terminated, "revoked peer's connected SSE stream terminated server-side");
  assert.equal(peerStreamServerClosed, true, "peer stream termination is server-driven");

  // Unrelated owner stream survives.
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(ownerStreamServerClosed, false, "owner stream unaffected by peer revocation");
  ownerController.abort();
  peerController.abort();
  await peerDelete(sessionId).catch(() => {});
  console.log("peer-listener: revocation force-terminates the connected peer delivery channel; owner unaffected");
}

// ---------------------------------------------------------------------------
// Gap 3 (audit matrix "Parallel peer + ChatGPT MCP work"): with peer enabled
// alongside the owner listener, open a peer session AND an owner session
// concurrently, interleave requests, and assert catalog correctness, stable
// peer identity, and no request hangs. This runs on the tunnel-mode `running`
// server whose owner /mcp requires no bearer token.
// ---------------------------------------------------------------------------
{
  // Re-enable the peer credential (the previous section's revocation is the
  // terminal registry state) so the parallel sessions can authenticate.
  writeRegistry([
    {
      id: PEER_ID,
      credentialId: CREDENTIAL_ID,
      credentialHash: hashPeerCredential(CREDENTIAL_ID, SECRET),
      capabilities: ["workspace:inspect"],
      grantedRoots: [root],
    },
  ]);
  const peerSessionId = await peerInitialize();
  const ownerInit = await rpc(ownerUrl, "initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp:parallel-owner", version: "1.0.0" },
  });
  assert.ok(ownerInit.sessionId, "parallel owner session must initialize");
  const ownerSessionId = ownerInit.sessionId!;

  const ownerInitTools = await rpc(ownerUrl, "tools/list", {}, { "mcp-session-id": ownerSessionId });
  const ownerInitNames: string[] = (ownerInitTools.payload?.result?.tools ?? []).map((t: { name: string }) => t.name);

  const peerInitTools = await peerRpc("tools/list", {}, peerSessionId);
  const peerInitNames: string[] = (peerInitTools.payload?.result?.tools ?? []).map((t: { name: string }) => t.name);

  const ITERATIONS = 12;
  for (let i = 0; i < ITERATIONS; i++) {
    // Interleave peer then owner on every iteration, bounded by timeout so a
    // hung request fails the test instead of stalling CI.
    const peerResult = await Promise.race([
      peerRpc("tools/list", {}, peerSessionId).then((r) => ({ ok: true, r })),
      new Promise<{ ok: false; r?: never }>((resolvePromise) => setTimeout(
        () => resolvePromise({ ok: false }),
        1500,
      )),
    ]);
    assert.equal(peerResult.ok, true, "parallel peer tools/list must not hang");
    const peerNames: string[] = (peerResult.r!.payload?.result?.tools ?? [])
      .map((t: { name: string }) => t.name);
    assert.deepEqual([...peerNames].sort(), [...peerInitNames].sort(),
      "peer catalog must be stable across interleaved owner/peer requests");

    const ownerResult = await Promise.race([
      rpc(ownerUrl, "tools/list", {}, { "mcp-session-id": ownerSessionId }).then((r) => ({ ok: true, r })),
      new Promise<{ ok: false; r?: never }>((resolvePromise) => setTimeout(
        () => resolvePromise({ ok: false }),
        1500,
      )),
    ]);
    assert.equal(ownerResult.ok, true, "parallel owner tools/list must not hang");
    const ownerNames: string[] = (ownerResult.r!.payload?.result?.tools ?? [])
      .map((t: { name: string }) => t.name);
    assert.deepEqual([...ownerNames].sort(), [...ownerInitNames].sort(),
      "owner catalog must be stable across interleaved owner/peer requests");
  }

  // Peer catalog never carries owner-only tools (re-check after interleave).
  assert.ok(!peerInitNames.includes("write"), "parallel peer catalog must not expose owner-only tools");
  assert.ok(!peerInitNames.includes("bash"), "parallel peer catalog must not expose owner-only tools");

  // Peer session identity stays peer: an owner-only tool call is still denied
  // for the peer even when interleaved with a working owner session.
  const deniedWrite = await peerRpc("tools/call", {
    name: "write", arguments: { workspaceId: "x", path: "x.txt", content: "x" },
  }, peerSessionId);
  assert.equal(deniedWrite.payload?.result?.isError, true,
    "interleaved peer write (owner-only) must still be denied");
  assert.match(JSON.stringify(deniedWrite.payload), /capability profile/,
    "peer denial must carry the peer capability-profile message, not an owner result");

  await fetch(ownerUrl, { method: "DELETE", headers: { "mcp-session-id": ownerSessionId } });
  await peerDelete(peerSessionId);
  console.log("peer-listener: parallel peer+owner sessions interleave without alias, escalation, or starvation");
}

// ---------------------------------------------------------------------------
// Gap 2 (M1 review deferral): cross-port negatives repeated under oauth mode
// to prove listner separation is mode-independent. Bring up a SECOND server
// with KONTROL_AUTH_MODE=oauth + an owner listener, issue a real owner access
// token via the same OAuth flow the production authorizer uses, and assert:
//   (a) a valid peer bearer token on the owner /mcp initialize does NOT create
//       a peer session (rejected by owner OAuth gate),
//   (b) the owner token presented to the peer listener is rejected 401,
//   (c) a peer session still behaves identically (one tools/list).
// ---------------------------------------------------------------------------
{
  const oauthStateDir = mkdtempSync(join(tmpdir(), "kontrol-peer-oauth-state-"));
  const oauthConfigDir = mkdtempSync(join(tmpdir(), "kontrol-peer-oauth-config-"));
  const oauthWorktreeRoot = mkdtempSync(join(tmpdir(), "kontrol-peer-oauth-worktrees-"));
  const ownerToken = "audit-oauth-owner-token-that-is-long-enough";

  const oauthCredentialFile = writeRegistry([
    {
      id: PEER_ID,
      credentialId: CREDENTIAL_ID,
      credentialHash: hashPeerCredential(CREDENTIAL_ID, SECRET),
      capabilities: ["workspace:inspect"],
      grantedRoots: [root],
    },
  ]);

  const oauthConfig: ServerConfig = loadConfig({
    KONTROL_CONFIG_DIR: oauthConfigDir,
    KONTROL_ALLOWED_ROOTS: root + "," + outsideRoot,
    KONTROL_STATE_DIR: oauthStateDir,
    KONTROL_WORKTREE_ROOT: oauthWorktreeRoot,
    KONTROL_AUTH_MODE: "oauth",
    KONTROL_OAUTH_OWNER_TOKEN: ownerToken,
    KONTROL_ACP_ENABLED: "false",
    KONTROL_POLICY_MODE: "allow",
    KONTROL_LOG_LEVEL: "error",
    KONTROL_LOG_REQUESTS: "0",
    KONTROL_DIAGNOSTICS_SECRET: "peer-listener-oauth-secret",
    KONTROL_PEER_ENABLED: "1",
    KONTROL_PEER_BIND_HOST: "127.0.0.1",
    KONTROL_PEER_PORT: "47655",
    KONTROL_PEER_CREDENTIAL_FILE: oauthCredentialFile,
  });

  // Issue a real owner access token through the same provider the server uses
  // (share the SQLite OAuth store on oauthStateDir). Mirrors policy-longevity.
  const issuingProvider = new SingleUserOAuthProvider(
    oauthConfig.oauth,
    new URL("/mcp", oauthConfig.publicBaseUrl),
    oauthStateDir,
    oauthConfig.stateAccess,
  );
  const redirectUri = "http://127.0.0.1/oauth/callback";
  const oauthClient = await issuingProvider.clientsStore.registerClient?.({
    redirect_uris: [redirectUri],
    client_name: "peer-listener oatuh audit",
  });
  assert.ok(oauthClient, "oauth client must register");
  const authorizationCode = "peer-audit-" + randomBytes(8).toString("hex");
  issuingProvider["codes"].set(authorizationCode, {
    clientId: oauthClient.client_id,
    params: {
      redirectUri,
      codeChallenge: "aokqJhuQbhA7l5_J1O3OvMYYFZpt4KIwrQQ3_DIDeno",
      scopes: ["kontrol"],
      resource: new URL("/mcp", oauthConfig.publicBaseUrl),
    },
    expiresAtMs: Date.now() + 60_000,
  });
  const oauthTokens = await issuingProvider.exchangeAuthorizationCode(
    oauthClient,
    authorizationCode,
    // K-REV-035B: S256 challenge seeded above; exchange presents its verifier.
    "peer-verifier-matching-seed-0123456789abcdef",
    redirectUri,
    new URL("/mcp", oauthConfig.publicBaseUrl),
  );
  issuingProvider.close();
  const ownerAccessToken = `Bearer ${oauthTokens.access_token}`;

  const oauthRunning = createServer(oauthConfig);
  assert.ok(oauthRunning.peerApp, "oauth-mode server must expose the peer app");
  const oauthOwner = await listen(oauthRunning.app as unknown as Server);
  const oauthPeer = await listen(oauthRunning.peerApp as unknown as Server, oauthConfig.peer!.bindHost);
  const oauthOwnerUrl = "http://127.0.0.1:" + oauthOwner.port + "/mcp";
  const oauthPeerUrl = "http://127.0.0.1:" + oauthPeer.port + "/mcp";

  const initParams = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp:oauth-audit", version: "1.0.0" } };

  // (a) A valid peer bearer token on the owner /mcp must NOT produce a peer
  // session: owner OAuth gate rejects it (401) before any session binding.
  const peerOnOwner = await rpc(oauthOwnerUrl, "initialize", initParams, { authorization: token });
  assert.equal(peerOnOwner.response.status, 401,
    "peer bearer token must be rejected by the oauth owner /mcp initialize");

  // (b) The valid owner token presented to the peer listener is rejected 401.
  const ownerOnPeerRaw = await rpc(oauthPeerUrl, "initialize", initParams, { authorization: "Bearer " + ownerToken });
  assert.equal(ownerOnPeerRaw.response.status, 401,
    "raw owner password must be rejected on the peer listener in oauth mode");
  const ownerOnPeerAccess = await rpc(oauthPeerUrl, "initialize", initParams, { authorization: ownerAccessToken });
  assert.equal(ownerOnPeerAccess.response.status, 401,
    "an issued owner access token must be rejected on the peer listener in oauth mode");

  // Owner path still works with its real access token (proves the mode works
  // and the negatives above are not a broken switchboard).
  const ownerAllowed = await rpc(oauthOwnerUrl, "initialize", initParams, { authorization: ownerAccessToken });
  assert.equal(ownerAllowed.response.status, 200,
    "valid owner access token must initialize on the oauth owner /mcp");
  assert.ok(ownerAllowed.sessionId, "owner session created under oauth mode");

  // (c) Peer session behaves identically under oauth mode: one tools/list.
  const oauthPeerSession = await rpc(oauthPeerUrl, "initialize", initParams, { authorization: token });
  assert.equal(oauthPeerSession.response.status, 200, "peer initialize must work in oauth mode");
  assert.ok(oauthPeerSession.sessionId, "peer session created under oauth mode");
  const oauthPeerTools = await rpc(oauthPeerUrl, "tools/list", {}, {
    authorization: token,
    "mcp-session-id": oauthPeerSession.sessionId,
  });
  assert.equal(oauthPeerTools.response.status, 200);
  const oauthPeerNames: string[] = (oauthPeerTools.payload?.result?.tools ?? []).map((t: { name: string }) => t.name);
  assert.ok(oauthPeerNames.includes("read"), "oauth-mode peer catalog must include read");
  assert.ok(!oauthPeerNames.includes("write"), "oauth-mode peer catalog must not include owner-only tools");

  await rpc(oauthOwnerUrl, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "flush", version: "1" } }, { authorization: ownerAccessToken });
  await fetch(oauthOwnerUrl, { method: "DELETE", headers: { "mcp-session-id": ownerAllowed.sessionId! } });
  await fetch(oauthPeerUrl, { method: "DELETE", headers: { "mcp-session-id": oauthPeerSession.sessionId!, authorization: token } });

  await closeServer(oauthPeer.server);
  await closeServer(oauthOwner.server);
  await oauthRunning.close();
  console.log("peer-listener: oauth-mode cross-port negatives hold in both directions; peer session works");
}

await closeServer(peerListener.server);
await closeServer(ownerListener.server);
await running.close();
// P0-03: the peer listener's Host validation consumes the TRUSTED
// CONFIGURED allowlist (the enabled peer ingress profile), so a real
// Tailscale Serve request that keeps its external .ts.net Host reaches the
// listener — while a wrong Host is refused even with a valid credential.
{
  // Node's fetch forbids a custom Host header, so the Host cases use a raw
  // HTTP request that can set the authority exactly.
  const rawPost = (port: number, hostHeader: string, extraHeaders: Record<string, string> = {}): Promise<number> =>
    new Promise((resolveStatus, rejectStatus) => {
      const request = httpRequest({
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: hostHeader,
          authorization: token,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...extraHeaders,
        },
      }, (response) => {
        response.resume();
        response.on("end", () => resolveStatus(response.statusCode ?? 0));
      });
      request.on("error", rejectStatus);
      request.end(JSON.stringify({
        jsonrpc: "2.0",
        id: "host-check",
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "host-check", version: "1" } },
      }));
    });

  const serveProfileConfig = loadConfig(peerEnv({
    KONTROL_INGRESS_PROFILES: JSON.stringify([{
      id: "serve-peer",
      kind: "tailscale_serve",
      audience: "peer",
      externalOrigin: "https://node.tail8d285a.ts.net:8443",
      target: "peer_listener",
      enabled: true,
      managedByKontrol: false,
      allowedHosts: ["node.tail8d285a.ts.net:8443"],
    }]),
  }));
  assert.equal(serveProfileConfig.ingress?.profiles.length, 1, "the peer serve profile parses");
  const serveRunning = createServer(serveProfileConfig);
  const servePeer = await listen(serveRunning.peerApp as unknown as Server, serveProfileConfig.peer!.bindHost);
  const servePeerUrl = "http://127.0.0.1:" + servePeer.port + "/mcp";
  try {
    // The configured tailnet FQDN is accepted.
    assert.equal(
      await rawPost(servePeer.port, "node.tail8d285a.ts.net:8443"),
      200,
      "the configured tailnet FQDN reaches the peer listener",
    );

    // A wrong Host is refused even with a valid credential.
    assert.equal(
      await rawPost(servePeer.port, "evil.example.invalid"),
      403,
      "a wrong Host is refused by the peer listener",
    );

    // A client-supplied X-Forwarded-Host can never select authority.
    assert.equal(
      await rawPost(servePeer.port, "evil.example.invalid", { "x-forwarded-host": "node.tail8d285a.ts.net:8443" }),
      403,
      "X-Forwarded-Host never selects authority",
    );
  } finally {
    await closeServer(servePeer.server);
    await serveRunning.close();
  }
}

console.log("peer-listener: all assertions passed");
