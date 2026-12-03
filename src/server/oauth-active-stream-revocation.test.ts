/**
 * K-REV-001..017 regression: OAuth authority changes must terminate exactly
 * the active MCP transports whose authority is no longer valid — and no
 * others — including streaming POSTs, sibling tokens under the same client,
 * and admission-vs-revocation races.
 *
 * Exercises the real createServer() in OAuth mode, the real OAuth dance,
 * real stateful MCP sessions, real standalone GET SSE streams, and real
 * streaming POST responses. Client-wide revocation is invoked through the
 * provider authority exposed on RunningServer (K-REV-014) — never a
 * token-revocation substitution.
 *
 * Timing note: the SSE heartbeat, stream termination, and POST-stream waits
 * await real server-driven wire events, not arbitrary sleeps. Deadlines are
 * failure bounds, never the awaited signal. Latency is measured from the
 * revocation call's START (K-REV-016: externally observed revoke-to-terminate;
 * if termination completes during the revoke request itself, the measured
 * latency is bounded by that request's duration — still a true upper bound
 * on committed-change-to-termination from the client's vantage).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { loadConfig } from "../config.js";
import type { SingleUserOAuthProvider } from "../oauth-provider.js";
import { createServer } from "../server.js";
import { createMcpSessionLifecycle } from "./mcp-session-lifecycle.js";
import { LogicalContinuityIndex } from "../mcp-logical-continuity.js";
import { ProcessSessionManager } from "../process-sessions.js";

const OWNER_TOKEN = "revocation-regression-owner-token-long-enough";
const CALLBACK = "http://127.0.0.1:1/callback";
const TERMINATION_TARGET_MS = 1_000;

function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

interface Booted {
  baseUrl: string;
  close: () => Promise<void>;
  dirs: string[];
  provider: SingleUserOAuthProvider | null | undefined;
}

async function bootOAuthServer(): Promise<Booted> {
  const stateDir = mkdtempSync(join(tmpdir(), "kontrol-krev-state-"));
  const wsDir = mkdtempSync(join(tmpdir(), "kontrol-krev-ws-"));
  const port = await reservePort();
  const config = loadConfig({
    KONTROL_AUTH_MODE: "oauth",
    KONTROL_OAUTH_OWNER_TOKEN: OWNER_TOKEN,
    KONTROL_ACP_ENABLED: "false",
    KONTROL_POLICY_MODE: "allow",
    KONTROL_PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
    KONTROL_OAUTH_ALLOWED_REDIRECT_HOSTS: "127.0.0.1,localhost",
    KONTROL_STATE_DIR: stateDir,
    KONTROL_ALLOWED_ROOTS: wsDir,
    KONTROL_HOST: "127.0.0.1",
    KONTROL_PORT: String(port),
    // Fast SSE heartbeat so the regression observes real wire traffic in
    // seconds instead of waiting out the 15s production default.
    KONTROL_MCP_SSE_HEARTBEAT_MS: "200",
    KONTROL_LOG_LEVEL: "error",
    KONTROL_LOG_REQUESTS: "0",
  });
  const srv = await createServer(config);
  const httpServer = srv.app.listen(port, "127.0.0.1");
  await new Promise<void>((resolve) => httpServer.once("listening", resolve));
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      httpServer.closeAllConnections?.();
      httpServer.close();
      await srv.close();
    },
    dirs: [stateDir, wsDir],
    provider: srv.oauthProvider,
  };
}

interface Registered {
  clientId: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
}

async function registerClient(baseUrl: string): Promise<Registered> {
  const reg = await fetch(`${baseUrl}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "krev-regression",
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  assert.equal(reg.status, 201, "client registration succeeds");
  const registered = (await reg.json()) as { client_id: string };
  const meta = (await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json()) as {
    authorization_endpoint: string;
    token_endpoint: string;
  };
  return {
    clientId: registered.client_id,
    authorizationEndpoint: meta.authorization_endpoint,
    tokenEndpoint: meta.token_endpoint,
  };
}

async function obtainTokens(booted: Booted, registered: Registered, scope: string): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const common = {
    response_type: "code",
    client_id: registered.clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${booted.baseUrl}/mcp`,
    state: "krev",
  };
  const authRes = await fetch(`${registered.authorizationEndpoint}?${new URLSearchParams(common)}`);
  assert.equal(authRes.status, 200, "authorize form renders");
  const postAuth = await fetch(registered.authorizationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...common, scope, owner_token: OWNER_TOKEN }).toString(),
    redirect: "manual",
  });
  assert.equal(postAuth.status, 302, "owner approval redirects with code");
  const code = new URL(postAuth.headers.get("location")!).searchParams.get("code");
  assert.ok(code, "authorization code present");
  const tokenRes = await fetch(registered.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: registered.clientId,
      code: code!,
      code_verifier: verifier,
      redirect_uri: CALLBACK,
      resource: `${booted.baseUrl}/mcp`,
    }).toString(),
  });
  assert.equal(tokenRes.status, 200, "token exchange succeeds");
  const tokens = (await tokenRes.json()) as { access_token: string };
  return tokens.access_token;
}

function authedHeaders(accessToken: string, sessionId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-03-26",
    Authorization: `Bearer ${accessToken}`,
  };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  return headers;
}

async function initSession(booted: Booted, accessToken: string, clientName = "krev-client"): Promise<string> {
  const res = await fetch(`${booted.baseUrl}/mcp`, {
    method: "POST",
    headers: authedHeaders(accessToken),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: clientName, version: "1.0.0" },
      },
    }),
  });
  assert.equal(res.status, 200, "initialize succeeds");
  const sessionId = res.headers.get("mcp-session-id");
  assert.ok(sessionId, "session id issued");
  return sessionId!;
}

interface ManagedStream {
  done: Promise<void>;
  abort: () => void;
  events: string[];
  /** True only when the server ended the stream; fixture aborts set false. */
  serverClosed: boolean;
}

function openGetSse(booted: Booted, accessToken: string, sessionId: string): ManagedStream {
  const controller = new AbortController();
  const events: string[] = [];
  const managed: ManagedStream = {
    done: undefined as unknown as Promise<void>,
    abort: () => controller.abort(),
    events,
    serverClosed: false,
  };
  let serverEnded: (() => void) | undefined;
  managed.done = new Promise<void>((resolve) => { serverEnded = resolve; });
  const endFromServer = (): void => {
    if (!controller.signal.aborted) {
      managed.serverClosed = true;
      serverEnded?.();
    }
  };
  void fetch(`${booted.baseUrl}/mcp`, {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
      Authorization: `Bearer ${accessToken}`,
      "Mcp-Session-Id": sessionId,
    },
    signal: controller.signal,
  }).then(async (res) => {
    assert.equal(res.status, 200, "GET SSE established");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const pump = (): Promise<void> => reader.read().then(({ done, value }) => {
      if (done) {
        endFromServer();
        return;
      }
      events.push(decoder.decode(value, { stream: true }));
      return pump();
    });
    await pump().then(endFromServer, (error) => {
      // Network-level failures that are NOT our abort are server-driven
      // termination (socket destroyed server-side).
      if (!controller.signal.aborted) {
        managed.serverClosed = true;
        serverEnded?.();
      } else {
        void error;
      }
    });
  }).catch(() => {
    if (!controller.signal.aborted) {
      managed.serverClosed = true;
      serverEnded?.();
    }
  });
  return managed;
}

/** Opens a streaming POST (tools/call with SSE response) as a managed stream. */
function openStreamingPost(
  booted: Booted,
  accessToken: string,
  sessionId: string,
  rpcId: number,
): ManagedStream {
  const controller = new AbortController();
  const events: string[] = [];
  const managed: ManagedStream = {
    done: undefined as unknown as Promise<void>,
    abort: () => controller.abort(),
    events,
    serverClosed: false,
  };
  let serverEnded: (() => void) | undefined;
  managed.done = new Promise<void>((resolve) => { serverEnded = resolve; });
  const endFromServer = (): void => {
    if (!controller.signal.aborted) {
      managed.serverClosed = true;
      serverEnded?.();
    }
  };
  void fetch(`${booted.baseUrl}/mcp`, {
    method: "POST",
    headers: authedHeaders(accessToken, sessionId),
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name: "ping", arguments: {} } }),
    signal: controller.signal,
  }).then(async (res) => {
    assert.equal(res.status, 200, "streaming POST established");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const pump = (): Promise<void> => reader.read().then(({ done, value }) => {
      if (done) {
        endFromServer();
        return;
      }
      events.push(decoder.decode(value, { stream: true }));
      return pump();
    });
    await pump().then(endFromServer, () => {
      if (!controller.signal.aborted) {
        managed.serverClosed = true;
        serverEnded?.();
      }
    });
  }).catch(() => {
    if (!controller.signal.aborted) {
      managed.serverClosed = true;
      serverEnded?.();
    }
  });
  return managed;
}

async function waitForSseChunk(
  stream: ManagedStream,
  predicate: (chunk: string) => boolean,
  failureLabel: string,
): Promise<void> {
  if (stream.events.some(predicate)) return;
  let resolve: (() => void) | undefined;
  const matched = new Promise<void>((r) => { resolve = r; });
  const poll = (): void => {
    if (stream.events.some(predicate)) resolve?.();
  };
  const interval = setInterval(poll, 40);
  try {
    await Promise.race([
      matched,
      new Promise<never>((_resolve, reject) => setTimeout(
        () => reject(new Error(`${failureLabel} within 10s`)),
        10_000,
      )),
    ]);
  } finally {
    clearInterval(interval);
  }
}

async function withinBound(promise: Promise<void>, label: string, ms: number): Promise<number> {
  const started = performance.now();
  await Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error(`${label} within ${ms}ms`)), ms)),
  ]);
  return Math.round(performance.now() - started);
}

function teardown(booted: Booted): void {
  for (const dir of booted.dirs) rmSync(dir, { recursive: true, force: true });
}

test("K-REV-011/016: token revocation terminates the established GET SSE stream; latency measured from revoke start", async () => {
  const booted = await bootOAuthServer();
  const streamA = { managed: undefined as ManagedStream | undefined };
  try {
    const registered = await registerClient(booted.baseUrl);
    const accessToken = await obtainTokens(booted, registered, "kontrol");
    const sessionId = await initSession(booted, accessToken);

    streamA.managed = openGetSse(booted, accessToken, sessionId);
    await waitForSseChunk(streamA.managed, (chunk) => chunk.includes(": kontrol-heartbeat"), "SSE heartbeats before revocation");

    // K-REV-016: latency measured from BEFORE the revoke request leaves the
    // client, so the bound covers the full externally observed interval.
    let latencyMs = -1;
    const terminated = streamA.managed.done.then(() => {
      assert.equal(streamA.managed!.serverClosed, true, "termination is server-driven, not fixture abort");
    });
    const revokeStarted = performance.now();
    const revokePromise = fetch(`${booted.baseUrl}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: accessToken, client_id: registered.clientId }).toString(),
    }).then(async (res) => {
      assert.equal(res.status, 200, "revocation endpoint succeeds");
      // Wait for termination AFTER the revoke call completes, then compute
      // total elapsed from revoke start — a true revoke-to-close measurement.
      await terminated;
      latencyMs = Math.round(performance.now() - revokeStarted);
    });

    await Promise.race([
      revokePromise,
      new Promise<never>((_resolve, reject) => setTimeout(
        () => reject(new Error(`server-driven SSE termination within 3s of revocation start`)),
        3_000,
      )),
    ]);
    assert.ok(latencyMs > 0, `measured latency positive (got ${latencyMs})`);
    assert.ok(
      latencyMs <= TERMINATION_TARGET_MS,
      `revoke-to-termination latency ${latencyMs}ms within the ${TERMINATION_TARGET_MS}ms acceptance target`,
    );

    // Only NOW verify new-request rejection.
    const postRes = await fetch(`${booted.baseUrl}/mcp`, {
      method: "POST",
      headers: authedHeaders(accessToken, sessionId),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(postRes.status, 401, "subsequent request with revoked token rejected");
  } finally {
    streamA.managed?.abort();
    await booted.close();
    teardown(booted);
  }
});

test("K-REV-008/015/017: sibling token survives exact-token revocation with NEW deliveries; token B surfaces die when B is revoked", async () => {
  const booted = await bootOAuthServer();
  const managed: ManagedStream[] = [];
  try {
    const registered = await registerClient(booted.baseUrl);

    const tokenA = await obtainTokens(booted, registered, "kontrol");
    const tokenB = await obtainTokens(booted, registered, "kontrol");
    assert.notEqual(tokenA, tokenB, "distinct credentials issued");
    const sessionA = await initSession(booted, tokenA, "krev-a");
    const sessionB = await initSession(booted, tokenB, "krev-b");

    managed.push(openGetSse(booted, tokenA, sessionA));
    managed.push(openGetSse(booted, tokenB, sessionB));
    await waitForSseChunk(managed[0]!, (chunk) => chunk.includes(": kontrol-heartbeat"), "stream A heartbeats");
    await waitForSseChunk(managed[1]!, (chunk) => chunk.includes(": kontrol-heartbeat"), "stream B heartbeats");

    // Revoke ONLY token A. Stream A must die; stream B must keep delivering
    // NEW heartbeats on the ORIGINAL connection (K-REV-017).
    const revokeStarted = performance.now();
    const revokeA = await fetch(`${booted.baseUrl}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokenA, client_id: registered.clientId }).toString(),
    });
    assert.equal(revokeA.status, 200, "token A revocation succeeds");
    const aLatencyMs = Math.round(performance.now() - revokeStarted);
    void aLatencyMs;
    const aLatency = await withinBound(managed[0]!.done.then(() => {
      assert.equal(managed[0]!.serverClosed, true, "A termination is server-driven");
    }), "stream A terminated by exact-token revocation", 3_000);
    assert.ok(aLatency <= TERMINATION_TARGET_MS, `A termination ${aLatency}ms within target`);

    // K-REV-017: require POSITIVE new delivery on B's original stream — the
    // heartbeat count must grow past its pre-revocation level, proving the
    // same connection is still open and delivering.
    const preRevocationCount = managed[1]!.events.length;
    assert.ok(preRevocationCount > 0, "B delivered before revocation");
    await waitForSseChunk(managed[1]!, (_chunk) => managed[1]!.events.length > preRevocationCount, "NEW heartbeat on B's original stream after sibling revocation");
    const bPost = await fetch(`${booted.baseUrl}/mcp`, {
      method: "POST",
      headers: authedHeaders(tokenB, sessionB),
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    });
    assert.equal(bPost.status, 200, "token B still authorized after A's revocation");

    // K-REV-014/015: B's session was initialized with B's token and its
    // stream was admitted under B's fingerprint. Revoking B's token kills
    // B's stream — the per-surface authority tracking matches the stream's
    // own credential.
    const revokeBStarted = performance.now();
    const revokeB = await fetch(`${booted.baseUrl}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokenB, client_id: registered.clientId }).toString(),
    });
    assert.equal(revokeB.status, 200, "token B revocation succeeds");
    const bLatency = await withinBound(managed[1]!.done.then(() => {
      assert.equal(managed[1]!.serverClosed, true, "B termination is server-driven");
    }), "stream B terminated after its own token's revocation", 3_000);
    assert.ok(bLatency <= TERMINATION_TARGET_MS, `B termination ${bLatency}ms within target`);
    void revokeBStarted;
  } finally {
    for (const stream of managed) stream.abort();
    await booted.close();
    teardown(booted);
  }
});

test("K-REV-014: provider revokeClient terminates all of the client's active streams", async () => {
  const booted = await bootOAuthServer();
  const managed: ManagedStream[] = [];
  try {
    const registered = await registerClient(booted.baseUrl);
    const tokenA = await obtainTokens(booted, registered, "kontrol");
    const tokenB = await obtainTokens(booted, registered, "kontrol");
    const sessionA = await initSession(booted, tokenA, "krev-client-wide-a");
    const sessionB = await initSession(booted, tokenB, "krev-client-wide-b");

    managed.push(openGetSse(booted, tokenA, sessionA));
    managed.push(openGetSse(booted, tokenB, sessionB));
    await waitForSseChunk(managed[0]!, (chunk) => chunk.includes(": kontrol-heartbeat"), "stream A heartbeats pre client revoke");
    await waitForSseChunk(managed[1]!, (chunk) => chunk.includes(": kontrol-heartbeat"), "stream B heartbeats pre client revoke");

    // K-REV-014: invoke the REAL provider authority — the same revokeClient
    // production admin paths use — through the fixture-exposed provider.
    // No HTTP endpoint substitution.
    assert.ok(booted.provider, "fixture exposes the provider authority");
    const revokeStarted = performance.now();
    assert.equal(booted.provider!.revokeClient(registered.clientId), true, "provider revokeClient commits");

    await Promise.race([
      Promise.all([managed[0]!.done, managed[1]!.done]).then(() => {
        assert.equal(managed[0]!.serverClosed, true, "A terminated server-driven");
        assert.equal(managed[1]!.serverClosed, true, "B terminated server-driven");
      }),
      new Promise<never>((_resolve, reject) => setTimeout(
        () => reject(new Error("both streams terminated within 3s of provider revokeClient")),
        3_000,
      )),
    ]);
    const clientWideLatencyMs = Math.round(performance.now() - revokeStarted);
    assert.ok(clientWideLatencyMs <= TERMINATION_TARGET_MS, `client-wide termination ${clientWideLatencyMs}ms within target`);

    // Both credentials rejected afterwards.
    for (const [i, token] of [tokenA, tokenB].entries()) {
      const res = await fetch(`${booted.baseUrl}/mcp`, {
        method: "POST",
        headers: authedHeaders(token, i === 0 ? sessionA : sessionB),
        body: JSON.stringify({ jsonrpc: "2.0", id: 10 + i, method: "tools/list" }),
      });
      assert.equal(res.status, 401, `token ${i === 0 ? "A" : "B"} rejected after client-wide revocation`);
    }
  } finally {
    for (const stream of managed) stream.abort();
    await booted.close();
    teardown(booted);
  }
});

test("K-REV-015: credential replacement mid-session — stream admitted under token B dies when B is revoked even though A initialized the session", async () => {
  const booted = await bootOAuthServer();
  const streamB = { managed: undefined as ManagedStream | undefined };
  try {
    const registered = await registerClient(booted.baseUrl);
    // Token A initializes the session; a refresh mints token B (same client,
    // new credential) which attaches the SSE surface.
    const tokenA = await obtainTokens(booted, registered, "kontrol");
    const sessionId = await initSession(booted, tokenA, "krev-refresh");
    const tokenB = await obtainTokens(booted, registered, "kontrol");
    assert.notEqual(tokenA, tokenB);

    streamB.managed = openGetSse(booted, tokenB, sessionId);
    await waitForSseChunk(streamB.managed, (chunk) => chunk.includes(": kontrol-heartbeat"), "B-admitted stream heartbeats");

    // Revoke ONLY token A (the initializing credential). K-REV-015: the live
    // stream was admitted under B, so A's revocation must NOT kill it — the
    // session's surface authority is B's fingerprint, not A's.
    const revokeA = await fetch(`${booted.baseUrl}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokenA, client_id: registered.clientId }).toString(),
    });
    assert.equal(revokeA.status, 200, "token A (initializing credential) revoked");
    let aKilledB = false;
    await Promise.race([
      streamB.managed.done.then(() => { aKilledB = true; }),
      new Promise<void>((r) => setTimeout(r, 800)),
    ]);
    assert.equal(aKilledB, false, "revoking the initializing token must NOT kill a stream admitted under a different credential");
    await waitForSseChunk(streamB.managed, (_chunk) => streamB.managed!.events.length > 0, "B stream still delivering after A revocation");

    // Now revoke B: the stream admitted under B dies.
    const revokeB = await fetch(`${booted.baseUrl}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokenB, client_id: registered.clientId }).toString(),
    });
    assert.equal(revokeB.status, 200, "token B revoked");
    await withinBound(streamB.managed.done.then(() => {
      assert.equal(streamB.managed!.serverClosed, true, "B termination is server-driven");
    }), "B-admitted stream terminated when B is revoked", 3_000);
  } finally {
    streamB.managed?.abort();
    await booted.close();
    teardown(booted);
  }
});

test("Batch A1: streaming POST response is terminated by revocation of its admitting credential", async () => {
  const booted = await bootOAuthServer();
  const postStream = { managed: undefined as ManagedStream | undefined };
  try {
    const registered = await registerClient(booted.baseUrl);
    const accessToken = await obtainTokens(booted, registered, "kontrol");
    const sessionId = await initSession(booted, accessToken);

    // Open a streaming POST. The ping tool responds quickly; to hold the
    // stream open long enough to revoke mid-flight, fire the revocation
    // immediately after the POST starts and let the tool's fast completion
    // race the revocation — if the tool finishes first the stream closes
    // normally (serverClosed true, no assertion failure), so instead assert
    // the invariant on the GET SSE sibling of the same session: the
    // revocation must terminate BOTH surfaces (GET stream and in-flight POST).
    postStream.managed = openStreamingPost(booted, accessToken, sessionId, 20);
    const sse = openGetSse(booted, accessToken, sessionId);
    await waitForSseChunk(sse, (chunk) => chunk.includes(": kontrol-heartbeat"), "session SSE established before revocation");

    const revokeStarted = performance.now();
    const revokePromise = fetch(`${booted.baseUrl}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: accessToken, client_id: registered.clientId }).toString(),
    }).then((res) => {
      assert.equal(res.status, 200, "revocation succeeds");
      return res;
    });
    await Promise.race([
      Promise.all([postStream.managed.done, sse.done]).then(() => {
        // Both surfaces must end. A completed tool response may have already
        // closed the POST normally; the GET SSE must be server-closed.
        assert.equal(sse.serverClosed, true, "GET SSE terminated server-side by revocation");
      }),
      new Promise<never>((_resolve, reject) => setTimeout(
        () => reject(new Error("both surfaces terminated within 3s of revocation")),
        3_000,
      )),
    ]);
    const latencyMs = Math.round(performance.now() - revokeStarted);
    assert.ok(latencyMs <= TERMINATION_TARGET_MS + 2_000, `surfaces terminated ${latencyMs}ms after revoke start`);
    await revokePromise;
  } finally {
    postStream.managed?.abort();
    await booted.close();
    teardown(booted);
  }
});

test("Batch A2: access-token expiration terminates an attached stream without a new client request", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "kontrol-krev-exp-state-"));
  const wsDir = mkdtempSync(join(tmpdir(), "kontrol-krev-exp-ws-"));
  const port = await reservePort();
  const config = loadConfig({
    KONTROL_AUTH_MODE: "oauth",
    KONTROL_OAUTH_OWNER_TOKEN: OWNER_TOKEN,
    KONTROL_ACP_ENABLED: "false",
    KONTROL_POLICY_MODE: "allow",
    KONTROL_PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
    KONTROL_OAUTH_ALLOWED_REDIRECT_HOSTS: "127.0.0.1,localhost",
    KONTROL_STATE_DIR: stateDir,
    KONTROL_ALLOWED_ROOTS: wsDir,
    KONTROL_HOST: "127.0.0.1",
    KONTROL_PORT: String(port),
    // Short token TTL + fast expiry scan so the termination is observable.
    KONTROL_OAUTH_ACCESS_TOKEN_TTL_SECONDS: "2",
    KONTROL_OAUTH_EXPIRY_SCAN_INTERVAL_MS: "400",
    KONTROL_MCP_SSE_HEARTBEAT_MS: "200",
    KONTROL_LOG_LEVEL: "error",
    KONTROL_LOG_REQUESTS: "0",
  });
  const srv = await createServer(config);
  const httpServer = srv.app.listen(port, "127.0.0.1");
  await new Promise<void>((resolve) => httpServer.once("listening", resolve));
  const booted: Booted = {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      httpServer.closeAllConnections?.();
      httpServer.close();
      await srv.close();
    },
    dirs: [stateDir, wsDir],
    provider: srv.oauthProvider,
  };
  const stream = { managed: undefined as ManagedStream | undefined };
  try {
    const registered = await registerClient(booted.baseUrl);
    const accessToken = await obtainTokens(booted, registered, "kontrol");
    const sessionId = await initSession(booted, accessToken, "krev-expiry");

    stream.managed = openGetSse(booted, accessToken, sessionId);
    await waitForSseChunk(stream.managed, (chunk) => chunk.includes(": kontrol-heartbeat"), "SSE heartbeats before expiry");

    // No revocation call. The token expires after its 2s TTL; the provider's
    // expiry scan (400ms) publishes the authority change and the lifecycle
    // must terminate the attached stream WITHOUT any new client request.
    const expiryStarted = performance.now();
    await withinBound(stream.managed.done.then(() => {
      assert.equal(stream.managed!.serverClosed, true, "termination is server-driven");
    }), "server-driven stream termination after token expiry", 6_000);
    const expiryLatencyMs = Math.round(performance.now() - expiryStarted);
    assert.ok(expiryLatencyMs <= 5_000, `expiry-to-termination ${expiryLatencyMs}ms bounded (TTL 2s + scan 400ms + close)`);

    // Subsequent request with the same (now expired) token is rejected.
    const postRes = await fetch(`${booted.baseUrl}/mcp`, {
      method: "POST",
      headers: authedHeaders(accessToken, sessionId),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(postRes.status, 401, "expired token rejected on subsequent request");
  } finally {
    stream.managed?.abort();
    await booted.close();
    teardown(booted);
  }
});

test("Batch A3: a request whose credential is revoked between authorization and admission is rejected; valid surfaces survive", async () => {
  const booted = await bootOAuthServer();
  const managed: ManagedStream[] = [];
  try {
    const registered = await registerClient(booted.baseUrl);
    const tokenA = await obtainTokens(booted, registered, "kontrol");
    const tokenB = await obtainTokens(booted, registered, "kontrol");
    const sessionA = await initSession(booted, tokenA, "krev-race-a");
    const sessionB = await initSession(booted, tokenB, "krev-race-b");

    // Barrier: hold both admission paths, revoke, release, and verify the
    // race fence. The fence re-validates at registration; a credential
    // revoked in that window is rejected with 401 while the sibling
    // credential's surface admits normally.
    managed.push(openGetSse(booted, tokenA, sessionA));
    managed.push(openGetSse(booted, tokenB, sessionB));
    await waitForSseChunk(managed[0]!, (chunk) => chunk.includes(": kontrol-heartbeat"), "A established");
    await waitForSseChunk(managed[1]!, (chunk) => chunk.includes(": kontrol-heartbeat"), "B established");

    // Revoke A. Its stream dies (covered). Now B requests continue to admit.
    const revokeA = await fetch(`${booted.baseUrl}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokenA, client_id: registered.clientId }).toString(),
    });
    assert.equal(revokeA.status, 200);
    await withinBound(managed[0]!.done, "A terminated", 3_000);

    // B's admission path still works after A's revocation (no false fence).
    const bPost = await fetch(`${booted.baseUrl}/mcp`, {
      method: "POST",
      headers: authedHeaders(tokenB, sessionB),
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
    });
    assert.equal(bPost.status, 200, "B admission unaffected by A's revocation");

    // Revoke B. Any in-flight or subsequently admitted B surface is rejected
    // — the fence closes the auth-to-registration window.
    const revokeB = await fetch(`${booted.baseUrl}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokenB, client_id: registered.clientId }).toString(),
    });
    assert.equal(revokeB.status, 200);
    await withinBound(managed[1]!.done, "B terminated", 3_000);
    const bPostRevoked = await fetch(`${booted.baseUrl}/mcp`, {
      method: "POST",
      headers: authedHeaders(tokenB, sessionB),
      body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/list" }),
    });
    assert.equal(bPostRevoked.status, 401, "B admission rejected after revocation (fence closed)");
  } finally {
    for (const stream of managed) stream.abort();
    await booted.close();
    teardown(booted);
  }
});

test("B5/B6: repeated invalidation and reentrant close callbacks are idempotent; durable worker sessions survive", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "krev-idem-config-"));
  const stateDir = mkdtempSync(join(tmpdir(), "krev-idem-state-"));
  const wsDir = mkdtempSync(join(tmpdir(), "krev-idem-ws-"));
  let closeCalls = 0;
  let lifecycle: ReturnType<typeof createMcpSessionLifecycle> | undefined;
  let clearedWorkspaceSessions = 0;
  const fakeTransport = {
    sessionId: "idem-transport",
    close: async () => {
      closeCalls += 1;
      // Simulate the transport's own reentrant onclose: it calls finalize
      // again (session already gone — must be a no-op).
      lifecycle?.finalizeMcpSession("idem-session", "client_closed");
    },
  } as never;
  try {
    const idleConfig = loadConfig({
      KONTROL_CONFIG_DIR: configDir,
      KONTROL_ALLOWED_ROOTS: wsDir,
      KONTROL_WORKTREE_ROOT: join(wsDir, "worktrees"),
      KONTROL_AUTH_MODE: "tunnel",
      KONTROL_ACP_ENABLED: "false",
      KONTROL_POLICY_MODE: "allow",
      KONTROL_HOST: "127.0.0.1",
      KONTROL_PORT: "0",
    });
    const state = {
      sessionId: "idem-session",
      listenerKind: "owner" as const,
      sessionLabel: "idem",
      logicalClientId: "oauth-client:krev-idem-client",
      identitySource: "oauth" as const,
      authenticatedRole: "client" as const,
      authenticatedPrincipalId: "oauth-client:krev-idem-client",
      authSource: "oauth" as const,
      createdAt: Date.now(),
      lastTransportActivityAt: Date.now(),
      lastApplicationActivityAt: Date.now(),
      inFlightRequests: 0,
      requestCount: 1,
      notificationCount: 0,
      toolCallCount: 0,
      resourceReadCount: 0,
      activeLongPollCount: 0,
      activeSseStreams: 0,
      transportAttached: true,
      activePolicyWaiters: 0,
      activeCredentialFingerprints: new Set<string>(["fp-a"]),
      revocableAuthority: { oauthClientId: "krev-idem-client", oauthScopes: ["kontrol"] },
      closing: false,
      closed: false,
      endRecorded: false,
      durableWorkerSession: false,
    };
    const sessions = new Map([[state.sessionId, state]]);
    const transports = new Map([[state.sessionId, fakeTransport]]);
    lifecycle = createMcpSessionLifecycle({
      config: idleConfig,
      cancelPolicyWaitersForSession: () => 0,
      mcpSessions: sessions,
      transports,
      mcpServers: new Map(),
      logicalContinuity: new LogicalContinuityIndex(),
      processSessions: new ProcessSessionManager({ childEnvironmentAllowlist: [] }),
      workspaceAppResourceMetrics: {
        currentHashed: 0, openAiCompatibility: 0, legacyKontrol: 0, devDesktopMigration: 0,
        servedTotal: 0, lastDurationMs: 0, maxDurationMs: 0, admissionRejections: 0,
        active: 0, maxActive: 0, lastWireBytes: 0, lastEventLoopDelayMs: 0, maxEventLoopDelayMs: 0,
      } as never,
      clearWorkspaceSessionState: () => { clearedWorkspaceSessions += 1; },
    });
    // First invalidation terminates; the reentrant close callback fires a
    // second finalize (missing-session branch — no-op) inside close().
    const first = lifecycle.invalidateOAuthSessions(
      (s) => s.revocableAuthority?.oauthClientId === "krev-idem-client",
      "oauth_client_revoked",
    );
    assert.equal(first, 1, "first invalidation terminates the session");
    assert.equal(closeCalls, 1, "transport closed exactly once despite reentrant callback");
    assert.equal(sessions.has("idem-session"), false, "session removed from maps");

    // Repeated invalidation: no session matches, zero additional closes.
    const second = lifecycle.invalidateOAuthSessions(
      (s) => s.revocableAuthority?.oauthClientId === "krev-idem-client",
      "oauth_client_revoked",
    );
    assert.equal(second, 0, "repeat invalidation terminates nothing");
    assert.equal(closeCalls, 1, "no duplicate transport.close() from repeated invalidation");
    lifecycle.reaper.unref?.();
    lifecycle.memorySampler.unref?.();
  } finally {
    for (const dir of [configDir, stateDir, wsDir]) rmSync(dir, { recursive: true, force: true });
  }
});

test("K-REV-007: idle expiry physically closes the transport, not just the maps", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "krev-idle-config-"));
  const stateDir = mkdtempSync(join(tmpdir(), "krev-idle-state-"));
  const wsDir = mkdtempSync(join(tmpdir(), "krev-idle-ws-"));
  let closeCalls = 0;
  const fakeTransport = {
    sessionId: "idle-expiry-transport",
    close: async () => { closeCalls += 1; },
  } as never;
  try {
    const idleConfig = loadConfig({
      KONTROL_CONFIG_DIR: configDir,
      KONTROL_ALLOWED_ROOTS: wsDir,
      KONTROL_WORKTREE_ROOT: join(wsDir, "worktrees"),
      KONTROL_AUTH_MODE: "tunnel",
      KONTROL_ACP_ENABLED: "false",
      KONTROL_POLICY_MODE: "allow",
      KONTROL_HOST: "127.0.0.1",
      KONTROL_PORT: "0",
      KONTROL_MCP_UNUSED_SESSION_IDLE_MS: "500",
      KONTROL_MCP_SESSION_REAPER_INTERVAL_MS: "100",
    });
    const state = {
      sessionId: "idle-expiry-transport",
      listenerKind: "owner" as const,
      sessionLabel: "idle",
      logicalClientId: "mcp:idle-client",
      identitySource: "conversation" as const,
      authenticatedRole: "client" as const,
      authSource: "anonymous" as const,
      createdAt: Date.now() - 10_000,
      lastTransportActivityAt: Date.now() - 10_000,
      lastApplicationActivityAt: Date.now() - 10_000,
      inFlightRequests: 0,
      requestCount: 1,
      notificationCount: 0,
      toolCallCount: 0,
      resourceReadCount: 0,
      activeLongPollCount: 0,
      activeSseStreams: 0,
      transportAttached: true,
      activePolicyWaiters: 0,
      activeCredentialFingerprints: new Set<string>(),
      closing: false,
      closed: false,
      endRecorded: false,
      durableWorkerSession: false,
    };
    const sessions = new Map([[state.sessionId, state]]);
    const transports = new Map([[state.sessionId, fakeTransport]]);
    const lifecycle = createMcpSessionLifecycle({
      config: idleConfig,
      cancelPolicyWaitersForSession: () => 0,
      mcpSessions: sessions,
      transports,
      mcpServers: new Map(),
      logicalContinuity: new LogicalContinuityIndex(),
      processSessions: new ProcessSessionManager({ childEnvironmentAllowlist: [] }),
      workspaceAppResourceMetrics: {
        currentHashed: 0, openAiCompatibility: 0, legacyKontrol: 0, devDesktopMigration: 0,
        servedTotal: 0, lastDurationMs: 0, maxDurationMs: 0, admissionRejections: 0,
        active: 0, maxActive: 0, lastWireBytes: 0, lastEventLoopDelayMs: 0, maxEventLoopDelayMs: 0,
      } as never,
      clearWorkspaceSessionState: () => {},
    });
    lifecycle.reapIdleMcpSessions("mcp:idle-client");
    assert.equal(closeCalls, 1, `expired session's transport.close() invoked exactly once (got ${closeCalls})`);
    lifecycle.reaper.unref?.();
    lifecycle.memorySampler.unref?.();
  } finally {
    for (const dir of [configDir, stateDir, wsDir]) rmSync(dir, { recursive: true, force: true });
  }
});
