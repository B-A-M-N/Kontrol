#!/usr/bin/env node
/**
 * Real Inference-Backed Worker Qualification Harness (`scripts/qualify-real-worker-loop.mjs`).
 *
 * Usage:
 *   node --import tsx scripts/qualify-real-worker-loop.mjs \
 *     --candidate releases/<build-id> \
 *     --agent cli-coding-agent \
 *     [--model openrouter/baidu/ernie-5.5-flash-preview:free] \
 *     [--output <receipt.json>] \
 *     [--json]
 *
 * Boots the exact immutable candidate artifact (`node <candidateDir>/cli.js serve`)
 * and Kontrol's bundled CRUSH ACP adapter (`scripts/acp-crush-adapter.mjs`),
 * dispatches a bounded two-round coding task via `submit_to_coding_agent`,
 * settles Round 1 with `changes_requested` immediately (exercising live
 * quiescence gating), verifies Round 2 code + tests + atomic continuation
 * consumption, and validates the strict causal chain (`verifyControlledWorkerCausalChain`).
 */
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { openDatabase } from "../src/db/client.js";
import { assertArtifactContent } from "../src/release-integrity.js";
import { ExternalReviewerEnrollmentStore } from "../src/reviewer-invocation/enrollment-store.js";
import { verifyControlledWorkerCausalChain } from "../src/qualification/worker-loop-assertions.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

function parseArgs(argv) {
  const args = {
    candidate: "",
    agent: "cli-coding-agent",
    model: process.env.KONTROL_QUALIFY_REAL_MODEL || "openrouter/baidu/ernie-5.5-flash-preview:free",
    crushBin: process.env.CRUSH_BIN || "",
    output: "",
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--candidate") args.candidate = argv[++i] ?? "";
    else if (token === "--agent") args.agent = argv[++i] ?? "cli-coding-agent";
    else if (token === "--model") args.model = argv[++i] ?? args.model;
    else if (token === "--crush-bin") args.crushBin = argv[++i] ?? "";
    else if (token === "--output") args.output = argv[++i] ?? "";
    else if (token === "--json") args.json = true;
    else if (token === "--help" || token === "-h") {
      console.log(
        "Usage: node --import tsx scripts/qualify-real-worker-loop.mjs --candidate releases/<build-id> [--agent cli-coding-agent] [--model <model>] [--output <path>] [--json]",
      );
      process.exit(0);
    }
  }
  return args;
}

function resolveCrushBinary(explicit) {
  if (explicit && existsSync(explicit)) return resolve(explicit);
  const candidates = [
    join(homedir(), "go", "bin", "crush"),
    "/usr/local/bin/crush",
    "/usr/bin/crush",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  try {
    const found = execFileSync("which", ["crush"], { encoding: "utf8" }).trim();
    if (found && existsSync(found)) return found;
  } catch { /* not in PATH */ }
  throw new Error("Unable to locate `crush` binary; pass --crush-bin <path> or set CRUSH_BIN.");
}

function detectExecutableVersion(binPath) {
  try {
    return execFileSync(binPath, ["--version"], { encoding: "utf8", timeout: 5_000 }).trim().slice(0, 120);
  } catch {
    return "unknown";
  }
}

function parseSseOrJson(text) {
  const t = text.trim();
  if (!t) return undefined;
  if (t.startsWith("{") || t.startsWith("[")) return JSON.parse(t);
  const lines = t
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  return lines.length ? JSON.parse(lines[lines.length - 1]) : undefined;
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
    sessionId: res.headers.get("mcp-session-id") ?? headers["mcp-session-id"],
    body: parseSseOrJson(text),
    raw: text,
  };
}

async function waitFor(fn, timeoutMs = 180_000, intervalMs = 500, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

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
  const args = parseArgs(process.argv.slice(2));
  if (!args.candidate) {
    console.error("ERROR: --candidate <releases/<build-id>> is required.");
    process.exit(2);
  }
  const candidateDir = resolve(args.candidate);
  assertArtifactContent(candidateDir);
  const buildMeta = JSON.parse(readFileSync(join(candidateDir, "build-meta.json"), "utf8"));
  const crushBin = resolveCrushBinary(args.crushBin);
  const crushVersion = detectExecutableVersion(crushBin);
  const workerExecutableSha256 = createHash("sha256").update(readFileSync(crushBin)).digest("hex");

  // O25-009: Launch the CRUSH adapter from the immutable verified candidate
  // artifact (covered by assertArtifactContent & build-meta.json contentSha256),
  // never silently from the mutable repository checkout.
  const candidateAdapterScript = resolve(candidateDir, "scripts/acp-crush-adapter.mjs");
  if (!existsSync(candidateAdapterScript)) {
    throw new Error(
      `Immutable candidate ${candidateDir} is missing bundled scripts/acp-crush-adapter.mjs; refusing to fall back to mutable repository checkout.`,
    );
  }
  const adapterScript = candidateAdapterScript;
  const adapterContentSha256 = createHash("sha256").update(readFileSync(adapterScript)).digest("hex");
  const modelParts = String(args.model).split("/");
  const parsedProvider = modelParts.length > 1 ? modelParts[0] : "unknown";
  const parsedModel = modelParts.length > 1 ? modelParts.slice(1).join("/") : args.model;
  const workerQualificationIdentity = {
    candidateBuildId: buildMeta.buildId,
    candidateContentSha256: buildMeta.contentSha256,
    adapterEntrypoint: adapterScript,
    adapterContentSha256,
    adapterFromImmutableCandidate: true,
    workerExecutable: crushBin,
    workerExecutableSha256,
    workerVersion: crushVersion,
    provider: parsedProvider,
    model: parsedModel,
  };

  const log = (...parts) => {
    if (!args.json) console.log(...parts);
    else console.error(...parts);
  };

  const runId = `realworker_${randomUUID().slice(0, 12)}`;
  const harnessRunId = `harness_${runId}`;
  const tmpRoot = mkdtempSync(join(tmpdir(), `kontrol-${runId}-`));
  const stateDir = join(tmpRoot, "state");
  const adapterStateDir = join(tmpRoot, "adapter-state");
  const repoDir = join(tmpRoot, "workspace");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(adapterStateDir, { recursive: true, mode: 0o700 });
  mkdirSync(repoDir, { recursive: true });

  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  writeFileSync(join(repoDir, "README.md"), "# Config Validator Qualification Repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Kontrol", "-c", "user.email=kontrol@local", "commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

  let healthySecret = "";
  const receivedEvents = [];
  const webhookServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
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
    });
  });
  await new Promise((r) => webhookServer.listen(0, "127.0.0.1", r));
  const cbPort = webhookServer.address().port;

  let candidateChild;
  let adapterChild;
  let db;
  const candidateStderr = [];
  const adapterStdout = [];
  const adapterStderr = [];
  const assertions = [];
  const recordAssertion = (name, ok, detail) => {
    assertions.push({ name, ok, detail });
    log(`[qualify-real-worker] ${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
    assert.equal(ok, true, `Assertion "${name}" failed: ${detail}`);
  };

  try {
    const ownerPort = await allocateFreePort();
    const publicPort = await allocateFreePort();
    const adapterPort = await allocateFreePort();
    const ownerToken = `rw-owner-${randomUUID()}`;
    const tunnelSecret = `rw-tunnel-${randomUUID()}`;
    const agentSecret = `rw-agent-${randomUUID()}`;
    const adapterSecret = `rw-adapter-${randomUUID()}`;
    const oauthOwnerToken = `rw-oauth-owner-${randomUUID()}`;
    const bridgeEnvFile = join(tmpRoot, "bridge.env");
    writeFileSync(bridgeEnvFile, `export KONTROL_TUNNEL_TOKEN=${tunnelSecret}\n`, { mode: 0o600 });

    candidateChild = spawn(process.execPath, [join(candidateDir, "cli.js"), "serve"], {
      cwd: tmpRoot,
      env: {
        ...process.env,
        KONTROL_HOME: join(tmpRoot, ".kontrol"),
        KONTROL_ALLOWED_ROOTS: repoDir,
        KONTROL_STATE_DIR: stateDir,
        KONTROL_AUTH_MODE: "tunnel",
        KONTROL_PUBLIC_BASE_URL: `http://127.0.0.1:${publicPort}`,
        HOST: "127.0.0.1",
        PORT: String(ownerPort),
        KONTROL_PUBLIC_MCP_ENABLED: "1",
        KONTROL_PUBLIC_MCP_BIND_HOST: "127.0.0.1",
        KONTROL_PUBLIC_MCP_PORT: String(publicPort),
        KONTROL_ALLOWED_HOSTS: "127.0.0.1,localhost",
        KONTROL_TUNNEL_SECRET: tunnelSecret,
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
        KONTROL_ARTIFACT_PATH: candidateDir,
        KONTROL_EXPECTED_BUILD_ID: buildMeta.buildId,
        KONTROL_LOGGING_LEVEL: "info",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    candidateChild.stderr.on("data", (d) => candidateStderr.push(d.toString("utf8")));

    const readyRes = await waitFor(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${ownerPort}/core-readyz`);
        if (r.status === 200) return await r.json();
      } catch { /* booting */ }
      return undefined;
    }, 25_000, 200, "candidate /core-readyz");
    recordAssertion("candidate_core_readyz_200", Boolean(readyRes?.ready), `buildId=${buildMeta.buildId}`);

    const liveIdentity = JSON.parse(readFileSync(join(stateDir, "server.identity.json"), "utf8"));
    recordAssertion(
      "candidate_live_identity_matches_artifact",
      liveIdentity.buildId === buildMeta.buildId && resolve(liveIdentity.artifactPath) === candidateDir,
      `buildId=${liveIdentity.buildId}, artifactPath=${liveIdentity.artifactPath}`,
    );

    const ownerMcpUrl = `http://127.0.0.1:${ownerPort}/mcp`;
    const publicBaseUrl = `http://127.0.0.1:${publicPort}`;
    const publicMcpUrl = `${publicBaseUrl}/mcp`;

    const crushWrapper = join(tmpRoot, "crush-model-wrapper.sh");
    writeFileSync(
      crushWrapper,
      [
        "#!/usr/bin/env bash",
        'if [ "$1" = "run" ]; then',
        "  shift",
        `  exec ${JSON.stringify(crushBin)} run -y --model ${JSON.stringify(args.model)} --small-model ${JSON.stringify(args.model)} "$@"`,
        "fi",
        `exec ${JSON.stringify(crushBin)} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o700 },
    );

    adapterChild = spawn(process.execPath, [adapterScript], {
      cwd: repoDir,
      env: {
        ...process.env,
        HOME: homedir(),
        CRUSH_BIN: crushWrapper,
        ACP_AGENT_BIN: "crush",
        ACP_AGENT_NAME: args.agent,
        ACP_ADAPTER_HOST: "127.0.0.1",
        ACP_ADAPTER_PORT: String(adapterPort),
        KONTROL_ACP_URL: `http://127.0.0.1:${ownerPort}/acp`,
        KONTROL_BRIDGE_URL: ownerMcpUrl,
        KONTROL_BRIDGE_ENV: bridgeEnvFile,
        KONTROL_ACP_AGENT_SECRET: agentSecret,
        KONTROL_ACP_ADAPTER_SECRET: adapterSecret,
        KONTROL_ARTIFACT_PATH: candidateDir,
        KONTROL_STATE_DIR: adapterStateDir,
        ACP_ADAPTER_REPLAY_STORE: join(adapterStateDir, "replay.json"),
        KONTROL_CRUSH_DISPATCH_RECEIPTS: join(adapterStateDir, "dispatch-receipts.json"),
        KONTROL_CRUSH_OWNED_PROCESSES: join(adapterStateDir, "owned-processes.json"),
        KONTROL_CRUSH_STDIN_DIR: join(adapterStateDir, "stdin-files"),
        AGENT_CWD: repoDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    adapterChild.stdout.on("data", (d) => adapterStdout.push(d.toString("utf8")));
    adapterChild.stderr.on("data", (d) => adapterStderr.push(d.toString("utf8")));

    await waitFor(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${adapterPort}/health`);
        if (r.status === 200) return await r.json();
      } catch { /* booting */ }
      return undefined;
    }, 20_000, 200, "CRUSH adapter /health");

    db = openDatabase(stateDir);
    const measuredSchemaVersion = Number(
      db.sqlite.prepare("select max(version) as v from kontrol_schema_migrations").get()?.v ?? 0,
    );
    const registeredAgent = await waitFor(() => {
      return db.sqlite.prepare("select id, name, url, role from agent_registry where name = ? limit 1").get(args.agent);
    }, 15_000, 200, `${args.agent} registration`);
    recordAssertion(
      "real_crush_adapter_registered",
      Boolean(registeredAgent?.name === args.agent),
      `Registered ${registeredAgent?.name} at ${registeredAgent?.url}`,
    );

    const ownerAuthHeaders = {
      authorization: `Bearer ${ownerToken}`,
      "x-kontrol-tunnel-reviewer": ownerToken,
    };
    const ownerInit = await mcpPost(ownerMcpUrl, ownerAuthHeaders, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "o24-owner", version: "1.0.0" } },
    });
    assert.equal(ownerInit.status, 200);
    const ownerHeaders = { ...ownerAuthHeaders, "mcp-session-id": ownerInit.sessionId };

    const openWs = await mcpPost(ownerMcpUrl, ownerHeaders, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "open_workspace", arguments: { path: repoDir } },
    });
    const workspaceId = openWs.body?.result?.structuredContent?.workspaceId;
    recordAssertion("owner_workspace_opened", Boolean(workspaceId), `workspaceId=${workspaceId}`);

    const enrollments = new ExternalReviewerEnrollmentStore(db);
    const enr = enrollments.create({
      ownerPrincipalId: "tunnel-reviewer",
      reviewerPrincipalId: "rev-real-worker",
      connectorIdentity: "o24-real-worker-reviewer",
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

    const revInit = await mcpPost(publicMcpUrl, { authorization: `Bearer ${revToken}` }, {
      jsonrpc: "2.0",
      id: 10,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "o24-reviewer", version: "1.0.0" } },
    });
    assert.equal(revInit.status, 200);
    const revHeaders = { authorization: `Bearer ${revToken}`, "mcp-session-id": revInit.sessionId };

    const subCreate = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 11,
      method: "events/subscribe",
      params: {
        eventType: "review.requested",
        callbackUrl: `http://127.0.0.1:${cbPort}/healthy`,
        logicalKey: "real-worker-healthy",
      },
    });
    assert.equal(subCreate.status, 200);
    healthySecret = subCreate.body?.result?.signingSecret ?? "";
    const healthySubId = subCreate.body?.result?.subscriptionId;
    recordAssertion("reviewer_event_subscription_verified", Boolean(healthySubId && healthySecret), `subscriptionId=${healthySubId}`);

    const crushConfigPath = join(homedir(), ".config", "crush", "crush.json");
    const crushConfig = JSON.parse(readFileSync(crushConfigPath, "utf8"));
    const devdesktopMcp = crushConfig?.mcp?.devdesktop;
    const bridgeArgs = Array.isArray(devdesktopMcp?.args) ? devdesktopMcp.args : [];
    const usesBundledBridge =
      devdesktopMcp?.type === "stdio"
      && bridgeArgs.some((a) => typeof a === "string" && a.endsWith("scripts/mcp-stdio-bridge.mjs"));
    const redactedConfigIdentitySha256 = createHash("sha256")
      .update(JSON.stringify({
        type: devdesktopMcp?.type ?? null,
        command: devdesktopMcp?.command ?? null,
        bridgeScript: bridgeArgs.find((a) => typeof a === "string" && a.endsWith("scripts/mcp-stdio-bridge.mjs")) ?? null,
        modelRoute: args.model,
      }))
      .digest("hex");
    recordAssertion(
      "crush_mcp_config_uses_authenticated_bridge",
      usesBundledBridge,
      `type=${devdesktopMcp?.type}, configIdentitySha256=${redactedConfigIdentitySha256.slice(0, 16)}`,
    );

    const taskPrompt = [
      "You are executing a bounded coding qualification task in this Git repository.",
      "1. Create `validator.mjs` exporting `validateConfig(cfg)` which returns `{ ok: true }` when `cfg` is a non-null object with `typeof cfg.host === 'string'` (non-empty) and `Number.isInteger(cfg.port) && cfg.port >= 1 && cfg.port <= 65535`, and `{ ok: false, error: string }` otherwise.",
      "2. Create `validator.test.mjs` using `node:test` and `node:assert/strict` testing valid and invalid configs.",
      "3. Run `node --test validator.test.mjs` using your local `bash` tool (not devdesktop_bash) and verify all tests pass.",
      "4. Call the configured `devdesktop` MCP tool `submit_for_review` directly for your current work session (using KONTROL_WORK_SESSION_ID from your environment/context), then IMMEDIATELY call `await_review_feedback` for that session (do NOT poll `get_work_session`). If `await_review_feedback` returns `changes_requested`, implement the requested changes, re-run `node --test validator.test.mjs` with your local `bash` tool, and call `submit_for_review` again. NEVER write or run a custom MCP client script.",
    ].join("\n");

    const dispatchRes = await mcpPost(ownerMcpUrl, ownerHeaders, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "submit_to_coding_agent",
        arguments: {
          workspaceId,
          agentName: args.agent,
          dispatchIntent: "required_delegate",
          task: taskPrompt,
          review: {
            transport: "mcp_events",
            enrollmentId: enr.id,
          },
        },
      },
    });
    const dispSc = dispatchRes.body?.result?.structuredContent;
    const workSessionId = dispSc?.workSessionId;
    recordAssertion(
      "real_crush_dispatch_accepted",
      dispatchRes.status === 200 && Boolean(workSessionId),
      `workSessionId=${workSessionId}, runId=${dispSc?.runId}, status=${dispSc?.status}`,
    );

    const evt1 = await waitFor(
      () => {
        const runRow = db.sqlite.prepare("select status, error_message, output_preview from acp_runs where work_session_id = ? limit 1").get(workSessionId);
        if (runRow && runRow.status === "failed") {
          throw new Error(`CRUSH worker failed: error=${runRow.error_message}\noutput_preview=${runRow.output_preview}`);
        }
        return receivedEvents.find((e) => e.signatureValid && e.payload?.eventType === "review.requested");
      },
      240_000,
      1000,
      "Round 1 signed review.requested wake event from real CRUSH worker",
    );
    const inv1Id = evt1.payload?.invocationId;
    recordAssertion("round1_real_worker_submission_and_wake", Boolean(inv1Id), `inv1Id=${inv1Id}, eventId=${evt1.eventId}`);

    const claim1 = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "claim_review_invocation", arguments: { invocationId: inv1Id, clientMutationId: `${runId}-c1` } },
    });
    const c1 = claim1.body?.result?.structuredContent;
    assert.ok(c1?.fencingToken, `Round 1 claim failed: ${JSON.stringify(claim1.body)}`);

    const inspect1 = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "get_review_packet", arguments: { invocationId: inv1Id, fencingToken: c1.fencingToken } },
    });
    const p1 = inspect1.body?.result?.structuredContent;
    assert.ok(p1?.canonicalPacketSha256 || p1?.packetSha256, `Round 1 inspect failed: ${JSON.stringify(inspect1.body)}`);

    const settle1 = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "submit_review_verdict",
        arguments: {
          invocationId: inv1Id,
          fencingToken: c1.fencingToken,
          packetSha256: p1.canonicalPacketSha256 ?? p1.packetSha256,
          verdict: "changes_requested",
          comments: "Good start. Please add two edge cases to validateConfig: (1) reject whitespace-only host strings such as '   ', and (2) when cfg.timeoutMs is provided (not undefined), require it to be a positive finite integer >= 1. Add unit tests for both edge cases in validator.test.mjs, run `node --test validator.test.mjs`, and resubmit.",
          requiredActions: [
            "Reject whitespace-only host strings in validator.mjs",
            "Validate optional timeoutMs as positive finite integer >= 1 in validator.mjs",
            "Add unit tests for both edge cases in validator.test.mjs and run node --test validator.test.mjs",
          ],
          clientMutationId: `${runId}-s1`,
        },
      },
    });
    recordAssertion(
      "round1_changes_requested_settled",
      settle1.status === 200 && !settle1.body?.result?.isError,
      "Round 1 changes_requested committed",
    );

    const evt2 = await waitFor(
      () => receivedEvents.find((e) => e.signatureValid && e.payload?.eventType === "review.requested" && e.payload?.invocationId !== inv1Id),
      360_000,
      1000,
      "Round 2 signed review.requested wake event after real CRUSH continuation",
    );
    const inv2Id = evt2.payload?.invocationId;
    recordAssertion("round2_real_worker_consumed_continuation_and_resubmitted", Boolean(inv2Id), `inv2Id=${inv2Id}, eventId=${evt2.eventId}`);

    const testOutput = execFileSync(process.execPath, ["--test", "validator.test.mjs"], {
      cwd: repoDir,
      encoding: "utf8",
      timeout: 30_000,
    });
    const validatorCode = readFileSync(join(repoDir, "validator.mjs"), "utf8");
    const validatorTestCode = readFileSync(join(repoDir, "validator.test.mjs"), "utf8");
    const hasEdgeCases =
      validatorCode.includes("timeoutMs")
      && (validatorCode.includes("trim") || validatorCode.includes("\\s"))
      && validatorTestCode.includes("timeoutMs");
    recordAssertion(
      "round2_generated_code_and_tests_verified",
      hasEdgeCases,
      "node --test validator.test.mjs passed and includes whitespace-host + timeoutMs edge cases.",
    );

    const claim2 = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "claim_review_invocation", arguments: { invocationId: inv2Id, clientMutationId: `${runId}-c2` } },
    });
    const c2 = claim2.body?.result?.structuredContent;
    assert.ok(c2?.fencingToken, `Round 2 claim failed: ${JSON.stringify(claim2.body)}`);

    const inspect2 = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "get_review_packet", arguments: { invocationId: inv2Id, fencingToken: c2.fencingToken } },
    });
    const p2 = inspect2.body?.result?.structuredContent;
    assert.ok(p2?.canonicalPacketSha256 || p2?.packetSha256, `Round 2 inspect failed: ${JSON.stringify(inspect2.body)}`);

    const sub2SnapshotRef =
      p2?.snapshotRef
      ?? p2?.submission?.snapshotRef
      ?? p2?.packet?.snapshotRef
      ?? db.sqlite.prepare("select snapshot_ref as snapshotRef from work_session_submissions where work_session_id = ? and submission_number = 2 limit 1").get(workSessionId)?.snapshotRef;
    if (sub2SnapshotRef) {
      let idx = 210;
      for (const relPath of ["validator.mjs", "validator.test.mjs"]) {
        await mcpPost(publicMcpUrl, revHeaders, {
          jsonrpc: "2.0",
          id: idx++,
          method: "tools/call",
          params: {
            name: "read_review_snapshot",
            arguments: {
              invocationId: inv2Id,
              fencingToken: c2.fencingToken,
              snapshotRef: sub2SnapshotRef,
              relativePath: relPath,
            },
          },
        });
      }
    }

    const settle2 = await mcpPost(publicMcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "submit_review_verdict",
        arguments: {
          invocationId: inv2Id,
          fencingToken: c2.fencingToken,
          packetSha256: p2.canonicalPacketSha256 ?? p2.packetSha256,
          verdict: "approve",
          comments: "Whitespace-only host and timeoutMs edge cases and unit tests verified.",
          clientMutationId: `${runId}-s2`,
        },
      },
    });
    recordAssertion(
      "round2_approved",
      settle2.status === 200 && !settle2.body?.result?.isError,
      settle2.status === 200 && !settle2.body?.result?.isError
        ? "Round 2 approved."
        : `Round 2 approve failed: ${JSON.stringify(settle2.body)}`,
    );

    // Strict causal chain verification (exact consumption binding + execution identity hash!)
    const causal = verifyControlledWorkerCausalChain(db.sqlite, workSessionId);
    recordAssertion(
      "runtime_causal_chain_verified",
      causal.ok,
      causal.ok
        ? `runId=${causal.workerRunId}, mode=${causal.continuationMode}, att1=${causal.firstSubmissionDispatchAttemptId} (#${causal.firstSubmissionAttemptNumber}), att2=${causal.secondSubmissionDispatchAttemptId} (#${causal.secondSubmissionAttemptNumber}), cont=${causal.continuationId}, terminal=${causal.terminalWorkSessionState}`
        : `${causal.code}: ${causal.reason}`,
    );

    const acceptedAttempts = db.sqlite.prepare(`
      select dispatch_idempotency_key as dispatchKey,
             attempt_number as attemptNumber,
             status,
             agent_id as agentId,
             remote_run_id as remoteRunId,
             execution_identity_sha256 as executionIdentitySha256
        from acp_run_dispatch_attempts
       where run_id = ?
       order by attempt_number asc
    `).all(causal.workerRunId);

    const contRow = db.sqlite.prepare(`
      select id,
             status,
             consumed_by_run_id as consumedByRunId,
             consumed_by_attempt_number as consumedByAttemptNumber,
             consumed_by_dispatch_idempotency_key as consumedByDispatchIdempotencyKey,
             resulting_submission_id as resultingSubmissionId,
             consumed_at as consumedAt
        from continuations
       where id = ?
    `).get(causal.continuationId);

    const receipt = {
      schema: "kontrol.o24-real-inference-worker-acceptance.v1",
      classification: "real_inference_backed_worker_execution",
      workerExecutionType: "real_crush_cli_adapter",
      liveInferenceModelClaimed: true,
      externalHostParityClaimed: false,
      runId,
      harnessRunId,
      measuredRuntimeIdentity: {
        buildId: liveIdentity.buildId,
        artifactPath: resolve(liveIdentity.artifactPath),
        schemaVersion: measuredSchemaVersion,
        deploymentId: null,
      },
      verifiedArtifactMetadata: {
        buildId: buildMeta.buildId,
        contentSha256: buildMeta.contentSha256,
        artifactPath: candidateDir,
      },
      adapterMetadata: {
        agentName: args.agent,
        adapterScript: adapterScript,
        adapterContentSha256,
        adapterFromImmutableCandidate: true,
        workerExecutable: crushBin,
        workerExecutableSha256,
        workerVersion: crushVersion,
        modelRoute: args.model,
        redactedConfigIdentitySha256,
      },
      workerQualificationIdentity,
      workSessionId,
      workerRunId: causal.workerRunId,
      workerDispatchAttemptId: causal.workerDispatchAttemptId,
      workerDispatchAttemptStatus: causal.workerDispatchAttemptStatus,
      acceptedDispatchAttempts: acceptedAttempts,
      firstSubmissionId: causal.firstSubmissionId,
      firstReviewId: causal.firstReviewId,
      continuationId: causal.continuationId,
      continuationMode: causal.continuationMode,
      continuationConsumption: contRow,
      secondSubmissionId: causal.secondSubmissionId,
      secondReviewId: causal.secondReviewId,
      terminalWorkSessionState: causal.terminalWorkSessionState,
      invocations: [inv1Id, inv2Id],
      subscriptionId: healthySubId,
      workerUnitTestSummary: testOutput.trim().slice(-400),
      completedAt: new Date().toISOString(),
      ok: assertions.every((a) => a.ok),
      assertions,
    };
    const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
    if (args.output) {
      const outPath = resolve(args.output);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, serialized, { mode: 0o600 });
    }
    if (args.json) {
      process.stdout.write(serialized);
    } else {
      console.log(`\nREAL WORKER QUALIFICATION PASS (build=${buildMeta.buildId}, assertions=${assertions.length}/${assertions.length})`);
    }
  } catch (err) {
    console.error("\nREAL WORKER QUALIFICATION FAILED:", err);
    if (candidateStderr.length) console.error("CANDIDATE STDERR (tail):", candidateStderr.join("").slice(-2000));
    if (adapterStderr.length) console.error("ADAPTER STDERR (tail):", adapterStderr.join("").slice(-1500));
    process.exitCode = 1;
  } finally {
    if (adapterChild && !adapterChild.killed) {
      adapterChild.kill("SIGTERM");
      await new Promise((r) => {
        const t = setTimeout(() => { try { adapterChild.kill("SIGKILL"); } catch {} r(); }, 3000);
        adapterChild.once("exit", () => { clearTimeout(t); r(); });
      });
    }
    if (candidateChild && !candidateChild.killed) {
      candidateChild.kill("SIGTERM");
      await new Promise((r) => {
        const t = setTimeout(() => { try { candidateChild.kill("SIGKILL"); } catch {} r(); }, 3000);
        candidateChild.once("exit", () => { clearTimeout(t); r(); });
      });
    }
    if (db) db.close();
    await new Promise((r) => webhookServer.close(() => r()));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main();
