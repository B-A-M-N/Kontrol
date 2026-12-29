import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import Database from "better-sqlite3";
import { AcpDispatchError, authHeadersForAgent, callRemoteAgent, dispatchToPeer, lookupPeerDispatch, probeAgent, selectHealthyAgent } from "./acp-gateway.js";
import { createAcpServer } from "./acp-server.js";
import { openDatabase, databasePath } from "./db/client.js";
import { createAgentRegistryManager } from "./acp-registry.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { createCancellationService } from "./review-workflow/cancellation-service.js";
import { createContinuationManager } from "./continuation.js";
import { createEventStore } from "./event-log.js";

const TEST_WORKSPACE_ROOT = typeof realpathSync.native === "function" ? realpathSync.native(tmpdir()) : realpathSync(tmpdir());

function seedWorkspace(dir: string, id: string): void {
  const db = new Database(databasePath(dir));
  db.pragma("foreign_keys = OFF");
  db.prepare(
    `insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) ` +
    `values (?, ?, 'active', 'checkout', 'false', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')`,
  ).run(id, TEST_WORKSPACE_ROOT);
  db.close();
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown> : {};
}

async function listen(server: Server, host: string): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const addr = server.address();
  return typeof addr === "object" && addr ? addr.port : 0;
}

const servers: Server[] = [];
const tempDirs: string[] = [];

try {
  assert.deepEqual(authHeadersForAgent("http://127.0.0.1:9877", "secret"), {
    Authorization: "Bearer secret",
  });
  assert.deepEqual(authHeadersForAgent("http://0.0.0.0:9877", "secret"), {});
  assert.deepEqual(authHeadersForAgent("https://agent.example.test", "secret"), {});
  const unsupportedProbe = await probeAgent("stdio://agent");
  assert.equal(unsupportedProbe.healthy, false, "non-HTTP ACP transports are not dispatchable by the HTTP gateway");
  assert.equal(unsupportedProbe.status, 0);
  assert.match(unsupportedProbe.note ?? "", /unsupported probe transport/);

  {
    const originalFetch = globalThis.fetch;
    const request = {
      agentUrl: "http://127.0.0.1:9877",
      body: {
        session_id: "work-session-1",
        dispatch_idempotency_key: "dispatch-1",
      },
    };
    try {
      for (const body of ["", "not-json", JSON.stringify({ accepted: true, status: "running" })]) {
        globalThis.fetch = (async () => new Response(body, { status: 202 })) as typeof fetch;
        await assert.rejects(
          dispatchToPeer(request),
          (error: unknown) => error instanceof AcpDispatchError && error.certainty === "uncertain",
          "empty, invalid JSON, and incomplete success bodies leave dispatch uncertain",
        );
      }

      globalThis.fetch = (async () => new Response(JSON.stringify({
        run_id: "remote-1",
        remote_run_id: "different-run",
        accepted: true,
        status: "running",
      }), { status: 202 })) as typeof fetch;
      await assert.rejects(
        dispatchToPeer(request),
        (error: unknown) => error instanceof AcpDispatchError && error.certainty === "uncertain",
        "conflicting remote IDs cannot be treated as accepted",
      );

      globalThis.fetch = (async () => new Response(JSON.stringify({
        run_id: "remote-1",
        accepted: true,
        status: "running",
        dispatch_idempotency_key: "another-dispatch",
      }), { status: 202 })) as typeof fetch;
      await assert.rejects(
        dispatchToPeer(request),
        (error: unknown) => error instanceof AcpDispatchError && error.certainty === "uncertain",
        "a mismatched dispatch key cannot bind the response to this request",
      );

      globalThis.fetch = (async () => new Response(JSON.stringify({
        run_id: "remote-1",
        accepted: true,
        status: "running",
      }), { status: 202 })) as typeof fetch;
      await assert.rejects(
        dispatchToPeer(request),
        (error: unknown) => error instanceof AcpDispatchError && error.certainty === "uncertain",
        "a successful response must echo the dispatch key when the adapter protocol received one",
      );

      const grant = { signature: "test-grant-signature", expiresAt: Date.now() + 60_000, networkPolicy: "disabled" as const };
      const readOnlyRequest = {
        agentUrl: request.agentUrl,
        body: {
          ...request.body,
          workspace_session_id: "workspace-1",
          parent_run_id: "kontrol-run-1",
          attempt_number: 2,
          read_only_execution_grant: grant,
        },
      };
      const executionReceipt = {
        mode: "read_only_audit",
        execution_grant: grant,
        issuer: "kontrol",
        work_session_id: "work-session-1",
        workspace_session_id: "workspace-1",
        parent_run_id: "kontrol-run-1",
        remote_run_id: "remote-read-only",
        attempt_number: 2,
        dispatch_idempotency_key: "dispatch-1",
        grant_expires_at: grant.expiresAt,
        grant_fingerprint: createHash("sha256").update(grant.signature).digest("hex"),
        network_policy: grant.networkPolicy,
        confinement: "bubblewrap-read-only-workspace-no-network",
      };
      globalThis.fetch = (async () => new Response(JSON.stringify({
        run_id: "remote-read-only",
        accepted: true,
        status: "running",
        dispatch_idempotency_key: "dispatch-1",
        execution_receipt: executionReceipt,
      }), { status: 202 })) as typeof fetch;
      const readOnlyAccepted = await dispatchToPeer(readOnlyRequest);
      assert.deepEqual(readOnlyAccepted.executionReceipt, executionReceipt,
        "read-only acceptance requires a receipt correlated to the signed grant and current attempt");
      globalThis.fetch = (async () => new Response(JSON.stringify({
        run_id: "remote-read-only",
        accepted: true,
        status: "running",
        dispatch_idempotency_key: "dispatch-1",
        execution_receipt: { ...executionReceipt, network_policy: "host", confinement: "bubblewrap-read-only-workspace-host-network" },
      }), { status: 202 })) as typeof fetch;
      await assert.rejects(
        dispatchToPeer(readOnlyRequest),
        (error: unknown) => error instanceof AcpDispatchError && error.certainty === "uncertain",
        "an execution receipt cannot claim a network policy different from the signed grant",
      );
      globalThis.fetch = (async () => new Response(JSON.stringify({
        run_id: "remote-read-only",
        accepted: true,
        status: "running",
        dispatch_idempotency_key: "dispatch-1",
      }), { status: 202 })) as typeof fetch;
      await assert.rejects(
        dispatchToPeer(readOnlyRequest),
        (error: unknown) => error instanceof AcpDispatchError && error.certainty === "uncertain",
        "a read-only adapter response without an execution receipt remains uncertain",
      );
      globalThis.fetch = (async () => new Response(JSON.stringify({
        run_id: "remote-read-only",
        remote_run_id: "remote-read-only",
        accepted: true,
        status: "running",
        dispatch_idempotency_key: "dispatch-1",
        execution_receipt: executionReceipt,
      }), { status: 200 })) as typeof fetch;
      const recoveredReadOnly = await lookupPeerDispatch({
        agentUrl: request.agentUrl,
        dispatchIdempotencyKey: "dispatch-1",
        requireExecutionReceipt: true,
        expectedReceipt: {
          workSessionId: "work-session-1",
          workspaceSessionId: "workspace-1",
          parentRunId: "kontrol-run-1",
          attemptNumber: 2,
          dispatchIdempotencyKey: "dispatch-1",
        },
      });
      assert.equal(recoveredReadOnly.status, "found");
      assert.deepEqual(recoveredReadOnly.executionReceipt, executionReceipt,
        "adapter restart lookup restores only the correlated read-only execution receipt");

      globalThis.fetch = (async () => new Response(JSON.stringify({
        error: { code: "duplicate_session" },
        run_id: "remote-1",
        work_session_id: "work-session-1",
        dispatch_idempotency_key: "dispatch-1",
      }), { status: 409 })) as typeof fetch;
      const duplicate = await dispatchToPeer(request);
      assert.equal(duplicate.body.accepted, true, "only an exact duplicate-session receipt can recover acceptance");
      assert.equal(duplicate.body.run_id, "remote-1");

      globalThis.fetch = (async () => new Response(JSON.stringify({
        error: { code: "duplicate_session" },
        run_id: "remote-1",
        work_session_id: "work-session-1",
        dispatch_idempotency_key: "wrong-dispatch",
      }), { status: 409 })) as typeof fetch;
      await assert.rejects(
        dispatchToPeer(request),
        (error: unknown) => error instanceof AcpDispatchError && error.certainty === "uncertain",
        "uncorrelated duplicate-session conflicts remain unresolved",
      );

      globalThis.fetch = (async () => new Response(JSON.stringify({
        error: { code: "duplicate_session" },
        run_id: "remote-1",
        dispatch_idempotency_key: "dispatch-1",
      }), { status: 409 })) as typeof fetch;
      await assert.rejects(
        dispatchToPeer(request),
        (error: unknown) => error instanceof AcpDispatchError && error.certainty === "uncertain",
        "a duplicate-session response without matching work-session identity is not acceptance evidence",
      );

      globalThis.fetch = (async () => new Response(JSON.stringify({ error: { code: "workspace_lease_lost" } }), { status: 409 })) as typeof fetch;
      await assert.rejects(
        dispatchToPeer(request),
        (error: unknown) => error instanceof AcpDispatchError && error.certainty === "rejected",
        "a structured workspace lease loss proves the dispatch was rejected",
      );

      globalThis.fetch = (async () => new Response("", { status: 202 })) as typeof fetch;
      const root = await mkdtemp(join(tmpdir(), "kontrol-acp-malformed-acceptance-"));
      tempDirs.push(root);
      const db = openDatabase(root);
      seedWorkspace(root, "ws-malformed-acceptance");
      const workSessions = createWorkSessionManager(db);
      const agentRegistry = createAgentRegistryManager(db);
      const workSession = workSessions.create({ workspaceSessionId: "ws-malformed-acceptance", submittedBy: "test" });
      const result = await callRemoteAgent({
        agentRegistry,
        workspaces: { getWorkspace: () => ({ id: "ws-malformed-acceptance", root: TEST_WORKSPACE_ROOT, mode: "checkout" }) } as any,
        workSessions,
        adapterSecret: "secret",
      }, {
        agentUrl: "http://127.0.0.1:9877",
        agentName: "remote-agent",
        agentId: "agent-malformed",
        task: "do not falsely mark this active",
        workspaceSessionId: "ws-malformed-acceptance",
        workSessionId: workSession.id,
        dispatchIdempotencyKey: "dispatch-malformed-acceptance",
        mode: "async",
        fireAndForget: true,
      });
      assert.equal(result.status, "uncertain");
      assert.equal(agentRegistry.getRun(result.runId)?.status, "dispatch_uncertain",
        "a malformed successful HTTP response cannot falsely mark the logical run active");
      assert.equal(agentRegistry.getDispatchAttemptByIdempotencyKey("dispatch-malformed-acceptance")?.status, "uncertain");
      workSessions.close();
      agentRegistry.close();
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  {
    const probeServer = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, ready: true }));
      } else if (req.method === "GET" && req.url?.startsWith("/runs/by-dispatch-id/")) {
        res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { code: "not_found" } }));
      } else res.writeHead(404).end();
    });
    servers.push(probeServer);
    const port = await listen(probeServer, "127.0.0.1");
    const url = `http://127.0.0.1:${port}`;
    const candidates = [
      { id: "generic-id", name: "registered-acp-harness", url, role: "agent", capabilities: ["acp"] },
      { id: "codex-id", name: "codex", url, role: "agent", capabilities: ["native:openai"] },
      { id: "reviewer-id", name: "reviewer-only", url, role: "reviewer", capabilities: ["native:openai"] },
    ] as any;
    const native = await selectHealthyAgent(candidates, { role: "agent", clientPlatformHint: "ChatGPT OpenAI" });
    assert.equal(native.agent?.name, "codex", "ChatGPT/OpenAI prefers its registered native harness");
    const fallback = await selectHealthyAgent([candidates[0], candidates[2]], { role: "agent", clientPlatformHint: "ChatGPT OpenAI" });
    assert.equal(fallback.agent?.name, "registered-acp-harness", "any healthy registered ACP agent remains an eligible fallback");
    const explicit = await selectHealthyAgent(candidates, { role: "agent", name: "registered-acp-harness", clientPlatformHint: "ChatGPT OpenAI" });
    assert.equal(explicit.agent?.name, "registered-acp-harness", "an explicit registered harness choice overrides platform preference");
  }

  {
    let postAuth: string | undefined;
    const server = createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "GET" && req.url === "/runs") {
        res.writeHead(405).end();
        return;
      }
      if (req.method === "POST" && req.url === "/runs") {
        postAuth = req.headers.authorization;
        await readJson(req);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ run_id: "remote-loopback", accepted: true, status: "running", output: [] }));
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(server);
    const port = await listen(server, "127.0.0.1");
    const result = await dispatchToPeer({
      agentUrl: `http://127.0.0.1:${port}`,
      adapterSecret: "secret",
      body: { agent_name: "local", input: [] },
    });
    assert.equal(result.status, 202);
    assert.equal(postAuth, "Bearer secret", "loopback dispatch includes shared bearer");
  }

  {
    const server = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/runs/by-dispatch-id/")) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(server);
    const port = await listen(server, "0.0.0.0");
    const probe = await probeAgent(`http://0.0.0.0:${port}`, "secret");
    assert.equal(probe.healthy, false, "non-loopback 401 is not dispatchable without peer credentials");
    assert.equal(probe.status, 401);
  }

  {
    const server = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, ready: true }));
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/runs/by-dispatch-id/")) {
        res.writeHead(req.headers.authorization === "Bearer correct-secret" ? 404 : 401, {
          "Content-Type": "application/json",
        }).end(JSON.stringify({ error: { code: req.headers.authorization === "Bearer correct-secret" ? "not_found" : "unauthorized" } }));
        return;
      }
      // An unauthenticated GET 405 is not evidence that the adapter accepts
      // authenticated dispatch requests.
      if (req.method === "GET" && req.url === "/runs") {
        res.writeHead(405).end();
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(server);
    const port = await listen(server, "127.0.0.1");
    const wrongSecret = await probeAgent(`http://127.0.0.1:${port}`, "wrong-secret");
    assert.equal(wrongSecret.healthy, false, "a configured secret is not proof that the peer accepted it");
    assert.equal(wrongSecret.failureCategory, "unauthorized");
    const acceptedSecret = await probeAgent(`http://127.0.0.1:${port}`, "correct-secret");
    assert.equal(acceptedSecret.healthy, true, "authenticated, read-only dispatch lookup proves the adapter contract");
    assert.equal(acceptedSecret.failureCategory, undefined);
    assert.ok(acceptedSecret.checkedAt, "probe evidence is timestamped");
  }

  {
    const server = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "GET" && req.url === "/runs") {
        res.writeHead(405).end();
        return;
      }
      res.writeHead(404, { "Content-Type": "text/html" }).end("not found");
    });
    servers.push(server);
    const port = await listen(server, "127.0.0.1");
    const probe = await probeAgent(`http://127.0.0.1:${port}`, "secret");
    assert.equal(probe.healthy, false, "a bare GET /runs 405 does not prove the dispatch lookup protocol");
    assert.equal(probe.failureCategory, "protocol_incompatible");
  }

  {
    let peerAuth: string | undefined;
    let peerBody: Record<string, unknown> | undefined;
    const peer = createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "GET" && req.url === "/runs") {
        res.writeHead(405).end();
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/runs/by-dispatch-id/")) {
        res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { code: "not_found" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/runs") {
        peerAuth = req.headers.authorization;
        peerBody = await readJson(req);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ run_id: "remote-direct", remote_run_id: "remote-direct", accepted: true, status: "running" }));
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(peer);
    const peerPort = await listen(peer, "0.0.0.0");

    const root = await mkdtemp(join(tmpdir(), "kontrol-acp-gateway-"));
    tempDirs.push(root);
    const db = openDatabase(root);
    seedWorkspace(root, "ws-gateway");
    const workSessions = createWorkSessionManager(db);
    const agentRegistry = createAgentRegistryManager(db);
    const workSession = workSessions.create({ workspaceSessionId: "ws-gateway", submittedBy: "test" });
    agentRegistry.register({
      name: "remote-agent",
      url: `http://0.0.0.0:${peerPort}`,
      role: "agent",
      ttlSeconds: 600,
    });

    const app = express();
    app.use(express.json());
    app.use("/acp", createAcpServer(
      { getWorkspace: () => ({ id: "ws-gateway", root: TEST_WORKSPACE_ROOT, mode: "checkout" }) } as any,
      workSessions,
      agentRegistry,
      "server-secret",
    ));
    const acpServer = app.listen(0, "127.0.0.1");
    servers.push(acpServer);
    await new Promise<void>((resolve) => acpServer.once("listening", resolve));
    const addr = acpServer.address();
    const acpPort = typeof addr === "object" && addr ? addr.port : 0;

    const response = await fetch(`http://127.0.0.1:${acpPort}/acp/runs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer server-secret",
      },
      body: JSON.stringify({
        agent_name: "remote-agent",
        session_id: workSession.id,
        input: [{ parts: [{ content: "hello" }] }],
      }),
    });
    const responseBody = await response.json() as Record<string, unknown>;
    assert.equal(response.status, 202);
    assert.equal(peerAuth, undefined, "direct /acp/runs forwarding does not leak shared bearer to non-loopback peers");
    assert.equal(peerBody?.agent_name, "remote-agent");
    assert.equal(peerBody?.work_session_id, workSession.id);
    assert.equal(peerBody?.workspace_session_id, "ws-gateway");
    assert.equal(peerBody?.workspace_root, TEST_WORKSPACE_ROOT);
    assert.equal(responseBody.remote_run_id, "remote-direct");
    const persistedRun = agentRegistry.getRun(String(responseBody.kontrol_run_id));
    assert.equal(persistedRun?.status, "running", "adapter acceptance keeps logical run running");
    assert.equal(persistedRun?.remoteRunId, "remote-direct");

    workSessions.close();
    agentRegistry.close();
  }

  {
    const root = await mkdtemp(join(tmpdir(), "kontrol-acp-roles-"));
    tempDirs.push(root);
    const db = openDatabase(root);
    seedWorkspace(root, "ws-roles");
    const workSessions = createWorkSessionManager(db);
    const agentRegistry = createAgentRegistryManager(db);
    const run = agentRegistry.createRun({
      agentName: "role-agent",
      workspaceSessionId: "ws-roles",
      workSessionId: "wsess-roles",
      inputPreview: "role test",
      status: "running",
    });

    const app = express();
    app.use(express.json());
    app.use("/acp", createAcpServer(
      { getWorkspace: () => ({ id: "ws-roles", root: TEST_WORKSPACE_ROOT, mode: "checkout" }) } as any,
      workSessions,
      agentRegistry,
      "operator-secret",
      "operator-secret",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "agent-secret",
      "reviewer-secret",
    ));
    const acpServer = app.listen(0, "127.0.0.1");
    servers.push(acpServer);
    await new Promise<void>((resolve) => acpServer.once("listening", resolve));
    const addr = acpServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}/acp`;

    const agentList = await fetch(`${base}/agents`, { headers: { Authorization: "Bearer agent-secret" } });
    assert.equal(agentList.status, 403, "agent secret cannot enumerate registry");
    const reviewerEvent = await fetch(`${base}/runs/${run.runId}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer reviewer-secret" },
      body: JSON.stringify({ type: "started" }),
    });
    assert.equal(reviewerEvent.status, 403, "reviewer secret cannot publish adapter events");
    const operatorRuns = await fetch(`${base}/runs`, { headers: { Authorization: "Bearer operator-secret" } });
    assert.equal(operatorRuns.status, 200, "legacy shared secret acts as operator principal");

    workSessions.close();
    agentRegistry.close();
  }

  {
    const root = await mkdtemp(join(tmpdir(), "kontrol-acp-gateway-terminal-"));
    tempDirs.push(root);
    const db = openDatabase(root);
    seedWorkspace(root, "ws-terminal");
    const workSessions = createWorkSessionManager(db);
    const agentRegistry = createAgentRegistryManager(db);
    const run = agentRegistry.createRun({
      agentName: "remote-agent",
      workspaceSessionId: "ws-terminal",
      workSessionId: "wsess-terminal",
      inputPreview: "resume terminal",
      status: "running",
    });
    agentRegistry.updateRun(run.runId, { status: "cancelled" });

    await assert.rejects(
      () => callRemoteAgent(
        {
          agentRegistry,
          workspaces: { getWorkspace: () => ({ id: "ws-terminal", root: TEST_WORKSPACE_ROOT, mode: "checkout" }) } as any,
          workSessions,
          adapterSecret: "secret",
        },
        {
          agentUrl: "http://127.0.0.1:9",
          agentName: "remote-agent",
          task: "resume",
          existingRunId: run.runId,
          mode: "async",
        },
      ),
      /Cannot resume non-resumable run/,
    );

    const cancellingRun = agentRegistry.createRun({
      agentName: "remote-agent",
      workspaceSessionId: "ws-terminal",
      workSessionId: "wsess-cancelling",
      inputPreview: "must remain fenced",
      status: "cancelling",
    });
    await assert.rejects(
      () => callRemoteAgent(
        {
          agentRegistry,
          workspaces: { getWorkspace: () => ({ id: "ws-terminal", root: TEST_WORKSPACE_ROOT, mode: "checkout" }) } as any,
          workSessions,
          adapterSecret: "secret",
        },
        {
          agentUrl: "http://127.0.0.1:9",
          agentName: "remote-agent",
          task: "resume while cancelling",
          existingRunId: cancellingRun.runId,
          mode: "async",
        },
      ),
      /Cannot resume non-resumable run/,
      "a cancelling logical run cannot be resumed into a new adapter dispatch",
    );

    workSessions.close();
    agentRegistry.close();
  }

  {
    let acceptedBody: Record<string, unknown> | undefined;
    const peer = createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/runs") {
        acceptedBody = await readJson(req);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          run_id: "remote-destination-attempt",
          accepted: true,
          status: "running",
          dispatch_idempotency_key: acceptedBody.dispatch_idempotency_key,
        }));
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(peer);
    const peerPort = await listen(peer, "127.0.0.1");
    const root = await mkdtemp(join(tmpdir(), "kontrol-acp-destination-attempt-"));
    tempDirs.push(root);
    const db = openDatabase(root);
    seedWorkspace(root, "ws-destination-attempt");
    const workSessions = createWorkSessionManager(db);
    const agentRegistry = createAgentRegistryManager(db);
    const workSession = workSessions.create({ workspaceSessionId: "ws-destination-attempt", submittedBy: "test" });
    const originalRun = agentRegistry.createRun({
      agentName: "source-agent",
      agentId: "source-agent-id",
      workspaceSessionId: "ws-destination-attempt",
      workSessionId: workSession.id,
      inputPreview: "original task",
      status: "awaiting_review",
    });
    const destinationKey = "disp-destination-agent-continuation";
    const continued = await callRemoteAgent({
      agentRegistry,
      workspaces: { getWorkspace: () => ({ id: "ws-destination-attempt", root: TEST_WORKSPACE_ROOT, mode: "checkout" }) } as any,
      workSessions,
      adapterSecret: "secret",
    }, {
      agentUrl: `http://127.0.0.1:${peerPort}`,
      agentName: "destination-agent",
      agentId: "destination-agent-id",
      task: "continue with transferred context",
      workspaceSessionId: "ws-destination-attempt",
      workSessionId: workSession.id,
      existingRunId: originalRun.runId,
      continuationId: "continuation-destination-agent",
      dispatchIdempotencyKey: destinationKey,
      mode: "async",
      fireAndForget: true,
    });
    assert.equal(continued.status, "running");
    assert.equal(acceptedBody?.agent_id, "destination-agent-id", "the outbound continuation targets the selected destination identity");
    assert.equal(agentRegistry.getRun(originalRun.runId)?.agentId, "source-agent-id", "the logical run retains immutable origin-agent identity");
    assert.equal(agentRegistry.getDispatchAttemptByIdempotencyKey(destinationKey)?.agentId, "destination-agent-id", "the durable attempt records its destination identity");
    workSessions.close();
    agentRegistry.close();
  }

  {
    const dispatchKey = "disp-response-dropped";
    let acceptedRecord: { run_id: string; dispatch_idempotency_key: string } | undefined;
    let dispatchRequests = 0;
    let remoteExecutions = 0;
    const peer = createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/runs") {
        dispatchRequests += 1;
        const body = await readJson(req);
        if (!acceptedRecord) {
          remoteExecutions += 1;
          acceptedRecord = { run_id: "remote-after-drop", dispatch_idempotency_key: String(body.dispatch_idempotency_key) };
        }
        if (dispatchRequests > 1) {
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ accepted: true, run_id: acceptedRecord.run_id, status: "running", dispatch_idempotency_key: acceptedRecord.dispatch_idempotency_key }));
          return;
        }
        // Model an adapter that persisted/started the real run before the
        // acceptance response was lost at the transport boundary.
        res.destroy();
        return;
      }
      if (req.method === "GET" && req.url === `/runs/by-dispatch-id/${dispatchKey}`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: true, run_id: acceptedRecord?.run_id, status: "running" }));
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(peer);
    const peerPort = await listen(peer, "127.0.0.1");
    const root = await mkdtemp(join(tmpdir(), "kontrol-acp-response-loss-"));
    tempDirs.push(root);
    const db = openDatabase(root);
    seedWorkspace(root, "ws-response-loss");
    const workSessions = createWorkSessionManager(db);
    const agentRegistry = createAgentRegistryManager(db);
    const workSession = workSessions.create({ workspaceSessionId: "ws-response-loss", submittedBy: "test" });
    const gateway = {
      agentRegistry,
      workspaces: { getWorkspace: () => ({ id: "ws-response-loss", root: TEST_WORKSPACE_ROOT, mode: "checkout" }) } as any,
      workSessions,
      adapterSecret: "secret",
    };
    const result = await callRemoteAgent(gateway, {
      agentUrl: `http://127.0.0.1:${peerPort}`,
      agentName: "remote-agent",
      task: "audit after connection loss",
      workspaceSessionId: "ws-response-loss",
      workSessionId: workSession.id,
      dispatchIdempotencyKey: dispatchKey,
      mode: "async",
      fireAndForget: true,
    });
    assert.equal(result.status, "uncertain");
    assert.equal(acceptedRecord?.dispatch_idempotency_key, dispatchKey);
    const uncertainRun = agentRegistry.getRunByDispatchIdempotencyKey(dispatchKey);
    assert.equal(uncertainRun?.status, "dispatch_uncertain");
    assert.equal(uncertainRun?.finishedAt, undefined, "transport uncertainty does not terminally fail the logical run");
    const attempt = agentRegistry.getDispatchAttemptByIdempotencyKey(dispatchKey);
    assert.equal(attempt?.status, "uncertain");

    const lookup = await lookupPeerDispatch({
      agentUrl: `http://127.0.0.1:${peerPort}`,
      adapterSecret: "secret",
      dispatchIdempotencyKey: dispatchKey,
    });
    assert.deepEqual(lookup, { status: "found", remoteRunId: "remote-after-drop", executionStatus: "running" });
    agentRegistry.updateDispatchAttempt(dispatchKey, { status: "accepted", remoteRunId: lookup.remoteRunId });
    agentRegistry.updateRun(uncertainRun!.runId, { status: "running", remoteRunId: lookup.remoteRunId });
    const retried = await callRemoteAgent(gateway, {
      agentUrl: `http://127.0.0.1:${peerPort}`,
      agentName: "remote-agent",
      task: "audit after connection loss",
      workspaceSessionId: "ws-response-loss",
      workSessionId: workSession.id,
      existingRunId: uncertainRun!.runId,
      dispatchIdempotencyKey: dispatchKey,
      mode: "async",
      fireAndForget: true,
    });
    assert.equal(retried.status, "running", "a retry with the same dispatch key reconciles to its accepted worker execution");
    assert.equal(retried.attemptNumber, 1, "a retry preserves the accepted dispatch attempt identity");
    assert.equal(remoteExecutions, 1, "the peer's idempotency boundary creates only one remote execution");
    const submission = workSessions.submitForReview({ workSessionId: workSession.id, diff: "report", snapshotKind: "git", snapshotRef: "snapshot-a" });
    assert.ok(submission.id);
    assert.equal(agentRegistry.getRunByWorkSessionId(workSession.id)?.runId, uncertainRun?.runId,
      "the later submission still correlates to the original logical run after recovery");
    assert.equal(dispatchRequests, 2, "same-identity recovery may repeat the request after reconciliation");
    assert.equal(remoteExecutions, 1, "same-identity recovery does not create a second remote run");
    acceptedRecord = undefined;
    assert.deepEqual(await lookupPeerDispatch({
      agentUrl: `http://127.0.0.1:${peerPort}`,
      adapterSecret: "secret",
      dispatchIdempotencyKey: dispatchKey,
    }), { status: "unknown" }, "an unrecognized successful lookup body remains unresolved");
    workSessions.close();
    agentRegistry.close();
  }

  for (const scenario of ["already-cancelled", "late-terminal", "late-running"] as const) {
    const lateTerminalResponse = scenario === "late-terminal";
    const lateRunning = scenario === "late-running";
    let resolveDispatch: (() => void) | undefined;
    let cancelSeen = false;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const delayedServer = createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200).end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "POST" && req.url === "/runs") {
        const body = await readJson(req);
        markStarted();
        await new Promise<void>((r) => { resolveDispatch = r; });
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          run_id: "remote-delayed",
          accepted: true,
          status: lateTerminalResponse ? "completed" : "running",
          dispatch_idempotency_key: body.dispatch_idempotency_key,
          output: [],
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/runs/remote-delayed/cancel") {
        cancelSeen = true;
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ run_id: "remote-delayed", status: "cancelled" }));
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(delayedServer);
    const delayedPort = await listen(delayedServer, "127.0.0.1");

    const root = await mkdtemp(join(tmpdir(), "kontrol-acp-gateway-race-"));
    tempDirs.push(root);
    const db = openDatabase(root);
    seedWorkspace(root, "ws-race");
    const workSessions = createWorkSessionManager(db);
    const agentRegistry = createAgentRegistryManager(db);
    const workSession = workSessions.create({ workspaceSessionId: "ws-race", submittedBy: "test" });
    const registered = lateRunning ? agentRegistry.register({
      name: "remote-agent", url: `http://127.0.0.1:${delayedPort}`, role: "agent", ttlSeconds: 600,
    }) : undefined;
    const existingRun = lateRunning ? undefined : agentRegistry.createRun({
      agentName: "remote-agent",
      workspaceSessionId: "ws-race",
      workSessionId: workSession.id,
      inputPreview: "race",
      status: "running",
    });

    const workspaces = { getWorkspace: () => ({ id: "ws-race", root: TEST_WORKSPACE_ROOT, mode: "checkout" }) } as any;
    const events = lateRunning ? createEventStore(db) : undefined;
    const continuations = lateRunning ? createContinuationManager(db) : undefined;
    const cancellation = events && continuations ? createCancellationService({
      db, workSessions, eventStore: events, continuationManager: continuations, agentRegistry,
    }) : undefined;
    const child = lateRunning ? workSessions.create({ workspaceSessionId: "ws-race", submittedBy: "test" }) : undefined;
    const childRun = child ? agentRegistry.createRun({ agentName: "remote-agent", agentId: registered?.id,
      workspaceSessionId: "ws-race", workSessionId: child.id, status: "running", remoteRunId: "child-running" }) : undefined;
    if (child && childRun) {
      db.sqlite.prepare("update work_sessions set parent_work_session_id = ? where id = ?").run(workSession.id, child.id);
      agentRegistry.beginDispatchAttempt({ key: "child-attempt", runId: childRun.runId, agentId: registered?.id, attemptNumber: 1 });
      agentRegistry.updateDispatchAttempt("child-attempt", { status: "accepted", remoteRunId: "child-running" });
      const acquired = workSessions.acquireWorkspaceLease({ canonicalRoot: TEST_WORKSPACE_ROOT, workspaceSessionId: "ws-race", workSessionId: workSession.id });
      assert.ok(acquired.acquired);
    }
    const call = callRemoteAgent(
      {
        agentRegistry, workspaces, workSessions, eventStore: events,
        adapterSecret: "secret",
      },
      {
        agentUrl: `http://127.0.0.1:${delayedPort}`,
        agentName: "remote-agent",
        agentId: registered?.id,
        task: lateRunning ? "first dispatch" : "resume",
        workspaceSessionId: "ws-race",
        workSessionId: workSession.id,
        existingRunId: existingRun?.runId,
        mode: "async",
        fireAndForget: true,
      },
    );
    await started;
    const run = agentRegistry.getRunByWorkSessionId(workSession.id)!;
    assert.ok(run);
    const cancellingStatus = scenario === "already-cancelled" ? "cancelled" : "cancelling";
    if (cancellation) {
      assert.equal(cancellation.cancelSession({ sessionId: workSession.id }).status, "cancelling");
      assert.equal(workSessions.get(child!.id)?.status, "cancelling");
      assert.equal(agentRegistry.getRun(run.runId)?.remoteRunId, undefined);
    } else {
      workSessions.updateStatus(workSession.id, cancellingStatus);
      agentRegistry.updateRun(run.runId, { status: cancellingStatus });
    }
    resolveDispatch?.();
    const result = await call;
    assert.equal(result.status, cancellingStatus, "in-flight cancellation retains logical outcome");
    assert.equal(cancelSeen, !lateTerminalResponse, "live accepted remote attempt is cancelled; finished attempt is already quiescent");
    const finalRun = agentRegistry.getRun(run.runId);
    assert.equal(finalRun?.status, cancellingStatus);
    assert.equal(finalRun?.remoteRunId, scenario === "already-cancelled" ? undefined : "remote-delayed");
    if (lateTerminalResponse) assert.ok(finalRun?.finishedAt, "terminal response records current-attempt exit proof");
    if (lateRunning && cancellation && child && childRun && events && registered) {
      const app = express();
      app.use(express.json());
      app.use("/acp", createAcpServer(workspaces, workSessions, agentRegistry, "operator-secret", "secret",
        events, continuations, undefined, cancellation as any, undefined, undefined, "agent-secret", "reviewer-secret", undefined, db));
      const http = app.listen(0, "127.0.0.1");
      servers.push(http);
      await new Promise<void>(resolve => http.once("listening", resolve));
      const address = http.address();
      assert.ok(address && typeof address === "object");
      const attempt = agentRegistry.getLatestDispatchAttemptForRun(run.runId)!;
      assert.equal(attempt.remoteRunId, "remote-delayed");
      const postExit = async (runId: string, sessionId: string, remoteRunId: string, key: string, eventId: string) => {
        const response = await fetch(`http://127.0.0.1:${address.port}/acp/runs/${runId}/events`, {
          method: "POST", headers: { authorization: "Bearer agent-secret", "content-type": "application/json",
            "x-kontrol-agent-id": registered.id, "x-kontrol-agent-credential": registered.agentCredential! },
          body: JSON.stringify({ type: "completed", event_id: eventId, remote_run_id: remoteRunId,
            dispatch_idempotency_key: key, attempt_number: 1, work_session_id: sessionId, agent_id: registered.id }),
        });
        assert.equal(response.status, 202, await response.clone().text());
        assert.equal((await response.json() as any).dispatch_receipt_acknowledged, true);
      };
      await postExit(run.runId, workSession.id, "remote-delayed", attempt.dispatchIdempotencyKey, "late-parent-exit");
      assert.equal(workSessions.get(workSession.id)?.status, "cancelling", "active descendant keeps parent cancelling");
      assert.ok(workSessions.getWorkspaceLeaseForSession(workSession.id), "parent's checkout lease still fenced");
      assert.equal(events.getEventsForSession(workSession.id).some(e => e.type === "agent.run.completed"), false);
      await postExit(childRun.runId, child.id, "child-running", "child-attempt", "late-child-exit");
      assert.equal(workSessions.get(child.id)?.status, "cancelled");
      assert.equal(workSessions.get(workSession.id)?.status, "cancelled", "only quiesced descendants settle cancellation");
      assert.equal(workSessions.getWorkspaceLeaseForSession(workSession.id), undefined);
      events.close();
      continuations?.close?.();
    }

    workSessions.close();
    agentRegistry.close();
  }

  console.log("acp-gateway.test.ts: all assertions passed");
} finally {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch((err) => {
    if (process.platform !== "win32") throw err;
  })));
}
