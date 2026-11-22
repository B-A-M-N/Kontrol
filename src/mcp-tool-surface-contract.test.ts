import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "./mcp/workspace-server.js";
import {
  mcpServerVersionFromBuildMeta,
  readMcpServerVersion,
  readMcpServerVersionFromBuildMeta,
} from "./mcp/tool-logging.js";
import { assertRequiredInspectionTools, REQUIRED_INSPECTION_TOOLS, toolNames } from "./mcp/tool-names.js";
import { compareCatalogActionManifest, fingerprintToolCatalog, REQUIRED_ACP_WORKFLOW_ACTIONS, TOOL_CATALOG_ACK_CAPABILITY, TOOL_CATALOG_ACK_METHOD } from "./mcp/tool-catalog-handshake.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { loadConfig } from "./config.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { WorkspaceRegistry } from "./workspaces.js";
import { openDatabase } from "./db/client.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { resolveTestGitIdentity } from "./test-git-identity.js";
import { registerBridgeToolsFront } from "./bridge/register.js";

// ChatGPT ordering probe (ACP-enabled path): the ACP-disabled matrix below
// never registers bridge tools, so its <55 check skips them. Probe the front
// slice directly (registration order = tools/list order) and prove the
// critical workflow tools fit, with headroom for open_workspace as the
// first workspace tool after the front slice.
{
  const registered: string[] = [];
  const fakeServer = {
    registerTool: (name: string, _cfg: unknown, _handler: unknown) => { registered.push(name); },
  };
  registerBridgeToolsFront(fakeServer as never, {} as never);
  const CRITICAL = [
    "get_work_session", "submit_to_coding_agent", "call_acp_agent",
    "discover_agents", "get_work_result", "get_acp_run_output", "await_work_session_events",
    "post_reviewer_message", "post_agent_message", "resolve_agent_message",
    "ack_agent_reply", "provide_review_feedback", "submit_for_review",
    "check_review_status", "list_pending_reviews",
    "get_supervisor_decision_input", "submit_supervisor_decision",
  ];
  for (const critical of CRITICAL) {
    const at = registered.indexOf(critical);
    assert.ok(at >= 0, `front bridge slice must register ${critical}`);
    assert.ok(at < 55, `front bridge tool ${critical} must be within the first 55 (found at ${at + 1})`);
  }
  assert.ok(registered.length + 1 <= 55,
    `front slice (${registered.length}) + open_workspace must fit in 55, got ${registered.length + 1}`);
  const fullServerTools = [{ name: "open_workspace" }, ...registered.map((name) => ({ name }))];
  const fullComparison = compareCatalogActionManifest(
    fullServerTools,
    fullServerTools,
    REQUIRED_ACP_WORKFLOW_ACTIONS.filter((a) => fullServerTools.some((t) => t.name === a)),
  );
  assert.equal(fullComparison.hostActionsAvailable, true);
  const degradedComparison = compareCatalogActionManifest(
    fullServerTools,
    fullServerTools.filter((t) => t.name !== "submit_to_coding_agent"),
    ["open_workspace", "submit_to_coding_agent"],
  );
  assert.equal(degradedComparison.hostActionsAvailable, false);
  assert.deepEqual(degradedComparison.missingRequiredActions, ["submit_to_coding_agent"]);
  console.log(`mcp-tool-surface-contract.test.ts: front bridge slice ${registered.length} tools, critical workflow within 55 — passed`);
}

// Packaged candidates with the same npm version but different executable-tree
// identities must advertise different MCP server versions.
const fixtureRoot = mkdtempSync(join(tmpdir(), "kontrol-tool-surface-"));
try {
  const releaseA = join(fixtureRoot, "release-a");
  const releaseB = join(fixtureRoot, "release-b");
  mkdirSync(releaseA, { recursive: true });
  mkdirSync(releaseB, { recursive: true });
  writeFileSync(join(releaseA, "build-meta.json"), JSON.stringify({ version: "1.0.4", contentSha256: "a".repeat(64) }));
  writeFileSync(join(releaseB, "build-meta.json"), JSON.stringify({ version: "1.0.4", contentSha256: "b".repeat(64) }));
  const versionA = readMcpServerVersionFromBuildMeta(join(releaseA, "build-meta.json"));
  const versionB = readMcpServerVersionFromBuildMeta(join(releaseB, "build-meta.json"));
  assert.equal(versionA, `1.0.4+${"a".repeat(64)}`);
  assert.equal(versionB, `1.0.4+${"b".repeat(64)}`);
  assert.notEqual(versionA, versionB, "different packaged content identities cannot share an MCP version");
  assert.equal(mcpServerVersionFromBuildMeta({ version: "1.0.4", contentSha256: "invalid" }), "1.0.4");
} finally {
  rmSync(fixtureRoot, { recursive: true, force: true });
}

assert.throws(
  () => assertRequiredInspectionTools(new Set([REQUIRED_INSPECTION_TOOLS[0]])),
  /missing required inspection tool\(s\): grep, glob, ls, git_status, git_log, git_diff, git_show/,
  "the contract assertion must fail closed when a required tool is omitted",
);

const harnessRoot = mkdtempSync(join(tmpdir(), "kontrol-tool-surface-matrix-"));
const workspaceRoot = join(harnessRoot, "workspace");
mkdirSync(workspaceRoot, { recursive: true });

const modeExpectations: Record<string, { present: string[]; absent: string[] }> = {
  minimal: {
    present: [toolNames.write, toolNames.edit, toolNames.shell, toolNames.pollProcess, toolNames.execCommand, toolNames.writeStdin],
    absent: ["apply_patch"],
  },
  full: {
    present: [toolNames.write, toolNames.edit, toolNames.shell, toolNames.pollProcess, toolNames.execCommand, toolNames.writeStdin],
    absent: ["apply_patch"],
  },
  codex: {
    present: ["apply_patch", toolNames.execCommand, toolNames.writeStdin, toolNames.pollProcess],
    absent: [toolNames.write, toolNames.edit, toolNames.shell],
  },
};

try {
  for (const [mode, expectation] of Object.entries(modeExpectations)) {
    const configDir = join(harnessRoot, `config-${mode}`);
    const stateDir = join(harnessRoot, `state-${mode}`);
    const snapshotStoreRoot = join(harnessRoot, `snapshots-${mode}`);
    mkdirSync(configDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(snapshotStoreRoot, { recursive: true });
    const config = loadConfig({
      KONTROL_CONFIG_DIR: configDir,
      KONTROL_ALLOWED_ROOTS: workspaceRoot,
      KONTROL_STATE_DIR: stateDir,
      KONTROL_WORKTREE_ROOT: join(harnessRoot, `worktrees-${mode}`),
      KONTROL_AUTH_MODE: "tunnel",
      KONTROL_ACP_ENABLED: "false",
      KONTROL_POLICY_MODE: "allow",
      KONTROL_LOG_LEVEL: "error",
      KONTROL_WIDGETS: "full",
      KONTROL_TOOL_MODE: mode,
    });
    const workspaces = new WorkspaceRegistry(config);
    const checkpoints = createReviewCheckpointManager({ snapshotStoreRoot });
    const processSessions = new ProcessSessionManager({ childEnvironmentAllowlist: [] });
    let observedHandshake: { status: "accepted" | "rejected"; reason?: string; serverCatalogSha256?: string; hostCatalogSha256: string } | undefined;
    const server = createServerWithHandshakeObserver(
      config,
      workspaces,
      checkpoints,
      processSessions,
      { mcpSessionId: `tool-surface-${mode}` },
      (_sessionId, result) => { observedHandshake = result; },
    );
    const client = new Client({ name: `mcp-tool-surface-${mode}`, version: "1.0.0" }, {
      capabilities: { extensions: { [TOOL_CATALOG_ACK_CAPABILITY]: { contractVersion: 1 } } },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      assert.equal(client.getServerVersion()?.version, readMcpServerVersion(),
        `${mode} MCP initialize must advertise the runtime tool-surface version`);
      assert.equal((client.getServerCapabilities()?.extensions?.[TOOL_CATALOG_ACK_CAPABILITY] as { contractVersion?: unknown } | undefined)?.contractVersion, 1,
        `${mode} must advertise the tool-catalog acknowledgement extension`);
      const listed = await client.listTools();
      const fingerprint = fingerprintToolCatalog({ tools: listed.tools });
      // Capped hosts (ChatGPT registers ~55 tools) keep the first entries in
      // tools/list order; the dispatch/result/messaging workflow must fit.
      // Reorder registrations (bridge/register.ts, workspace-server.ts) if
      // this fails — do not weaken the cap constant.
      const CRITICAL_CHATGPT_WORKFLOW_TOOLS = [
        "open_workspace", "get_work_session", "submit_to_coding_agent", "call_acp_agent",
        "discover_agents", "get_work_result", "get_acp_run_output", "await_work_session_events",
        "post_reviewer_message", "post_agent_message", "resolve_agent_message",
        "ack_agent_reply", "provide_review_feedback", "submit_for_review",
        "check_review_status", "list_pending_reviews",
        "get_supervisor_decision_input", "submit_supervisor_decision",
        "open_approval_center", "list_pending_approvals", "get_approval_status",
        "report_approval_presentation", "acknowledge_approval_presentation",
        "provide_policy_approval", "list_policy_grants",
      ];
      const orderedNames = listed.tools.map((tool: { name: string }) => tool.name);
      for (const critical of CRITICAL_CHATGPT_WORKFLOW_TOOLS) {
        const at = orderedNames.indexOf(critical);
        if (at < 0) continue; // mode-excluded (e.g. minimal toolMode or KONTROL_ACP_ENABLED=false); order only constrains served tools
        assert.ok(at < 55, `${mode} critical workflow tool ${critical} must be within the first 55 tools (found at ${at + 1})`);
      }
      assert.ok(fingerprint, `${mode} tools/list catalog must be fingerprintable`);
      await client.notification({
        method: TOOL_CATALOG_ACK_METHOD,
        params: {
          contractVersion: 1,
          serverVersion: client.getServerVersion()!.version,
          hostCatalogSha256: fingerprint.sha256,
          hostToolCount: fingerprint.toolCount,
        },
      } as never);
      assert.equal(observedHandshake?.status, "accepted", `${mode} exact host catalog acknowledgement should be accepted: ${JSON.stringify(observedHandshake)}`);
      assert.equal(observedHandshake?.serverCatalogSha256, fingerprint.sha256);
      await client.notification({
        method: TOOL_CATALOG_ACK_METHOD,
        params: {
          contractVersion: 1,
          serverVersion: client.getServerVersion()!.version,
          hostCatalogSha256: "0".repeat(64),
          hostToolCount: fingerprint.toolCount,
        },
      } as never);
      assert.equal(observedHandshake?.status, "rejected", `${mode} stale host catalog acknowledgement must be rejected`);
      assert.equal(observedHandshake?.reason, "host_catalog_fingerprint_mismatch");
      await client.notification({
        method: TOOL_CATALOG_ACK_METHOD,
        params: {
          contractVersion: 1,
          serverVersion: "stale-immutable-server-version",
          hostCatalogSha256: fingerprint.sha256,
          hostToolCount: fingerprint.toolCount,
        },
      } as never);
      assert.equal(observedHandshake?.status, "rejected", `${mode} a stale connected host version must be rejected`);
      assert.equal(observedHandshake?.reason, "server_version_mismatch");
      const names = new Set(listed.tools.map((tool) => tool.name));
      for (const name of REQUIRED_INSPECTION_TOOLS) {
        assert.ok(names.has(name), `${mode} must expose required inspection tool ${name}`);
      }
      assert.ok(names.has("list_managed_worktrees"), `${mode} exposes managed worktree disposition listing`);
      assert.ok(names.has("retire_managed_worktree"), `${mode} exposes guarded managed worktree retirement`);
      for (const name of expectation.present) {
        assert.ok(names.has(name), `${mode} must expose mode-specific tool ${name}`);
      }
      for (const name of expectation.absent) {
        assert.equal(names.has(name), false, `${mode} must not expose ${name}`);
      }
      const opened = await client.callTool({
        name: "open_workspace",
        arguments: { path: workspaceRoot, mode: "checkout" },
      });
      const openedSurface = (opened.structuredContent as { toolSurface?: { version?: string; requiredInspectionTools?: string[] }; instruction?: string } | undefined);
      assert.deepEqual(openedSurface?.toolSurface?.requiredInspectionTools, [...REQUIRED_INSPECTION_TOOLS],
        `${mode} open_workspace must return the required inspection surface`);
      assert.equal(typeof openedSurface?.toolSurface?.version, "string",
        `${mode} open_workspace must return the MCP surface version`);
      assert.match(openedSurface?.instruction ?? "", /active Kontrol server exposes .* in tool surface/i,
        `${mode} open_workspace must identify the active server tool surface`);
      assert.match(openedSurface?.instruction ?? "", /client's catalog omits any of them, refresh or initialize a fresh MCP connection/i,
        `${mode} open_workspace must explain how to refresh a stale client catalog`);
      assert.match(openedSurface?.instruction ?? "", /meanwhile continue with available bounded structured tools such as read/i,
        `${mode} open_workspace must permit safe structured operations while reconnecting`);
      const managed = await client.callTool({ name: "list_managed_worktrees", arguments: {} });
      assert.notEqual(managed.isError, true, `${mode} managed worktree listing should be available`);
      assert.deepEqual((managed.structuredContent as { worktrees?: unknown[] } | undefined)?.worktrees, []);
    } finally {
      await client.close();
      await server.close();
      await checkpoints.drain();
    }
  }
} finally {
  rmSync(harnessRoot, { recursive: true, force: true });
}

console.log("mcp-tool-surface-contract.test.ts: all assertions passed");

function createServerWithHandshakeObserver(
  config: ReturnType<typeof loadConfig>,
  workspaces: WorkspaceRegistry,
  checkpoints: ReturnType<typeof createReviewCheckpointManager>,
  processSessions: ProcessSessionManager,
  connectionContext: { mcpSessionId: string },
  onHandshake: NonNullable<Parameters<typeof createMcpServer>[26]>,
) {
  return createMcpServer(
    config,              // 1
    workspaces,          // 2
    checkpoints,         // 3
    processSessions,     // 4
    undefined,           // 5 workSessions
    undefined,           // 6 agentRegistry
    undefined,           // 7 eventStore
    undefined,           // 8 continuationManager
    undefined,           // 9 dispatchOutbox
    undefined,           // 10 policyEngine
    undefined,           // 11 policyEnforcer
    undefined,           // 12 approvalRequests
    undefined,           // 13 missionLedger
    connectionContext,   // 14
    undefined,           // 15 reviewWorkflow
    undefined,           // 16 liveWaiters
    undefined,           // 17 agentMessages
    undefined,           // 18 supervisorRuns
    undefined,           // 19 onSupervisorResume
    undefined,           // 20 onScheduledJobCreated
    undefined,           // 21 db
    undefined,           // 22 mutationReceipts
    undefined,           // 23 onWorkspaceAppResource
    undefined,           // 24 onPhaseTiming
    undefined,           // 25 scheduledJobs
    undefined,           // 26 reviewRoutes
    onHandshake,         // 27 onToolCatalogHandshake
  );
}

// Mutation authority is independent of checkpoint widgets. A direct client
// cannot mutate a checkout while a delegated session holds its lease, while a
// worker must present the live fencing nonce bound to that exact session.
const leaseHarnessRoot = mkdtempSync(join(tmpdir(), "kontrol-lease-fence-"));
const leaseWorkspacePath = join(leaseHarnessRoot, "workspace");
const leaseOtherWorkspaceRoot = join(leaseHarnessRoot, "other-workspace");
const leaseStateDir = join(leaseHarnessRoot, "state");
mkdirSync(leaseWorkspacePath, { recursive: true });
mkdirSync(leaseOtherWorkspaceRoot, { recursive: true });
const leaseWorkspaceRoot = realpathSync(leaseWorkspacePath);
const canonicalOtherWorkspaceRoot = realpathSync(leaseOtherWorkspaceRoot);
mkdirSync(leaseStateDir, { recursive: true });
const leaseConfig = loadConfig({
  KONTROL_CONFIG_DIR: join(leaseHarnessRoot, "config"),
  KONTROL_ALLOWED_ROOTS: [leaseWorkspaceRoot, canonicalOtherWorkspaceRoot].join(","),
  KONTROL_STATE_DIR: leaseStateDir,
  KONTROL_WORKTREE_ROOT: join(leaseHarnessRoot, "worktrees"),
  KONTROL_AUTH_MODE: "tunnel",
  KONTROL_ACP_ENABLED: "false",
  KONTROL_POLICY_MODE: "allow",
  KONTROL_LOG_LEVEL: "error",
  KONTROL_WIDGETS: "off",
  KONTROL_TOOL_MODE: "full",
});
const leaseWorkspaces = new WorkspaceRegistry(leaseConfig);
const leaseCheckpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(leaseHarnessRoot, "snapshots") });
const leaseProcesses = new ProcessSessionManager({ childEnvironmentAllowlist: [] });
const leaseDb = openDatabase(leaseStateDir);
const leaseSessions = createWorkSessionManager(leaseDb);
const makeLeaseClient = async (context?: {
  authenticatedRole: "worker" | "reviewer" | "client";
  workSessionId?: string;
  workspaceSessionId?: string;
  workspaceLeaseNonce?: string;
  mcpSessionId?: string;
  agentPtyReviewBinding?: { bindingId: string; processSessionId: string; processGeneration: number };
  workerControlBinding?: { kind: "pty" | "acp"; bindingId: string; runId?: string; attemptNumber?: number; agentId?: string };
}, policy?: { engine?: any; enforcer?: any }) => {
  const server = createMcpServer(
    leaseConfig,
    leaseWorkspaces,
    leaseCheckpoints,
    leaseProcesses,
    leaseSessions,
    undefined, undefined, undefined, undefined,
    policy?.engine, policy?.enforcer,
    undefined, undefined,
    context,
  );
  if (context?.agentPtyReviewBinding || context?.workerControlBinding) {
    // The shared bridge is intentionally omitted from this isolated helper;
    // register stand-ins so this case exercises the production visibility and
    // invocation guards without constructing the full review workflow.
    server.registerTool("submit_for_review", { title: "Submit for review", inputSchema: {} }, async () => ({
      content: [{ type: "text" as const, text: "submitted" }],
    }));
    server.registerTool("await_review_feedback", { title: "Await review feedback", inputSchema: {} }, async () => ({
      content: [{ type: "text" as const, text: "awaited" }],
    }));
    server.registerTool("post_agent_message", { title: "Post agent message", inputSchema: {} }, async () => ({
      content: [{ type: "text" as const, text: "posted" }],
    }));
    server.registerTool("await_agent_reply", { title: "Await agent reply", inputSchema: {} }, async () => ({
      content: [{ type: "text" as const, text: "reply-awaited" }],
    }));
    server.registerTool("ack_agent_reply", { title: "Ack agent reply", inputSchema: {} }, async () => ({
      content: [{ type: "text" as const, text: "reply-acked" }],
    }));
    server.registerTool("provide_review_feedback", { title: "Provide review feedback", inputSchema: {} }, async () => ({
      content: [{ type: "text" as const, text: "must stay hidden over PTY" }],
    }));
  }
  const client = new Client({ name: "lease-fence-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
};
let leaseClients: Array<{ server: ReturnType<typeof createMcpServer>; client: Client }> = [];
try {
  const direct = await makeLeaseClient({ authenticatedRole: "client", mcpSessionId: "lease-direct" });
  leaseClients.push(direct);
  const opened = await direct.client.callTool({
    name: "open_workspace",
    arguments: { path: leaseWorkspaceRoot, mode: "checkout" },
  });
  const workspaceId = (opened.structuredContent as { workspaceId: string }).workspaceId;
  const canonicalLeaseWorkspaceRoot = leaseWorkspaces.getWorkspace(workspaceId).root;
  execFileSync("git", ["init", "-q", canonicalLeaseWorkspaceRoot]);
  const createdAt = new Date().toISOString();
  // The test registry owns a separate SQLite handle; mirror the workspace row
  // into the work-session fixture database, as the production composition
  // shares one DatabaseHandle between these stores.
  leaseDb.sqlite.prepare(
    "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) " +
      "values (?, ?, 'active', 'checkout', 'false', ?, ?)",
  ).run(workspaceId, canonicalLeaseWorkspaceRoot, createdAt, createdAt);
  const workSession = leaseSessions.create({ workspaceSessionId: workspaceId, submittedBy: "lease-fence-test" });
  const acquired = leaseSessions.acquireWorkspaceLease({
    canonicalRoot: canonicalLeaseWorkspaceRoot,
    workspaceSessionId: workspaceId,
    workSessionId: workSession.id,
    ttlMs: 60_000,
  });
  assert.ok(acquired.acquired, "test delegated session acquires its checkout lease");

  const directWrite = await direct.client.callTool({
    name: "write",
    arguments: { workspaceId, path: "direct.txt", content: "must remain blocked" },
  });
  assert.equal((directWrite.structuredContent as { status?: string }).status, "workspace_lease_conflict",
    "direct mutation is rejected while a delegated session owns the checkout");
  assert.equal(existsSync(join(canonicalLeaseWorkspaceRoot, "direct.txt")), false, "blocked direct mutation leaves the file unchanged");

  const worker = await makeLeaseClient({
    authenticatedRole: "worker",
    workSessionId: workSession.id,
    workspaceSessionId: workspaceId,
    workspaceLeaseNonce: acquired.lease.leaseNonce,
    mcpSessionId: "lease-worker-current",
  });
  leaseClients.push(worker);

  const ptyReview = await makeLeaseClient({
    authenticatedRole: "worker",
    workSessionId: workSession.id,
    workspaceSessionId: workspaceId,
    workspaceLeaseNonce: acquired.lease.leaseNonce,
    mcpSessionId: "pty-review-only",
    agentPtyReviewBinding: {
      bindingId: "pty_binding_fixture",
      processSessionId: "proc_pty_fixture",
      processGeneration: 1,
    },
  });
  leaseClients.push(ptyReview);
  const ptyTools = await ptyReview.client.listTools();
  assert.deepEqual(ptyTools.tools.map((tool) => tool.name).sort(),
    ["await_agent_reply", "await_review_feedback", "post_agent_message", "submit_for_review"],
    "PTY credentials expose the bounded worker relay set: review submission/feedback plus agent messaging");
  const ptyHiddenTool = await ptyReview.client.callTool({
    name: "open_workspace",
    arguments: { path: canonicalLeaseWorkspaceRoot, mode: "checkout" },
  });
  assert.equal(ptyHiddenTool.isError, true, "hidden tools remain unavailable even when invoked directly by name");
  const ptyReviewerOnlyTool = await ptyReview.client.callTool({
    name: "provide_review_feedback",
    arguments: {},
  });
  assert.equal(ptyReviewerOnlyTool.isError, true, "reviewer-only tools stay forbidden over a PTY worker credential");

  const workerControl = await makeLeaseClient({
    authenticatedRole: "worker",
    workSessionId: workSession.id,
    workspaceSessionId: workspaceId,
    workspaceLeaseNonce: acquired.lease.leaseNonce,
    mcpSessionId: "native-worker-control",
    workerControlBinding: {
      kind: "acp", bindingId: "acp_binding_fixture", runId: "run_fixture",
      attemptNumber: 2, agentId: "hermes-agent",
    },
  });
  leaseClients.push(workerControl);
  const questionTools = await workerControl.client.listTools();
  assert.deepEqual(questionTools.tools.map((tool) => tool.name).sort(),
    ["ack_agent_reply", "await_agent_reply", "post_agent_message"],
    "native worker-control credentials expose only the question channel");
  const workerControlReviewTool = await workerControl.client.callTool({
    name: "provide_review_feedback",
    arguments: {},
  });
  assert.equal(workerControlReviewTool.isError, true, "worker-control credentials cannot grant reviewer authority");

  const workerReopen = await worker.client.callTool({
    name: "open_workspace",
    arguments: { path: canonicalLeaseWorkspaceRoot, mode: "checkout" },
  });
  assert.equal((workerReopen.structuredContent as { workspaceId?: string }).workspaceId, workspaceId,
    "worker can reopen only the workspace identified by its signed session");
  const workerWorktreeOpen = await worker.client.callTool({
    name: "open_workspace",
    arguments: { path: canonicalLeaseWorkspaceRoot, mode: "worktree" },
  });
  assert.equal(workerWorktreeOpen.isError, true, "worker cannot create a managed worktree");
  const workerOtherOpen = await worker.client.callTool({
    name: "open_workspace",
    arguments: { path: canonicalOtherWorkspaceRoot, mode: "checkout" },
  });
  assert.equal(workerOtherOpen.isError, true, "worker cannot open an arbitrary second workspace");
  const otherOpened = await direct.client.callTool({
    name: "open_workspace",
    arguments: { path: canonicalOtherWorkspaceRoot, mode: "checkout" },
  });
  const otherWorkspaceId = (otherOpened.structuredContent as { workspaceId?: string } | undefined)?.workspaceId;
  assert.ok(otherWorkspaceId, JSON.stringify(otherOpened));
  for (const name of ["git_status", "git_log", "git_diff", "git_show"]) {
    const crossWorkspace = await worker.client.callTool({ name, arguments: { workspaceId: otherWorkspaceId } });
    assert.equal(crossWorkspace.isError, true, `${name} rejects a workspace outside the signed worker binding`);
  }
  const workerWrite = await worker.client.callTool({
    name: "write",
    arguments: { workspaceId, path: "worker.txt", content: "current owner" },
  });
  assert.notEqual(workerWrite.isError, true, "worker with the current session and nonce can mutate its checkout");
  assert.equal(existsSync(join(leaseWorkspaceRoot, "worker.txt")), true, "current lease owner mutation is applied");

  const staleWorker = await makeLeaseClient({
    authenticatedRole: "worker",
    workSessionId: workSession.id,
    workspaceSessionId: workspaceId,
    workspaceLeaseNonce: "stale-fencing-token",
    mcpSessionId: "lease-worker-stale",
  });
  leaseClients.push(staleWorker);
  const staleWrite = await staleWorker.client.callTool({
    name: "write",
    arguments: { workspaceId, path: "stale.txt", content: "must remain blocked" },
  });
  assert.equal((staleWrite.structuredContent as { status?: string }).status, "workspace_lease_lost",
    "a worker with a stale nonce is rejected even when its work-session binding is valid");
  assert.equal(existsSync(join(leaseWorkspaceRoot, "stale.txt")), false, "stale worker mutation leaves the file unchanged");

  // Terminalize the session and keep its lease as a cleanup fence. A worker with
  // the formerly valid nonce must not be able to mutate while cleanup is still
  // pending; the lease-kind check is load-bearing even when identity matches.
  leaseDb.sqlite.prepare("update work_sessions set status = 'approved', runtime_state = 'archived' where id = ?").run(workSession.id);
  leaseDb.sqlite.prepare("update workspace_leases set lease_kind = 'cleanup_pending' where work_session_id = ? and canonical_root = ?")
    .run(workSession.id, canonicalLeaseWorkspaceRoot);
  assert.equal(leaseSessions.getActiveWorkspaceLease(canonicalLeaseWorkspaceRoot)?.leaseKind, "cleanup_pending");
  const fencedWrite = await worker.client.callTool({
    name: "write",
    arguments: { workspaceId, path: "fenced.txt", content: "cleanup pending" },
  });
  assert.equal((fencedWrite.structuredContent as { status?: string }).status, "workspace_lease_lost",
    "a cleanup-pending lease is not worker mutation authority even with a matching nonce");
  assert.equal(existsSync(join(leaseWorkspaceRoot, "fenced.txt")), false, "fenced worker mutation leaves the file unchanged");
  leaseDb.sqlite.prepare("update work_sessions set status = 'in_progress', runtime_state = 'pending' where id = ?").run(workSession.id);
  leaseDb.sqlite.prepare("update workspace_leases set lease_kind = 'modify' where work_session_id = ? and canonical_root = ?").run(workSession.id, canonicalLeaseWorkspaceRoot);

  const nestedRoot = join(canonicalLeaseWorkspaceRoot, "nested");
  mkdirSync(nestedRoot, { recursive: true });
  writeFileSync(join(nestedRoot, "AGENTS.md"), "Nested access instruction marker.\n");
  const deniedInvocations: any[] = [];
  const denyPolicyClient = await makeLeaseClient(
    { authenticatedRole: "client", mcpSessionId: "git-policy-deny" },
    {
      engine: {},
      enforcer: { enforce: async (invocation: any) => {
        deniedInvocations.push(invocation);
        return { allowed: false, decision: { mode: "deny" } };
      } },
    },
  );
  leaseClients.push(denyPolicyClient);
  for (const name of ["git_status", "git_log", "git_diff", "git_show"]) {
    const denied = await denyPolicyClient.client.callTool({
      name,
      arguments: { workspaceId, ...(name === "git_status" ? { path: "nested" } : {}) },
    });
    assert.equal(denied.isError, true, `${name} obeys the canonical read policy`);
  }
  assert.deepEqual(deniedInvocations.map((entry) => entry.tool), ["read", "read", "read", "read"],
    "all Git inspection tools are evaluated as canonical read operations");
  assert.equal(deniedInvocations[0].path.absolutePath, nestedRoot,
    "path-scoped Git policy receives the safely resolved workspace path");

  const submission = leaseSessions.submitForReview({
    workSessionId: workSession.id,
    snapshotKind: "git",
    snapshotRef: "test-snapshot",
    snapshotCommit: "test-snapshot",
    diff: "",
  });
  leaseSessions.submitFeedback({
    workSessionId: workSession.id,
    submissionId: submission.id,
    verdict: "changes_requested",
    comments: "Read the nested instructions before continuing.",
    allowedNextActions: ["read_files"],
  });
  const allowedInvocations: any[] = [];
  const readAllowedWorker = await makeLeaseClient(
    {
      authenticatedRole: "worker",
      workSessionId: workSession.id,
      workspaceSessionId: workspaceId,
      workspaceLeaseNonce: acquired.lease.leaseNonce,
      mcpSessionId: "lease-worker-read-allowed",
    },
    {
      engine: {},
      enforcer: { enforce: async (invocation: any) => {
        allowedInvocations.push(invocation);
        return { allowed: true, decision: { mode: "allow" } };
      } },
    },
  );
  leaseClients.push(readAllowedWorker);
  const nestedGit = await readAllowedWorker.client.callTool({
    name: "git_status",
    arguments: { workspaceId, path: "nested" },
  });
  assert.notEqual(nestedGit.isError, true, "changes-requested read_files permission allows Git inspection");
  assert.match(JSON.stringify(nestedGit.content), /Nested access instruction marker/,
    "path-scoped Git inspection returns newly applicable nested instructions");
  assert.equal(allowedInvocations[0].tool, "read", "Git inspection remains in the shared read policy class");
} finally {
  await Promise.all(leaseClients.map(async ({ client, server }) => {
    await client.close();
    await server.close();
  }));
  await leaseCheckpoints.drain();
  leaseSessions.close();
  leaseDb.close();
  rmSync(leaseHarnessRoot, { recursive: true, force: true });
}

// Use a small isolated Git repository so git_diff exercises the tool's clean
// response contract without depending on the size or dirty state of this test
// runner's checkout.
const gitHarnessRoot = mkdtempSync(join(tmpdir(), "kontrol-git-tools-"));
const gitRoot = join(gitHarnessRoot, "repo");
mkdirSync(gitRoot, { recursive: true });
writeFileSync(join(gitRoot, "README.md"), "git inspection fixture\n");
writeFileSync(join(gitRoot, "stable.txt"), "unchanged tracked file contents\n");
writeFileSync(join(gitRoot, "empty.txt"), "");
// Single fixture-identity source (ambient with synthetic fallback): the same
// helper checkpoint-coverage, peer-jobs-enqueue, and workspaces use.
const gitFixtureIdentity = resolveTestGitIdentity();
execFileSync("git", ["init", "-q"], { cwd: gitRoot });
execFileSync("git", ["config", "user.name", gitFixtureIdentity.name], { cwd: gitRoot });
execFileSync("git", ["config", "user.email", gitFixtureIdentity.email], { cwd: gitRoot });
execFileSync("git", ["add", "README.md", "stable.txt", "empty.txt"], { cwd: gitRoot });
execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "init"], { cwd: gitRoot });
writeFileSync(join(gitRoot, "README.md"), "updated tracked file contents\n");
execFileSync("git", ["add", "README.md"], { cwd: gitRoot });
execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "update README"], { cwd: gitRoot });
{
  await createMcpServerForGitFixture();
}

async function createMcpServerForGitFixture(): Promise<void> {
  const config = loadConfig({
    KONTROL_CONFIG_DIR: join(gitRoot, ".kontrol-test-config-git-tools"),
    KONTROL_ALLOWED_ROOTS: gitRoot,
    KONTROL_STATE_DIR: join(gitRoot, ".kontrol-test-state-git-tools"),
    KONTROL_WORKTREE_ROOT: join(gitRoot, ".kontrol-test-worktrees-git-tools"),
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_TUNNEL_REVIEWER_SECRET: "fixture-reviewer-secret",
    KONTROL_ACP_ENABLED: "false",
    KONTROL_POLICY_MODE: "ask",
    KONTROL_LOG_LEVEL: "error",
    KONTROL_WIDGETS: "off",
    KONTROL_TOOL_MODE: "full",
  });
  const workspaces = new WorkspaceRegistry(config);
  const checkpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(gitRoot, ".kontrol-test-snapshots-git-tools") });
  const processes = new ProcessSessionManager({ childEnvironmentAllowlist: [] });
  const server = createMcpServer(config, workspaces, checkpoints, processes);
  const client = new Client({ name: "git-tools-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const opened = await client.callTool({ name: "open_workspace", arguments: { path: gitRoot, mode: "checkout" } });
    const workspaceId = (opened.structuredContent as { workspaceId: string }).workspaceId;
    for (const [name, args] of [
      ["git_status", {}], ["git_log", { limit: 5 }],
      ["git_diff", {}], ["git_show", { revision: "HEAD" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: { workspaceId, ...args } });
      assert.notEqual(result.isError, true, `${name} should not fail: ${JSON.stringify(result)}`);
      assert.notEqual((result.structuredContent as { status?: string }).status, "approval_required", `${name} must not prompt`);
    }

    // Reproduce the reported MCP failure at the public tool boundary. A large
    // untracked-file list used to overflow execFile's maxBuffer before Kontrol
    // could return a truncation marker.
    const longNamePrefix = "untracked-";
    for (let index = 0; index < 5_000; index++) {
      const suffix = index.toString().padStart(4, "0");
      writeFileSync(join(gitRoot, `${longNamePrefix}${"x".repeat(205)}-${suffix}.txt`), "x");
    }
    const oversizedStatus = await client.callTool({ name: "git_status", arguments: { workspaceId } });
    assert.notEqual(oversizedStatus.isError, true, `large git_status must return bounded output: ${JSON.stringify(oversizedStatus)}`);
    const oversizedStatusContent = oversizedStatus.structuredContent as { result?: string; truncated?: boolean; bytes?: number };
    assert.equal(oversizedStatusContent.truncated, true, "large git_status reports truncation instead of a child maxBuffer error");
    assert.ok((oversizedStatusContent.bytes ?? Infinity) <= 48_000, "large git_status remains inside the MCP inspection byte cap");
    assert.match(oversizedStatusContent.result ?? "", /Truncated: Git inspection output exceeded its bounded capture\./);

    const showCases = [
      { path: "stable.txt", revision: "HEAD", expected: "unchanged tracked file contents\n", label: "unchanged tracked file" },
      { path: "empty.txt", revision: "HEAD", expected: "", label: "empty tracked file" },
      { path: "README.md", revision: "HEAD", expected: "updated tracked file contents\n", label: "file changed in the selected revision" },
      { path: "README.md", revision: "HEAD~1", expected: "git inspection fixture\n", label: "historical file revision" },
    ];
    for (const testCase of showCases) {
      const result = await client.callTool({
        name: "git_show",
        arguments: { workspaceId, path: testCase.path, revision: testCase.revision },
      });
      assert.notEqual(result.isError, true, `git_show returns ${testCase.label}: ${JSON.stringify(result)}`);
      assert.equal(
        (result.structuredContent as { result?: string }).result,
        testCase.expected,
        `git_show returns blob contents for ${testCase.label}`,
      );
    }
  } finally {
    await client.close();
    await server.close();
    await checkpoints.drain();
    rmSync(gitHarnessRoot, { recursive: true, force: true });
  }
}

// Item #9: Real WebUI-automation profile contract (<=55 tools, narrow set only,
// hidden tools rejected even on direct stale-name invocation).
{
  const webuiRoot = mkdtempSync(join(tmpdir(), "kontrol-webui-surface-contract-"));
  const wsDir = join(webuiRoot, "workspace");
  mkdirSync(wsDir, { recursive: true });
  const webuiCfg = loadConfig({
    KONTROL_CONFIG_DIR: join(webuiRoot, "cfg"),
    KONTROL_ALLOWED_ROOTS: wsDir,
    KONTROL_STATE_DIR: join(webuiRoot, "state"),
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_TUNNEL_REVIEWER_SECRET: "r".repeat(40),
    KONTROL_WEBUI_REVIEWER_SECRET: "w".repeat(40),
    KONTROL_ACP_ENABLED: "true",
    KONTROL_WIDGETS: "full",
    KONTROL_GOALS: "1",
    KONTROL_LOG_LEVEL: "error",
  });
  const workspaces = new WorkspaceRegistry(webuiCfg);
  const checkpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(webuiRoot, "snaps") });
  const processSessions = new ProcessSessionManager({ childEnvironmentAllowlist: [] });
  const server = createMcpServer(
    webuiCfg, workspaces, checkpoints, processSessions,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    {
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "webui-reviewer",
      authSource: "webui_reviewer_token",
      webuiAutomation: true,
      mcpSessionId: "webui-contract-session",
    },
  );
  const client = new Client({ name: "webui-surface-contract", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name);
    assert.ok(names.length <= 55, `WebUI automation catalog (${names.length}) must be <= 55`);
    for (const required of ["read", "grep", "glob", "ls", "git_status", "git_log", "git_diff", "git_show"]) {
      assert.ok(names.includes(required), `WebUI automation catalog must include ${required}`);
    }
    for (const forbidden of ["open_workspace", "write", "edit", "bash", "exec_command"]) {
      assert.ok(!names.includes(forbidden), `WebUI automation catalog must omit ${forbidden}`);
      const res = await client.callTool({ name: forbidden, arguments: {} });
      assert.equal(res.isError, true, `stale direct call to hidden tool ${forbidden} must be rejected`);
    }
  } finally {
    await client.close();
    await server.close();
    await checkpoints.drain();
    rmSync(webuiRoot, { recursive: true, force: true });
  }
}
