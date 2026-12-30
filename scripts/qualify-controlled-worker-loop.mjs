#!/usr/bin/env node
/**
 * Real Controlled-Worker Continuation Acceptance Harness (R21-012 / R21-013).
 *
 * Unlike `scripts/qualify-mcp-events-loopback.mjs` (which uses a synthetic
 * in-process driver), this harness spawns a REAL separate deterministic fixture
 * worker child process and drives the entire two-round review loop through
 * Kontrol's actual ACP dispatch, review-workflow, and continuation runtime:
 *
 *   1. Owner dispatches the initial task via Kontrol's real `submit_to_coding_agent`
 *      MCP tool (NO direct `insert into acp_runs`).
 *   2. Kontrol's ACP runtime POSTs `/runs` to the spawned fixture worker child process.
 *   3. The spawned worker ITSELF edits `feature.ts` to version 1 and calls Kontrol's
 *      real MCP `submit_for_review`, then blocks on `await_review_feedback`
 *      (NO harness edits to the workspace!).
 *   4. An enrollment-authenticated external reviewer (subscribed via `mcp_events`
 *      alongside a dead/500 sibling subscriber) receives Round 1's signed wake event,
 *      claims, inspects the packet, and settles `changes_requested`.
 *   5. Kontrol's continuation runtime ITSELF delivers the Round-1 `changes_requested`
 *      continuation to the waiting worker child process (NO harness calls to
 *      `continuations.claim`/`markDelivered`/`markCompleted`).
 *   6. The spawned worker ITSELF reads the feedback, edits `feature.ts` to version 2,
 *      and calls Kontrol's real MCP `submit_for_review` with `continuationId`.
 *   7. The external reviewer receives Round 2's wake event, claims, inspects the
 *      updated packet (`version = 2`), and settles `approve`.
 *
 * Classification: `deterministic_fixture_worker_acceptance`
 * (Distinct from live inference-backed autonomous model execution and from
 * public-origin external-host qualification.)
 *
 * Usage:
 *   node --import tsx scripts/qualify-controlled-worker-loop.mjs [--candidate <artifactDir>] [--json] [--output <path>]
 */
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createAgentRegistryManager } from "../src/acp-registry.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/client.js";
import { createServer } from "../src/server.js";
import { assertArtifactContent } from "../src/release-integrity.js";
import { ExternalReviewerEnrollmentStore } from "../src/reviewer-invocation/enrollment-store.js";
import { createReviewerInvocationDispatcher } from "../src/reviewer-invocation/dispatcher.js";
import { ReviewerInvocationStore } from "../src/reviewer-invocation/invocation-store.js";
import {
  ExternalExecutionObservationStore,
  verifyExternalReviewerRoundTripEvidenceInDb,
} from "../src/qualification/external-reviewer-evidence.js";
import { verifyControlledWorkerCausalChain } from "../src/qualification/worker-loop-assertions.js";

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseSseOrJson(text) {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed);
  }
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  if (dataLines.length === 0) return undefined;
  return JSON.parse(dataLines[dataLines.length - 1]);
}

async function mcpPost(url, headers, body) {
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
  return {
    status: res.status,
    sessionId: res.headers.get("mcp-session-id") ?? undefined,
    body: parseSseOrJson(text),
    rawText: text,
  };
}

async function waitFor(predicate, timeoutMs = 20_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

const FIXTURE_WORKER_SOURCE = `
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const mcpUrl = process.env.KONTROL_OWNER_MCP_URL;
const agentSecret = process.env.KONTROL_ACP_AGENT_SECRET;
const credentialFile = process.env.KONTROL_AGENT_CREDENTIAL_FILE;
const workspaceDir = process.env.KONTROL_WORKSPACE_DIR;
const { signWorkerToken } = await import(pathToFileURL(process.env.KONTROL_WORKER_TOKEN_MODULE).href);

function parseSseOrJson(text) {
  const t = text.trim();
  if (!t) return undefined;
  if (t.startsWith("{") || t.startsWith("[")) return JSON.parse(t);
  const lines = t.split(/\\r?\\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
  return lines.length ? JSON.parse(lines[lines.length - 1]) : undefined;
}

async function mcpCall(workerToken, sessionId, id, method, params) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-kontrol-worker-token": workerToken,
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  };
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await res.text();
  return { status: res.status, sessionId: res.headers.get("mcp-session-id") ?? sessionId, body: parseSseOrJson(text), raw: text };
}

async function executeWorkerRun(body, remoteRunId) {
  try {
    const workSessionId = body.session_id;
    // Report a real adapter started lifecycle event so Kontrol records a live
    // worker heartbeat lease before the worker enters await_review_feedback.
    if (typeof body.parent_run_id === "string" && body.parent_run_id) {
      const origin = new URL(mcpUrl).origin;
      const agentCredential = credentialFile && existsSync(credentialFile) ? readFileSync(credentialFile, "utf8").trim() : "";
      const startedRes = await fetch(origin + "/acp/runs/" + encodeURIComponent(body.parent_run_id) + "/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + agentSecret,
          ...(typeof body.agent_id === "string" ? { "x-kontrol-agent-id": body.agent_id } : {}),
          ...(agentCredential ? { "x-kontrol-agent-credential": agentCredential } : {}),
        },
        body: JSON.stringify({
          type: "started",
          work_session_id: workSessionId,
          remote_run_id: remoteRunId,
          ...(typeof body.attempt_number === "number" ? { attempt_number: body.attempt_number } : {}),
          ...(typeof body.dispatch_idempotency_key === "string" ? { dispatch_idempotency_key: body.dispatch_idempotency_key } : {}),
          ...(typeof body.workspace_lease_nonce === "string" ? { workspace_lease_nonce: body.workspace_lease_nonce } : {}),
        }),
      });
      if (!startedRes.ok) {
        throw new Error("worker started lifecycle event failed: " + startedRes.status + " " + (await startedRes.text()));
      }
    }
    const workerToken = signWorkerToken({
      tokenVersion: 2,
      role: "worker",
      workSessionId,
      workspaceSessionId: body.workspace_session_id,
      ...(typeof body.parent_run_id === "string" ? { runId: body.parent_run_id } : {}),
      ...(typeof body.attempt_number === "number" ? { attemptNumber: body.attempt_number } : {}),
      ...(typeof body.agent_id === "string" ? { agentId: body.agent_id } : {}),
      ...(typeof body.dispatch_idempotency_key === "string" ? { dispatchIdempotencyKey: body.dispatch_idempotency_key } : {}),
      ...(typeof body.workspace_lease_nonce === "string" ? { workspaceLeaseNonce: body.workspace_lease_nonce } : {}),
      exp: Date.now() + 10 * 60_000,
    }, agentSecret);
    const init = await mcpCall(workerToken, undefined, 1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "r23-fixture-worker", version: "1.0.0" },
    });
    if (init.status !== 200 || !init.sessionId) {
      throw new Error("worker initialize failed: " + init.status + " " + init.raw);
    }
    const sid = init.sessionId;

    // Round 1: worker independently edits workspace and calls submit_for_review
    writeFileSync(join(workspaceDir, "feature.ts"), "export const version = 1;\\n", "utf8");
    const sub1 = await mcpCall(workerToken, sid, 2, "tools/call", {
      name: "submit_for_review",
      arguments: {
        sessionId: workSessionId,
        summary: "Worker Round 1: implemented version 1",
      },
    });
    if (sub1.status !== 200 || sub1.body?.result?.isError) {
      throw new Error("worker round 1 submit_for_review failed: " + JSON.stringify(sub1.body));
    }

    // Worker blocks on Kontrol's real await_review_feedback to receive continuation
    const fb = await mcpCall(workerToken, sid, 3, "tools/call", {
      name: "await_review_feedback",
      arguments: {
        sessionId: workSessionId,
        timeoutSeconds: 20,
      },
    });
    const sc = fb.body?.result?.structuredContent;
    if (fb.status !== 200 || sc?.status !== "feedback_ready" || sc?.feedback?.verdict !== "changes_requested") {
      throw new Error("worker did not receive changes_requested feedback: " + JSON.stringify(fb.body));
    }
    const comments = String(sc.feedback.comments ?? "");
    const nextVersion = comments.includes("2") ? 2 : 99;

    // Round 2: worker independently applies requested change and resubmits
    writeFileSync(join(workspaceDir, "feature.ts"), "export const version = " + nextVersion + ";\\n", "utf8");
    const sub2 = await mcpCall(workerToken, sid, 4, "tools/call", {
      name: "submit_for_review",
      arguments: {
        sessionId: workSessionId,
        message: [
          "## Conclusion",
          "Worker Round 2: bumped feature.ts version to " + nextVersion + " per reviewer feedback.",
          "## Scope",
          "- feature.ts",
          "## Changes",
          "- \`feature.ts\`: Updated exported version constant to " + nextVersion + " — Satisfy Round 1 review change request.",
          "## Verification",
          "- Fixture build check: not_run",
          "## Remaining Issues",
          "- None",
          "## Limitations",
          "- None",
          "## Recommended Next Steps",
          "- Approve Round 2 submission.",
        ].join("\\n"),
        ...(sc.feedback.continuationId ? { continuationId: sc.feedback.continuationId } : {}),
      },
    });
    if (sub2.status !== 200 || sub2.body?.result?.isError) {
      throw new Error("worker round 2 submit_for_review failed: " + JSON.stringify(sub2.body));
    }
    process.stdout.write(JSON.stringify({ event: "worker_loop_done", remoteRunId, workSessionId, nextVersion }) + "\\n");
  } catch (err) {
    process.stderr.write("WORKER_ERROR: " + (err instanceof Error ? (err.stack ?? err.message) : String(err)) + "\\n");
  }
}

let runCounter = 0;
const dispatches = new Map();
const activeSessions = new Set();
const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, ready: true }));
    return;
  }
  const lookup = req.url?.match(/^\\/runs\\/by-dispatch-id\\/(.+)$/);
  if (req.method === "GET" && lookup) {
    const found = dispatches.get(decodeURIComponent(lookup[1]));
    if (!found) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(found));
    return;
  }
  if (req.method === "POST" && req.url === "/runs") {
    const chunks = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const remoteRunId = "fixture-run-" + (++runCounter);
    const workSessionId = body.work_session_id ?? body.session_id ?? body.metadata?.workSessionId;
    const responseBody = {
      run_id: remoteRunId,
      accepted: true,
      status: "running",
      output: [],
      ...(body.dispatch_idempotency_key ? { dispatch_idempotency_key: body.dispatch_idempotency_key } : {}),
    };
    if (body.dispatch_idempotency_key) {
      dispatches.set(body.dispatch_idempotency_key, responseBody);
    }
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify(responseBody));
    if (workSessionId && !activeSessions.has(workSessionId)) {
      activeSessions.add(workSessionId);
      void executeWorkerRun({ ...body, session_id: workSessionId }, remoteRunId);
    }
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
});

server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  process.stdout.write(JSON.stringify({ event: "worker_ready", port }) + "\\n");
});
`;

async function allocateFreePort() {
  return await new Promise((resolvePort, rejectPort) => {
    const s = createNetServer();
    s.once("error", rejectPort);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolvePort(port));
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  const jsonOnly = args.includes("--json");
  const outIdx = args.indexOf("--output");
  const outputPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
  const candIdx = args.indexOf("--candidate");
  const candidateDir = candIdx >= 0 ? args[candIdx + 1] : undefined;
  const artifactPath = candidateDir ? resolve(candidateDir) : undefined;
  let buildMeta;
  if (artifactPath) {
    assert.ok(existsSync(join(artifactPath, "cli.js")), `Candidate missing cli.js: ${artifactPath}`);
    assert.ok(existsSync(join(artifactPath, "build-meta.json")), `Candidate missing build-meta.json: ${artifactPath}`);
    assertArtifactContent(artifactPath);
    buildMeta = JSON.parse(readFileSync(join(artifactPath, "build-meta.json"), "utf8"));
  }

  const runId = `r23wrk_${randomUUID().slice(0, 12)}`;
  const harnessRunId = `harness_${runId}`;
  const rawTmpRoot = mkdtempSync(join(tmpdir(), `kontrol-${runId}-`));
  const tmpRoot = typeof realpathSync.native === "function" ? realpathSync.native(rawTmpRoot) : realpathSync(rawTmpRoot);
  const stateDir = join(tmpRoot, "state");
  const repoDir = join(tmpRoot, "workspace");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(repoDir, { recursive: true });

  // Disposable Git repository (inherits canonical host git identity)
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  writeFileSync(join(repoDir, "feature.ts"), "export const version = 0;\n", "utf8");
  execFileSync("git", ["add", "feature.ts"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Kontrol", "-c", "user.email=kontrol@local", "commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

  const prevProfile = process.env.KONTROL_QUALIFICATION_PROFILE;
  const prevLoopback = process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP;
  process.env.KONTROL_QUALIFICATION_PROFILE = "isolated_qualification";
  process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP = "1";

  const assertions = [];
  const recordAssertion = (name, ok, detail) => {
    assertions.push({ name, ok, detail });
    assert.equal(ok, true, `Assertion "${name}" failed: ${detail}`);
  };

  let healthySecret = "";
  let deadHits = 0;
  const receivedEvents = [];

  const webhookServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/dead") {
        let parsed = {};
        try { parsed = JSON.parse(raw); } catch { /* ignore */ }
        if (parsed.type === "url_verification" && typeof parsed.challenge === "string") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ challenge: parsed.challenge }));
          return;
        }
        deadHits++;
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "simulated dead subscriber" }));
        return;
      }
      if (req.url === "/healthy") {
        let parsed = {};
        try { parsed = JSON.parse(raw); } catch { /* ignore */ }
        if (parsed.type === "url_verification" && typeof parsed.challenge === "string") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ challenge: parsed.challenge }));
          return;
        }
        const observedAt = new Date().toISOString();
        const ts = String(req.headers["x-kontrol-timestamp"] ?? "");
        const evtId = String(req.headers["x-kontrol-event-id"] ?? "");
        const sig = String(req.headers["x-kontrol-signature"] ?? "");
        const expectedSig = healthySecret
          ? `sha256=${createHmac("sha256", healthySecret).update(`${ts}.${evtId}.${raw}`).digest("hex")}`
          : "";
        receivedEvents.push({
          eventId: evtId,
          signatureValid: Boolean(expectedSig) && sig === expectedSig,
          observedAt,
          payload: parsed,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((r) => webhookServer.listen(0, "127.0.0.1", r));
  const cbPort = webhookServer.address().port;

  let runtime;
  let ownerHttp;
  let publicHttp;
  let candidateChild;
  let dispatcher;
  let workerChild;
  let db;
  let measuredBuildId = "source";
  let measuredRuntimeArtifactPath = "source";
  let measuredDeploymentId = null;
  let verifiedArtifactBuildId = buildMeta?.buildId ?? null;
  let verifiedArtifactContentSha256 = buildMeta?.contentSha256 ?? null;
  let measuredSchemaVersion = 0;
  try {
    const ownerToken = `r22-owner-${randomUUID()}`;
    const agentSecret = `r22-agent-${randomUUID()}`;
    const adapterSecret = `r22-adapter-${randomUUID()}`;
    const oauthOwnerToken = `r22-oauth-owner-${randomUUID()}`;
    let ownerPort;
    let publicPort;

    if (artifactPath && buildMeta) {
      ownerPort = await allocateFreePort();
      publicPort = await allocateFreePort();
      candidateChild = spawn(process.execPath, [join(artifactPath, "cli.js"), "serve"], {
        cwd: tmpRoot,
        env: {
          ...process.env,
          HOME: tmpRoot,
          KONTROL_HOME: join(tmpRoot, ".kontrol"),
          KONTROL_ALLOWED_ROOTS: repoDir,
          KONTROL_STATE_DIR: stateDir,
          KONTROL_AUTH_MODE: "tunnel",
          KONTROL_PUBLIC_BASE_URL: "https://kontrol.r22cand.local",
          HOST: "127.0.0.1",
          PORT: String(ownerPort),
          KONTROL_PUBLIC_MCP_ENABLED: "1",
          KONTROL_PUBLIC_MCP_BIND_HOST: "127.0.0.1",
          KONTROL_PUBLIC_MCP_PORT: String(publicPort),
          KONTROL_ALLOWED_HOSTS: "127.0.0.1,localhost",
          KONTROL_TUNNEL_SECRET: `r22-tunnel-client-${randomUUID()}`,
          KONTROL_TUNNEL_REVIEWER_SECRET: ownerToken,
          KONTROL_OAUTH_OWNER_TOKEN: oauthOwnerToken,
          KONTROL_OAUTH_SCOPES: "kontrol,kontrol:external_reviewer",
          KONTROL_OAUTH_ALLOWED_REDIRECT_HOSTS: "127.0.0.1",
          KONTROL_POLICY_MODE: "allow",
          KONTROL_ACP_AGENT_SECRET: agentSecret,
          KONTROL_ACP_REVIEWER_SECRET: ownerToken,
          KONTROL_ACP_ADAPTER_SECRET: adapterSecret,
          KONTROL_TOOL_MODE: "full",
          KONTROL_WEBHOOK_ALLOWED_HOSTS: `127.0.0.1:${cbPort}`,
          KONTROL_QUALIFICATION_PROFILE: "isolated_qualification",
          KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP: "1",
          KONTROL_ARTIFACT_PATH: artifactPath,
          KONTROL_EXPECTED_BUILD_ID: buildMeta.buildId,
          KONTROL_LOGGING_LEVEL: "error",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const readyRes = await waitFor(async () => {
        try {
          const r = await fetch(`http://127.0.0.1:${ownerPort}/core-readyz`);
          if (r.status === 200) return await r.json();
        } catch { /* booting */ }
        return undefined;
      }, 20_000, 100);
      recordAssertion("candidate_core_readyz_200", Boolean(readyRes?.ready), `Candidate /core-readyz ready=${String(readyRes?.ready)}.`);
      const liveIdentity = JSON.parse(readFileSync(join(stateDir, "server.identity.json"), "utf8"));
      measuredBuildId = liveIdentity.buildId;
      measuredRuntimeArtifactPath = resolve(liveIdentity.artifactPath);
      measuredDeploymentId = typeof liveIdentity.deploymentId === "string" && liveIdentity.deploymentId.trim()
        ? liveIdentity.deploymentId.trim()
        : null;
      recordAssertion(
        "candidate_live_identity_matches_artifact",
        liveIdentity.buildId === buildMeta.buildId && measuredRuntimeArtifactPath === artifactPath,
        `Measured live buildId=${liveIdentity.buildId}, artifactPath=${measuredRuntimeArtifactPath}; verified artifact contentSha256=${buildMeta.contentSha256}.`,
      );
    } else {
      const config = loadConfig({
        KONTROL_ALLOWED_ROOTS: repoDir,
        KONTROL_STATE_DIR: stateDir,
        KONTROL_AUTH_MODE: "tunnel",
        KONTROL_PUBLIC_BASE_URL: "https://kontrol.r21.local",
        HOST: "127.0.0.1",
        PORT: "17998",
        KONTROL_PUBLIC_MCP_ENABLED: "1",
        KONTROL_PUBLIC_MCP_BIND_HOST: "127.0.0.1",
        KONTROL_PUBLIC_MCP_PORT: "17999",
        KONTROL_ALLOWED_HOSTS: "127.0.0.1,localhost",
        KONTROL_TUNNEL_SECRET: `r21-tunnel-client-${randomUUID()}`,
        KONTROL_TUNNEL_REVIEWER_SECRET: ownerToken,
        KONTROL_OAUTH_OWNER_TOKEN: oauthOwnerToken,
        KONTROL_OAUTH_SCOPES: "kontrol,kontrol:external_reviewer",
        KONTROL_OAUTH_ALLOWED_REDIRECT_HOSTS: "127.0.0.1",
        KONTROL_POLICY_MODE: "allow",
        KONTROL_ACP_AGENT_SECRET: agentSecret,
        KONTROL_ACP_REVIEWER_SECRET: ownerToken,
        KONTROL_ACP_ADAPTER_SECRET: adapterSecret,
        KONTROL_TOOL_MODE: "full",
        KONTROL_WEBHOOK_ALLOWED_HOSTS: `127.0.0.1:${cbPort}`,
        KONTROL_LOGGING_LEVEL: "error",
      });
      runtime = await createServer(config);
      ownerHttp = await new Promise((resolveListen) => {
        const s = runtime.app.listen(0, "127.0.0.1", () => resolveListen(s));
      });
      publicHttp = await new Promise((resolveListen) => {
        const s = runtime.publicApp.listen(0, "127.0.0.1", () => resolveListen(s));
      });
      ownerPort = ownerHttp.address().port;
      publicPort = publicHttp.address().port;
    }

    const ownerMcpUrl = `http://127.0.0.1:${ownerPort}/mcp`;
    const publicBaseUrl = `http://127.0.0.1:${publicPort}`;
    const publicMcpUrl = `${publicBaseUrl}/mcp`;

    db = openDatabase(stateDir);
    measuredSchemaVersion = Number(
      db.sqlite.prepare("select max(version) as v from kontrol_schema_migrations").get()?.v ?? 0,
    );
    if (buildMeta) {
      recordAssertion(
        "candidate_live_schema_matches_artifact",
        measuredSchemaVersion === buildMeta.schemaVersion,
        `Measured live schema=${measuredSchemaVersion}, expected=${buildMeta.schemaVersion}.`,
      );
    }
    const enrollments = new ExternalReviewerEnrollmentStore(db);

    // Spawn real separate fixture worker child process
    const workerScriptPath = join(tmpRoot, "fixture-worker.mjs");
    writeFileSync(workerScriptPath, FIXTURE_WORKER_SOURCE, "utf8");
    const workerEvents = [];
    const workerStderr = [];
    const workerCredentialFile = join(tmpRoot, "worker-credential.txt");
    workerChild = spawn(process.execPath, [workerScriptPath], {
      cwd: tmpRoot,
      env: {
        ...process.env,
        KONTROL_OWNER_MCP_URL: ownerMcpUrl,
        KONTROL_ACP_AGENT_SECRET: agentSecret,
        KONTROL_AGENT_CREDENTIAL_FILE: workerCredentialFile,
        KONTROL_WORKER_TOKEN_MODULE: resolve("src/acp-worker-token.mjs"),
        KONTROL_WORKSPACE_DIR: repoDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdoutBuf = "";
    workerChild.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try { workerEvents.push(JSON.parse(line)); } catch { /* ignore */ }
      }
    });
    workerChild.stderr.on("data", (chunk) => workerStderr.push(chunk.toString("utf8")));

    const readyEvent = await waitFor(() => workerEvents.find((e) => e.event === "worker_ready"));
    const workerAgentId = "r21-fixture-worker";
    const agentRegistry = createAgentRegistryManager(db);
    const registeredWorker = agentRegistry.register({
      name: workerAgentId,
      url: `http://127.0.0.1:${readyEvent.port}`,
      role: "agent",
      ttlSeconds: 600,
    });
    if (registeredWorker.agentCredential) {
      writeFileSync(workerCredentialFile, registeredWorker.agentCredential, { mode: 0o600 });
    }
    recordAssertion("fixture_worker_spawned_and_registered", Boolean(readyEvent.port), `Spawned worker process on port ${readyEvent.port}.`);

    // Owner MCP initialize + open_workspace
    const ownerAuthHeaders = {
      authorization: `Bearer ${ownerToken}`,
      "x-kontrol-tunnel-reviewer": ownerToken,
    };
    const ownerInit = await mcpPost(
      ownerMcpUrl,
      ownerAuthHeaders,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "r21-owner", version: "1.0.0" } },
      },
    );
    assert.equal(ownerInit.status, 200);
    const ownerHeaders = { ...ownerAuthHeaders, "mcp-session-id": ownerInit.sessionId };
    const openWsRes = await mcpPost(ownerMcpUrl, ownerHeaders, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "open_workspace", arguments: { path: repoDir } },
    });
    const workspaceId = openWsRes.body?.result?.structuredContent?.workspaceId;
    recordAssertion("owner_workspace_opened", Boolean(workspaceId), `Opened workspace ${workspaceId}.`);

    // Create external reviewer enrollment + redeem + subscribe (with dead sibling)
    const enr = enrollments.create({
      ownerPrincipalId: "tunnel-reviewer",
      reviewerPrincipalId: "rev-r21",
      connectorIdentity: "r21-controlled-worker-reviewer",
      provider: "chatgpt",
      transport: "mcp_events",
      allowedWorkspaceIds: [workspaceId],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
    });
    const issued = enrollments.issueCredentialExchange(enr.id);
    const redeemed = enrollments.redeemCredentialExchange(issued.exchangeHandle, {
      expectedOwnerPrincipalId: "tunnel-reviewer",
      expectedEnrollmentId: enr.id,
    });
    assert.equal(redeemed.ok, true);
    const revToken = redeemed.credentialToken;

    const revInit = await mcpPost(
      publicMcpUrl,
      { authorization: `Bearer ${revToken}` },
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "r21-reviewer", version: "1.0.0" } },
      },
    );
    const revHeaders = { authorization: `Bearer ${revToken}`, "mcp-session-id": revInit.sessionId };

    const deadSubRes = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 2,
      method: "events/subscribe",
      params: { eventType: "review.requested", callbackUrl: `http://127.0.0.1:${cbPort}/dead`, logicalKey: "dead-sib" },
    });
    const healthySubRes = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 3,
      method: "events/subscribe",
      params: { eventType: "review.requested", callbackUrl: `http://127.0.0.1:${cbPort}/healthy`, logicalKey: "healthy-sib" },
    });
    assert.equal(deadSubRes.status, 200);
    assert.equal(healthySubRes.status, 200);
    healthySecret = healthySubRes.body.result.signingSecret;
    const healthySubId = healthySubRes.body.result.subscriptionId;

    // Dispatch task through Kontrol's REAL submit_to_coding_agent tool!
    const dispatchRes = await mcpPost(ownerMcpUrl, ownerHeaders, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "submit_to_coding_agent",
        arguments: {
          workspaceId,
          agentName: workerAgentId,
          dispatchIntent: "required_delegate",
          task: "Implement feature version 1 in feature.ts and submit for review.",
          review: {
            transport: "mcp_events",
            enrollmentId: enr.id,
          },
        },
      },
    });
    const dispatchSc = dispatchRes.body?.result?.structuredContent;
    const workSessionId = dispatchSc?.workSessionId;
    recordAssertion(
      "real_acp_dispatch_accepted",
      dispatchRes.status === 200 && !dispatchRes.body?.result?.isError && Boolean(workSessionId),
      `submit_to_coding_agent dispatched workSessionId=${workSessionId ?? "missing"} (raw=${JSON.stringify(dispatchRes.body)}).`,
    );

    // Wait for Round 1 wake event triggered by the spawned worker's REAL submit_for_review!
    const evt1 = await waitFor(() => receivedEvents[0]);
    const inv1Id = evt1.payload?.invocationId;
    recordAssertion(
      "round1_worker_submission_and_wake",
      evt1.signatureValid === true && Boolean(inv1Id) && deadHits >= 1,
      `Spawned worker submitted Round 1 and healthy subscriber received ${evt1.eventId} (deadHits=${deadHits}).`,
    );

    // External reviewer claims, inspects, and requests changes ("Bump version to 2")
    const claim1 = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "claim_review_invocation", arguments: { invocationId: inv1Id, clientMutationId: `${runId}-c1` } },
    });
    const c1 = claim1.body?.result?.structuredContent;
    assert.equal(c1?.status, "claimed");

    const pkt1 = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "get_review_packet", arguments: { invocationId: inv1Id, fencingToken: c1.fencingToken } },
    });
    const p1 = pkt1.body?.result?.structuredContent;
    assert.equal(pkt1.status, 200);

    const settle1 = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "submit_review_verdict",
        arguments: {
          invocationId: inv1Id,
          fencingToken: c1.fencingToken,
          packetSha256: p1?.canonicalPacketSha256 ?? p1?.packetSha256,
          verdict: "changes_requested",
          comments: "Please bump version to 2.",
          requiredActions: ["Bump version to 2 in feature.ts"],
          clientMutationId: `${runId}-s1`,
        },
      },
    });
    recordAssertion(
      "round1_changes_requested_settled",
      settle1.status === 200 && !settle1.body?.result?.isError,
      "Reviewer settled Round 1 with changes_requested.",
    );

    // Wait for Round 2 wake event produced autonomously by the spawned worker consuming the continuation!
    const evt2 = await waitFor(
      () => receivedEvents.find((e) => e.payload?.invocationId && e.payload.invocationId !== inv1Id),
      20_000,
      50,
    ).catch((err) => {
      throw new Error(`${err instanceof Error ? err.message : String(err)} (receivedEvents=${receivedEvents.length}, workerEvents=${JSON.stringify(workerEvents)}, workerStderr=${JSON.stringify(workerStderr.join(""))})`);
    });
    const inv2Id = evt2.payload?.invocationId;
    const workerDone = await waitFor(() => workerEvents.find((e) => e.event === "worker_loop_done"));
    const featureContent = readFileSync(join(repoDir, "feature.ts"), "utf8");
    recordAssertion(
      "round2_worker_consumed_continuation_and_resubmitted",
      evt2.signatureValid === true && Boolean(inv2Id) && workerDone.nextVersion === 2 && featureContent.includes("version = 2"),
      `Spawned worker consumed Round-1 continuation, edited feature.ts to version=2, and submitted Round 2 (${evt2.eventId}).`,
    );

    // Reviewer claims, inspects Round 2, and approves
    const claim2 = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "claim_review_invocation", arguments: { invocationId: inv2Id, clientMutationId: `${runId}-c2` } },
    });
    const c2 = claim2.body?.result?.structuredContent;
    assert.equal(c2?.status, "claimed");

    const pkt2 = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "get_review_packet", arguments: { invocationId: inv2Id, fencingToken: c2.fencingToken } },
    });
    const p2 = pkt2.body?.result?.structuredContent;
    assert.equal(pkt2.status, 200);

    // Inspect the changed file in the exact Round 2 snapshot before approval
    const sub2SnapshotRef =
      p2?.snapshotRef
      ?? p2?.submission?.snapshotRef
      ?? p2?.packet?.snapshotRef
      ?? db.sqlite.prepare("select snapshot_ref as snapshotRef from work_session_submissions where work_session_id = ? and submission_number = 2 limit 1").get(workSessionId)?.snapshotRef;
    const file2 = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 210,
      method: "tools/call",
      params: {
        name: "read_review_snapshot",
        arguments: {
          invocationId: inv2Id,
          fencingToken: c2.fencingToken,
          snapshotRef: sub2SnapshotRef,
          relativePath: "feature.ts",
        },
      },
    });
    assert.equal(file2.status, 200);
    assert.ok(!file2.body?.result?.isError, `read_review_snapshot failed: ${JSON.stringify(file2.body)}`);

    const settle2 = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "submit_review_verdict",
        arguments: {
          invocationId: inv2Id,
          fencingToken: c2.fencingToken,
          packetSha256: p2?.canonicalPacketSha256 ?? p2?.packetSha256,
          verdict: "approve",
          comments: "Version 2 verified.",
          clientMutationId: `${runId}-s2`,
        },
      },
    });
    recordAssertion(
      "round2_approved",
      settle2.status === 200 && !settle2.body?.result?.isError,
      `Reviewer approved Round 2 submission (${JSON.stringify(settle2.body?.result?.isError ? settle2.body?.result?.content : "ok")}).`,
    );

    // R23-007: Verify genuine runtime-created DB records AND exact causal
    // linkage across acp_runs, accepted acp_run_dispatch_attempts (NO fallback
    // to workerRunId), submission producer identities, continuation -> first
    // review & original worker -> second submission -> final approval.
    const causal = verifyControlledWorkerCausalChain(db.sqlite, workSessionId);
    recordAssertion(
      "runtime_persisted_acp_run_and_continuation",
      causal.ok,
      causal.ok
        ? `runId=${causal.workerRunId}, dispatchAttemptId=${causal.workerDispatchAttemptId} (${causal.workerDispatchAttemptStatus}), sub1=${causal.firstSubmissionId}, fb1=${causal.firstReviewId}, cont=${causal.continuationId}, sub2=${causal.secondSubmissionId}, fb2=${causal.secondReviewId}, terminalState=${causal.terminalWorkSessionState}.`
        : `${causal.code}: ${causal.reason}`,
    );

    const receipt = {
      schema: "kontrol.r23-controlled-worker-acceptance.v1",
      classification: artifactPath
        ? "candidate_bound_deterministic_fixture_worker_acceptance"
        : "deterministic_fixture_worker_acceptance",
      workerExecutionType: "deterministic_fixture_worker",
      liveInferenceModelClaimed: false,
      externalHostParityClaimed: false,
      runId,
      harnessRunId,
      measuredRuntimeIdentity: {
        buildId: measuredBuildId,
        artifactPath: measuredRuntimeArtifactPath,
        schemaVersion: measuredSchemaVersion,
        deploymentId: measuredDeploymentId,
      },
      verifiedArtifactMetadata: artifactPath && buildMeta
        ? {
            buildId: verifiedArtifactBuildId,
            contentSha256: verifiedArtifactContentSha256,
            artifactPath,
          }
        : null,
      workSessionId,
      workerRunId: causal.workerRunId,
      workerDispatchAttemptId: causal.workerDispatchAttemptId,
      workerDispatchAttemptStatus: causal.workerDispatchAttemptStatus,
      firstSubmissionId: causal.firstSubmissionId,
      firstReviewId: causal.firstReviewId,
      continuationId: causal.continuationId,
      secondSubmissionId: causal.secondSubmissionId,
      secondReviewId: causal.secondReviewId,
      terminalWorkSessionState: causal.terminalWorkSessionState,
      invocations: [inv1Id, inv2Id],
      subscriptionId: healthySubId,
      deadSubscriberHits: deadHits,
      completedAt: new Date().toISOString(),
      ok: assertions.every((a) => a.ok),
      assertions,
    };
    if (outputPath) {
      writeFileSync(outputPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
    }
    if (jsonOnly) {
      console.log(JSON.stringify(receipt, null, 2));
    } else {
      console.log(`qualify-controlled-worker-loop: PASS (${assertions.length}/${assertions.length} assertions, runId=${runId}, buildId=${measuredBuildId}, classification=${receipt.classification})`);
    }
  } finally {
    if (workerChild && !workerChild.killed) {
      workerChild.kill("SIGTERM");
      await new Promise((r) => {
        const t = setTimeout(() => { try { workerChild.kill("SIGKILL"); } catch { /* ignore */ } r(); }, 2000);
        workerChild.once("exit", () => { clearTimeout(t); r(); });
      });
    }
    if (candidateChild && !candidateChild.killed) {
      candidateChild.kill("SIGTERM");
      await new Promise((r) => {
        const t = setTimeout(() => { try { candidateChild.kill("SIGKILL"); } catch { /* ignore */ } r(); }, 3000);
        candidateChild.once("exit", () => { clearTimeout(t); r(); });
      });
    }
    if (dispatcher) await dispatcher.stop().catch(() => undefined);
    if (publicHttp) await new Promise((r) => publicHttp.close(() => r()));
    if (ownerHttp) await new Promise((r) => ownerHttp.close(() => r()));
    if (runtime) await runtime.close().catch(() => undefined);
    if (db) db.close();
    await new Promise((r) => webhookServer.close(() => r()));
    if (prevProfile === undefined) delete process.env.KONTROL_QUALIFICATION_PROFILE;
    else process.env.KONTROL_QUALIFICATION_PROFILE = prevProfile;
    if (prevLoopback === undefined) delete process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP;
    else process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP = prevLoopback;
    try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  }
}

main().catch((err) => {
  console.error("qualify-controlled-worker-loop: FAIL:", err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
