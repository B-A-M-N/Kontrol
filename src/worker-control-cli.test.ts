import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  buildWorkerControlToolArguments,
  callWorkerControl,
  decodeWorkerControlClaims,
  parseWorkerControlArgs,
} from "./worker-control-cli.js";
import { createWorkerControlToken, verifyWorkerControlClaims } from "./worker-control-credential.js";
import { validateLiveWorkerControlClaims } from "./server/session-authority.js";
import { createServer } from "./server.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { createAgentRegistryManager } from "./acp-registry.js";
import { createAgentMessageManager } from "./agent-messages.js";
import { canonicalizeExecutionIdentity } from "./review-thread/worker-execution-identity.js";

const root = mkdtempSync(join(tmpdir(), "worker-control-cli-"));
const workspaceRoot = join(root, "workspace");
const stateDir = join(root, "state");
const configDir = join(root, "config");
const worktreeRoot = join(root, "worktrees");
mkdirSync(workspaceRoot, { recursive: true });
mkdirSync(stateDir, { recursive: true });
mkdirSync(configDir, { recursive: true });
mkdirSync(worktreeRoot, { recursive: true });
writeFileSync(join(workspaceRoot, "README.md"), "worker control test\n");

const AGENT_SECRET = "worker-control-test-agent-secret-32chars";
const REVIEWER_SECRET = "worker-control-test-reviewer-secret-32chars";
const ADAPTER_SECRET = "worker-control-test-adapter-secret-32chars";

// ── 1. CLI argument parsing & claim-injected schemas (no signing secret) ──
const ask = parseWorkerControlArgs(["ask", "--body", "Which environment?", "--client-mutation-id", "ask-1"]);
assert.equal(ask.ok, true);
assert.equal(ask.request?.tool, "post_agent_message");
assert.deepEqual(ask.request?.args, {
  kind: "clarification_request",
  title: "Worker question",
  body: "Which environment?",
  expectsReply: true,
  clientMutationId: "ask-1",
});
assert.equal(parseWorkerControlArgs(["ask"]).ok, false);

const awaitReply = parseWorkerControlArgs(["await-reply", "--message-id", "msg-1", "--timeout-ms", "5000"]);
assert.equal(awaitReply.ok, true);
assert.equal(awaitReply.request?.tool, "await_agent_reply");

const ack = parseWorkerControlArgs(["ack", "--reply-id", "rep-1", "--reply-revision", "2"]);
assert.equal(ack.ok, true);
assert.equal(ack.request?.tool, "ack_agent_reply");
assert.deepEqual(ack.request?.args, { replyId: "rep-1", replyRevision: 2 });
assert.equal(parseWorkerControlArgs(["ack", "--reply-id", "rep-1"]).ok, false, "ack requires --reply-revision");

// ── 2. Live Kontrol HTTP MCP server integration test ──
const config = loadConfig({
  KONTROL_CONFIG_DIR: configDir,
  KONTROL_ALLOWED_ROOTS: workspaceRoot,
  KONTROL_STATE_DIR: stateDir,
  KONTROL_WORKTREE_ROOT: worktreeRoot,
  KONTROL_AUTH_MODE: "tunnel",
  KONTROL_TUNNEL_REVIEWER_SECRET: REVIEWER_SECRET,
  KONTROL_ACP_ENABLED: "true",
  KONTROL_ACP_AGENT_SECRET: AGENT_SECRET,
  KONTROL_ACP_REVIEWER_SECRET: REVIEWER_SECRET,
  KONTROL_ACP_ADAPTER_SECRET: ADAPTER_SECRET,
  KONTROL_POLICY_MODE: "allow",
  KONTROL_TOOL_MODE: "full",
  KONTROL_LOG_LEVEL: "error",
  KONTROL_BUILD_ID: "worker-control-live-test",
});

const running = createServer(config);
const httpServer = running.app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => httpServer.once("listening", resolve));
const address = httpServer.address();
assert.ok(address && typeof address === "object");
const mcpUrl = `http://127.0.0.1:${address.port}/mcp`;

// Open handles against the same live SQLite state dir to seed and inspect durable state.
const db = openDatabase(stateDir);
const workSessions = createWorkSessionManager(db);
const agentRegistry = createAgentRegistryManager(db);
const agentMessages = createAgentMessageManager(db);

try {
  // Open workspace via real reviewer MCP client so workspace_sessions row exists.
  const reviewerClient = new Client({ name: "worker-control-reviewer", version: "1.0.0" });
  const reviewerTransport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { "x-kontrol-reviewer-token": REVIEWER_SECRET } },
  });
  await reviewerClient.connect(reviewerTransport);
  let workspaceSessionId = "";
  try {
    const opened = await reviewerClient.callTool({
      name: "open_workspace",
      arguments: { path: workspaceRoot },
    });
    const structured = (opened as { structuredContent?: { workspaceId?: string } }).structuredContent;
    assert.ok(structured?.workspaceId, "open_workspace returned a workspaceId");
    workspaceSessionId = structured.workspaceId;
  } finally {
    await reviewerClient.close();
  }

  const workSession = workSessions.create({
    workspaceSessionId,
    submittedBy: "hermes-agent",
    title: "Worker control live test",
    ownerContextId: "owner-test",
  });
  const leaseResult = workSessions.acquireWorkspaceLease({
    canonicalRoot: workspaceRoot,
    workspaceSessionId,
    workSessionId: workSession.id,
    ownerInstanceId: "test-instance",
    ttlMs: 120_000,
  });
  assert.equal(leaseResult.acquired, true);
  const leaseNonce = leaseResult.lease.leaseNonce;

  const registered = agentRegistry.register({
    name: "hermes-agent",
    url: "http://127.0.0.1:9999",
    role: "agent",
    runtimeMetadata: {
      adapter: "hermes-native",
      provider: "nvidia",
      model: "nvidia/nemotron-3-ultra-550b-a55b",
      providerGeneration: "prov-gen-live-1",
    },
  });
  const run = agentRegistry.createRun({
    agentName: "hermes-agent",
    agentId: registered.id,
    workspaceSessionId,
    workSessionId: workSession.id,
    status: "running",
    attemptNumber: 1,
  });
  agentRegistry.beginDispatchAttempt({
    key: "disp-live-1",
    runId: run.runId,
    agentId: registered.id,
    attemptNumber: 1,
  });
  const pinnedLive = canonicalizeExecutionIdentity({
    agentId: registered.id,
    providerGeneration: "prov-gen-live-1",
  })!;
  agentRegistry.updateDispatchAttempt("disp-live-1", {
    status: "accepted",
    remoteRunId: "remote-live-1",
    executionIdentityJson: pinnedLive.identityJson,
    executionIdentitySha256: pinnedLive.identitySha256,
    executionIdentitySource: "peer_acceptance",
  });

  const token = createWorkerControlToken({
    secret: AGENT_SECRET,
    binding: {
      kind: "acp",
      bindingId: `${run.runId}:1`,
      workSessionId: workSession.id,
      workspaceSessionId,
      workspaceLeaseNonce: leaseNonce,
      runId: run.runId,
      attemptNumber: 1,
      agentId: registered.id,
      providerGeneration: "prov-gen-live-1",
    },
  });

  const decoded = decodeWorkerControlClaims(token);
  const builtAckArgs = buildWorkerControlToolArguments(ack.request!, decoded);
  assert.equal(builtAckArgs.sessionId, workSession.id);
  assert.equal(builtAckArgs.deliveryAttemptId, `${run.runId}:1`);
  assert.equal(builtAckArgs.replyId, "rep-1");
  assert.equal(builtAckArgs.replyRevision, 2);

  // Live claim validation passes for active attempt 1
  const verified = verifyWorkerControlClaims({ token, secret: AGENT_SECRET });
  assert.equal(validateLiveWorkerControlClaims(verified, { workSessions, agentRegistry }), true);

  // Write ephemeral credential file (mode 0600) — NO signing secret passed to CLI
  const credentialPath = join(root, "credential");
  writeFileSync(credentialPath, token, { mode: 0o600 });
  chmodSync(credentialPath, 0o600);

  // Verify narrow tools/list and forbidden tools over real MCP Streamable HTTP
  const probeClient = new Client({ name: "worker-control-probe", version: "1.0.0" });
  const probeTransport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { authorization: `Bearer ${token}`, "x-kontrol-worker-token": token } },
  });
  await probeClient.connect(probeTransport);
  try {
    const listed = await probeClient.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["ack_agent_reply", "await_agent_reply", "post_agent_message"],
      "worker-control connection sees ONLY the three question-channel tools");

    for (const forbiddenTool of ["provide_policy_approval", "provide_review_feedback", "bash", "write"]) {
      let rejected = false;
      try {
        const res = await probeClient.callTool({ name: forbiddenTool, arguments: {} });
        if ((res as { isError?: boolean }).isError) rejected = true;
      } catch {
        rejected = true;
      }
      assert.equal(rejected, true, `forbidden tool ${forbiddenTool} must be unavailable/rejected for worker-control`);
    }
  } finally {
    await probeClient.close();
  }

  // Real end-to-end ask -> reviewer resolve -> await-reply -> ack over MCP HTTP
  const posted = await callWorkerControl({
    request: ask.request!,
    credentialPath,
    url: mcpUrl,
  });
  const postedStructured = (posted as { structuredContent?: { messageId?: string } }).structuredContent;
  assert.ok(postedStructured?.messageId, "post_agent_message returned a real messageId over MCP HTTP");

  // Reviewer resolves the message through the real MCP `resolve_agent_message` tool
  const replyReviewer = new Client({ name: "worker-control-reply-reviewer", version: "1.0.0" });
  const replyReviewerTransport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { "x-kontrol-reviewer-token": REVIEWER_SECRET } },
  });
  await replyReviewer.connect(replyReviewerTransport);
  let replyId = "";
  let replyRevision = 1;
  try {
    const resolvedTool = await replyReviewer.callTool({
      name: "resolve_agent_message",
      arguments: {
        sessionId: workSession.id,
        messageId: postedStructured.messageId,
        reply: "Use staging.",
      },
    });
    const resolvedStructured = (resolvedTool as { structuredContent?: { replyId?: string; replyRevision?: number } }).structuredContent;
    assert.ok(resolvedStructured?.replyId, "resolve_agent_message created a durable reply");
    replyId = resolvedStructured.replyId;
    replyRevision = resolvedStructured.replyRevision ?? 1;
  } finally {
    await replyReviewer.close();
  }

  const awaited = await callWorkerControl({
    request: { tool: "await_agent_reply", args: { messageId: postedStructured.messageId, timeoutMs: 2_000 } },
    credentialPath,
    url: mcpUrl,
  });
  const awaitedStructured = (awaited as { structuredContent?: { replyId?: string; replyRevision?: number; body?: string } }).structuredContent;
  assert.equal(awaitedStructured?.replyId, replyId);
  assert.equal(awaitedStructured?.body, "Use staging.");

  const acked = await callWorkerControl({
    request: {
      tool: "ack_agent_reply",
      args: { replyId, replyRevision },
    },
    credentialPath,
    url: mcpUrl,
  });
  assert.equal((acked as { isError?: boolean }).isError, undefined, "ack_agent_reply succeeded over real MCP HTTP");

  // ── 2b. Top-level `kontrol worker ask|await-reply|ack` CLI dispatch regression ──
  // Exercises `src/cli.ts` directly (where `main(process.argv.slice(2))` strips `"worker"`
  // and passes `args` into `parseWorkerControlArgs(args)`), ensuring the public CLI
  // never slices off the subcommand token.
  {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const tsxBin = join(repoRoot, "node_modules", ".bin", "tsx");
    const cliEntry = join(repoRoot, "src", "cli.ts");
    const cliEnv = {
      ...process.env,
      KONTROL_WORKER_CONTROL_FILE: credentialPath,
      KONTROL_MCP_URL: mcpUrl,
    };

    const runCli = (args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> =>
      new Promise((resolvePromise) => {
        const child = spawn(tsxBin, [cliEntry, ...args], {
          cwd: repoRoot,
          env: cliEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => { stdout += String(chunk); });
        child.stderr.on("data", (chunk) => { stderr += String(chunk); });
        child.on("close", (code) => {
          resolvePromise({ status: code, stdout, stderr });
        });
      });

    const askCli = await runCli(
      ["worker", "ask", "--kind", "clarification_request", "--title", "CLI dispatch test", "--body", "Top-level CLI ask?", "--client-mutation-id", "cli-ask-1"],
    );
    assert.equal(askCli.status, 0, `kontrol worker ask failed: ${askCli.stderr || askCli.stdout}`);
    const askCliJson = JSON.parse(askCli.stdout) as { structuredContent?: { messageId?: string } };
    const cliMessageId = askCliJson.structuredContent?.messageId;
    assert.ok(cliMessageId, "top-level kontrol worker ask returned messageId");

    // Resolve via reviewer so await-reply and ack can run immediately via CLI
    const cliReplyReviewer = new Client({ name: "worker-control-cli-reply-reviewer", version: "1.0.0" });
    const cliReplyTransport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: { headers: { "x-kontrol-reviewer-token": REVIEWER_SECRET } },
    });
    await cliReplyReviewer.connect(cliReplyTransport);
    try {
      await cliReplyReviewer.callTool({
        name: "resolve_agent_message",
        arguments: {
          sessionId: workSession.id,
          messageId: cliMessageId,
          reply: "Top-level CLI reply.",
        },
      });
    } finally {
      await cliReplyReviewer.close();
    }

    const awaitCli = await runCli(
      ["worker", "await-reply", "--message-id", cliMessageId!, "--timeout-ms", "5000"],
    );
    assert.equal(awaitCli.status, 0, `kontrol worker await-reply failed: ${awaitCli.stderr || awaitCli.stdout}`);
    const awaitCliJson = JSON.parse(awaitCli.stdout) as { structuredContent?: { replyId?: string; replyRevision?: number; body?: string } };
    assert.equal(awaitCliJson.structuredContent?.body, "Top-level CLI reply.");
    const cliReplyId = awaitCliJson.structuredContent?.replyId;
    const cliReplyRevision = awaitCliJson.structuredContent?.replyRevision ?? 1;
    assert.ok(cliReplyId, "top-level kontrol worker await-reply returned replyId");

    const ackCli = await runCli(
      ["worker", "ack", "--reply-id", cliReplyId!, "--reply-revision", String(cliReplyRevision)],
    );
    assert.equal(ackCli.status, 0, `kontrol worker ack failed: ${ackCli.stderr || ackCli.stdout}`);
    const ackCliJson = JSON.parse(ackCli.stdout) as { isError?: boolean };
    assert.notEqual(ackCliJson.isError, true, "top-level kontrol worker ack succeeded");
  }

  // Supersede attempt 1 with attempt 2: token from attempt 1 must lose live authority immediately!
  agentRegistry.updateRun(run.runId, { attemptNumber: 2 });
  agentRegistry.beginDispatchAttempt({
    key: "disp-live-2",
    runId: run.runId,
    agentId: registered.id,
    attemptNumber: 2,
  });
  agentRegistry.updateDispatchAttempt("disp-live-2", { status: "accepted", remoteRunId: "remote-live-2" });
  assert.equal(validateLiveWorkerControlClaims(verified, { workSessions, agentRegistry }), false,
    "attempt 1 token must be rejected as soon as attempt 2 takes ownership");
} finally {
  agentRegistry.close();
  db.close();
  httpServer.closeAllConnections();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  await running.close();
  rmSync(root, { recursive: true, force: true });
}

// K-REV-076 / K-REV-080: CRUSH adapter MCP endpoint resolution & guarded pre-spawn credential lifecycle.
{
  const crushMod = await import("../scripts/acp-crush-adapter.mjs");
  assert.equal(
    crushMod.resolveCrushMcpUrl({ mcpUrl: "http://127.0.0.1:18705/mcp/", acpUrl: "http://127.0.0.1:7676/acp" }),
    "http://127.0.0.1:18705/mcp",
    "explicit KONTROL_MCP_URL takes precedence",
  );
  assert.equal(
    crushMod.resolveCrushMcpUrl({ mcpUrl: "", acpUrl: "http://127.0.0.1:18705/acp" }),
    "http://127.0.0.1:18705/mcp",
    "canonical fallback replaces trailing /acp with /mcp without routing to production",
  );
  assert.equal(
    crushMod.resolveCrushMcpUrl({ mcpUrl: undefined, acpUrl: "https://kontrol.example.com/base/acp/" }),
    "https://kontrol.example.com/base/mcp",
    "canonical fallback preserves base path prefix",
  );
  assert.equal(
    crushMod.resolveCrushMcpUrl({ mcpUrl: undefined, acpUrl: "http://127.0.0.1:18705" }),
    "http://127.0.0.1:18705/mcp",
    "canonical fallback appends /mcp to origin-only URL",
  );
  assert.throws(
    () => crushMod.resolveCrushMcpUrl({ mcpUrl: "", acpUrl: "" }),
    /Missing Kontrol MCP endpoint/,
    "missing both endpoints must fail closed rather than defaulting to production",
  );
  assert.throws(
    () => crushMod.resolveCrushMcpUrl({ mcpUrl: "not-a-url", acpUrl: "http://127.0.0.1:18705/acp" }),
    /Invalid KONTROL_MCP_URL/,
    "invalid explicit KONTROL_MCP_URL must fail closed",
  );
  assert.throws(
    () => crushMod.resolveCrushMcpUrl({ mcpUrl: "http://user:supersecret@127.0.0.1:18705/mcp", acpUrl: "" }),
    (err: unknown) => err instanceof Error && /embedded URL credentials/.test(err.message) && !err.message.includes("supersecret"),
    "embedded URL credentials must be rejected without echoing secrets",
  );
  assert.throws(
    () => crushMod.resolveCrushMcpUrl({ mcpUrl: "http://127.0.0.1:18705/mcp#frag", acpUrl: "" }),
    /URL fragments are forbidden/,
    "URL fragments must be rejected",
  );
  assert.throws(
    () => crushMod.resolveCrushMcpUrl({ mcpUrl: "http://127.0.0.1:18705/wrong", acpUrl: "" }),
    /expected a path ending in \/mcp/,
    "unsupported MCP path must be rejected",
  );
  assert.throws(
    () => crushMod.resolveCrushMcpUrl({ mcpUrl: "file:///etc/passwd", acpUrl: "http://127.0.0.1:18705/acp" }),
    /Invalid KONTROL_MCP_URL protocol/,
    "non-http(s) KONTROL_MCP_URL must fail closed",
  );
  assert.throws(
    () => crushMod.resolveCrushMcpUrl({ mcpUrl: "", acpUrl: "ftp://127.0.0.1:18705/acp" }),
    /Invalid KONTROL_ACP_URL protocol/,
    "non-http(s) KONTROL_ACP_URL fallback must fail closed",
  );

  // workerEnvironment resolves canonically from explicit source KONTROL_ACP_URL when KONTROL_MCP_URL is unset
  const workerEnv = crushMod.workerEnvironment(
    {
      workspaceSessionId: "ws-krev076",
      workSessionId: "wsess-krev076",
      workerControlFile: "/tmp/kontrol-worker-control.json",
    },
    { KONTROL_ACP_URL: "http://127.0.0.1:18705/acp" },
  );
  assert.equal(workerEnv.KONTROL_MCP_URL, "http://127.0.0.1:18705/mcp");

  // Guarded launch: invalid endpoint fails BEFORE credential creation
  let credCreated = 0;
  let credCleaned = 0;
  await assert.rejects(
    () => crushMod.prepareGuardedCrushLaunch({
      run: { workSessionId: "wsess-bad-ep" },
      endpointEnv: { KONTROL_MCP_URL: "http://user:pw@127.0.0.1:18705/mcp" },
      prepareCredential: () => { credCreated += 1; },
      buildLaunch: () => ({ command: "crush", args: [], env: {} }),
      persistReceipt: async () => undefined,
      cleanupCredential: () => { credCleaned += 1; },
    }),
    /embedded URL credentials/,
  );
  assert.equal(credCreated, 0, "credential must NOT be issued before endpoint validation");

  // Guarded launch: buildLaunch failure cleans up temporary credential
  credCreated = 0;
  credCleaned = 0;
  await assert.rejects(
    () => crushMod.prepareGuardedCrushLaunch({
      run: { workSessionId: "wsess-build-fail" },
      endpointEnv: { KONTROL_ACP_URL: "http://127.0.0.1:18705/acp" },
      prepareCredential: () => { credCreated += 1; },
      buildLaunch: () => { throw new Error("simulated launch prep failure"); },
      persistReceipt: async () => undefined,
      cleanupCredential: () => { credCleaned += 1; },
    }),
    /simulated launch prep failure/,
  );
  assert.equal(credCreated, 1);
  assert.equal(credCleaned, 1, "temporary credential must be cleaned up on launch prep failure");

  // Guarded launch: receipt persistence failure cleans up temporary credential
  credCreated = 0;
  credCleaned = 0;
  await assert.rejects(
    () => crushMod.prepareGuardedCrushLaunch({
      run: { workSessionId: "wsess-receipt-fail" },
      endpointEnv: { KONTROL_ACP_URL: "http://127.0.0.1:18705/acp" },
      prepareCredential: () => { credCreated += 1; },
      buildLaunch: () => ({ command: "crush", args: [], env: {} }),
      persistReceipt: async () => { throw new Error("disk full"); },
      cleanupCredential: () => { credCleaned += 1; },
    }),
    /disk full/,
  );
  assert.equal(credCreated, 1);
  assert.equal(credCleaned, 1, "temporary credential must be cleaned up on receipt persistence failure");
}

console.log("worker-control-cli.test.ts: all assertions passed");
