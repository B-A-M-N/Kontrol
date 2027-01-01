/**
 * Enforced reviews and return to the submitting MCP agent — Qualification Gates 1–8.
 *
 * Exercises the real `createMcpServer()` MCP surface, independent authenticated
 * clients, disposable SQLite databases, isolated Git and non-Git workspaces,
 * empty ACP registry for external MCP submitters, transaction-boundary races
 * (100 deterministic repetitions per race), and schema-164 -> v165 upgrade.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { databasePath, openDatabase } from "./db/client.js";
import { inspectDatabaseSchemaContract, LATEST_SCHEMA_VERSION, migrateDatabase, migrationChain } from "./db/migrations.js";
import { loadConfig } from "./config.js";
import { WorkspaceRegistry } from "./workspaces.js";
import { createWorkspaceStore } from "./workspace-store.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { createAgentRegistryManager } from "./acp-registry.js";
import { createEventStore } from "./event-log.js";
import { createContinuationManager } from "./continuation.js";
import { createDispatchOutbox } from "./dispatch-outbox.js";
import { createReviewWorkflowService } from "./review-workflow.js";
import { createReviewRouteStore } from "./review-handoff/route-store.js";
import { createReviewThreadStore } from "./review-thread/thread-store.js";
import { createMutationReceiptStore } from "./mutation-receipts.js";
import { createMcpServer } from "./mcp/workspace-server.js";
import type { ConnectionContext } from "./mcp/connection-context.js";
import type { LiveWaiterRegistry } from "./bridge/shared.js";
import { runContinuationTick } from "./bridge/dispatcher.js";
import { createMcpOriginStore } from "./mcp-origin/origin-store.js";
import { createOriginReturnInboxStore } from "./mcp-origin/return-inbox-store.js";
import { createHostWakeListener } from "./mcp-origin/host-wake-listener.js";
import { isMigrationConflictBlocked } from "./mcp-origin/migration-conflicts.js";
import {
  compensateAdmissionReservation,
  createAdmissionReservationStore,
  normalizePlannedAdmissionRouteContract,
  parseAndValidatePlannedRoute,
  recoverAbandonedAdmissionReservations,
  validateLiveRouteAgainstPlannedContract,
} from "./mcp-origin/admission-reservations.js";
import { resolveAppliedSchemaState, shouldTolerateMissingTable } from "./db/schema-state.js";
import { closeReviewAuthorityForTerminalSession } from "./review-routing/terminal-cleanup.js";
import { listMigrationConflictGroups, reconcileMigrationConflictGroup } from "./mcp-origin/migration-conflicts.js";
import { qualifyCatalogWorkflowProfiles } from "./mcp/tool-catalog-handshake.js";
import { resolveTestGitIdentity } from "./test-git-identity.js";

type ToolResult = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
};

function validImplementationReport(summary: string, filePath: string, verificationCommand = "git status") {
  return {
    conclusion: summary,
    scope: [filePath],
    changes: [{
      file: filePath,
      description: `Updated ${filePath} for enforced review round.`,
      rationale: `Satisfies the task contract and reviewer feedback for ${filePath}.`,
    }],
    verification: [{
      check: verificationCommand,
      outcome: "not_run" as const,
      evidenceReferences: [filePath],
    }],
    remainingIssues: [],
    limitations: ["Isolated test fixture."],
    recommendedNextSteps: ["Review diff and approve if acceptable."],
  };
}

function mkCanonicalTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return typeof realpathSync.native === "function" ? realpathSync.native(dir) : realpathSync(dir);
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  const id = resolveTestGitIdentity();
  execFileSync("git", ["config", "user.name", id.name], { cwd: dir });
  execFileSync("git", ["config", "user.email", id.email], { cwd: dir });
  writeFileSync(join(dir, "app.ts"), "export const version = 0;\n", "utf8");
  execFileSync("git", ["add", "app.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

interface HarnessOptions {
  nonGit?: boolean;
  existingRoot?: string;
  existingStateDir?: string;
  existingWsDir?: string;
}

function makeLiveWaiters(): LiveWaiterRegistry {
  const bySession = new Map<string, Set<string>>();
  let seq = 0;
  return {
    has: (sid) => (bySession.get(sid)?.size ?? 0) > 0,
    add: (sid) => {
      const id = `w_${++seq}`;
      const set = bySession.get(sid) ?? new Set<string>();
      set.add(id);
      bySession.set(sid, set);
      return id;
    },
    remove: (sid, id) => {
      const set = bySession.get(sid);
      if (!set) return false;
      if (id) set.delete(id);
      else set.clear();
      if (set.size === 0) {
        bySession.delete(sid);
        return true;
      }
      return false;
    },
  };
}

function createHarness(opts: HarnessOptions = {}) {
  const root = opts.existingRoot ?? mkCanonicalTemp("kontrol-mcp-return-");
  const wsDir = opts.existingWsDir ?? join(root, "workspace");
  const stateDir = opts.existingStateDir ?? join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  if (!existsSync(wsDir)) {
    if (opts.nonGit) {
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(join(wsDir, "notes.txt"), "v0\n", "utf8");
    } else {
      initGitRepo(wsDir);
    }
  }
  const cfg = loadConfig({
    KONTROL_CONFIG_DIR: join(root, "cfg"),
    KONTROL_ALLOWED_ROOTS: wsDir,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_WORKTREE_ROOT: join(root, "worktrees"),
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_TUNNEL_REVIEWER_SECRET: "r".repeat(40),
    KONTROL_ACP_ENABLED: "true",
    KONTROL_POLICY_MODE: "allow",
    KONTROL_TOOL_MODE: "full",
    KONTROL_LOG_LEVEL: "error",
  });
  const db = openDatabase(stateDir);
  const workspaceStore = createWorkspaceStore(db);
  const workspaces = new WorkspaceRegistry(cfg, workspaceStore);
  const checkpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(root, "snaps") });
  const processes = new ProcessSessionManager({ childEnvironmentAllowlist: [] });
  const workSessions = createWorkSessionManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const eventStore = createEventStore(db);
  const continuationManager = createContinuationManager(db);
  const dispatchOutbox = createDispatchOutbox(db);
  const reviewRoutes = createReviewRouteStore(db);
  const reviewThreads = createReviewThreadStore(db);
  const mutationReceipts = createMutationReceiptStore(db);
  const liveWaiters = makeLiveWaiters();
  const reviewWorkflow = createReviewWorkflowService({
    workSessions,
    agentRegistry,
    continuationManager,
    eventStore,
    db,
    workspaces,
    reviewCheckpoints: checkpoints,
    dispatchOutbox,
    reviewRoutes,
  });

  const openClients: Array<{ client: Client; server: ReturnType<typeof createMcpServer> }> = [];
  async function connectMcp(ctx: ConnectionContext) {
    const server = createMcpServer(
      cfg,                   // 1
      workspaces,            // 2
      checkpoints,           // 3
      processes,             // 4
      workSessions,          // 5
      agentRegistry,         // 6
      eventStore,            // 7
      continuationManager,   // 8
      dispatchOutbox,        // 9
      {} as never,           // 10 policyEngine
      undefined,             // 11 policyEnforcer
      undefined,             // 12 approvalRequests
      undefined,             // 13 missionLedger
      ctx,                   // 14 connectionContext
      reviewWorkflow,        // 15 reviewWorkflow
      liveWaiters,           // 16 liveWaiters
      undefined,             // 17 agentMessages
      undefined,             // 18 supervisorRuns
      undefined,             // 19 onSupervisorResume
      undefined,             // 20 onScheduledJobCreated
      db,                    // 21 db
      mutationReceipts,      // 22 mutationReceipts
      undefined,             // 23 onWorkspaceAppResource
      undefined,             // 24 onPhaseTiming
      undefined,             // 25 scheduledJobs
      reviewRoutes,          // 26 reviewRoutes
      undefined,             // 27 onToolCatalogHandshake
      undefined,             // 28 reconcileScheduledJob
      undefined,             // 29 qualificationEvidence
      undefined,             // 30 reviewBrowserController
      reviewThreads,         // 31 reviewThreads
    );
    const client = new Client({ name: ctx.mcpSessionId ?? "test-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    openClients.push({ client, server });
    return {
      client,
      server,
      call: async (name: string, args: Record<string, unknown>) =>
        (await client.callTool({ name, arguments: args })) as unknown as ToolResult,
      close: async () => {
        await Promise.allSettled([client.close(), server.close()]);
      },
    };
  }

  async function close(removeFiles = true) {
    await Promise.allSettled(openClients.flatMap(({ client, server }) => [client.close(), server.close()]));
    await checkpoints.drain();
    workSessions.close();
    db.close();
    if (removeFiles) rmSync(root, { recursive: true, force: true });
  }

  return {
    root,
    wsDir,
    stateDir,
    cfg,
    db,
    workspaces,
    checkpoints,
    workSessions,
    agentRegistry,
    eventStore,
    continuationManager,
    dispatchOutbox,
    reviewRoutes,
    reviewThreads,
    mutationReceipts,
    liveWaiters,
    reviewWorkflow,
    connectMcp,
    close,
  };
}

// ============================================================================
// 0. Converted isolated reproduction probe (shared DB fixture)
// ============================================================================
async function testConvertedReproductionProbe(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "kontrol-probe-regression-"));
  try {
    const db = openDatabase(join(root, "db"));
    const workSessions = createWorkSessionManager(db);
    const continuationManager = createContinuationManager(db);
    const dispatchOutbox = createDispatchOutbox(db);
    const eventStore = createEventStore(db);
    const originStore = createMcpOriginStore(db);
    const originInbox = createOriginReturnInboxStore(db);

    db.sqlite.prepare(
      "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'checkout', 'false', ?, ?)",
    ).run("ws_probe", root, new Date().toISOString(), new Date().toISOString());

    // 1. Live waiter for ACP session: tick 1 defers outbox (NOT completed), tick 2 sees no waiter.
    const sWaiter = workSessions.create({
      workspaceSessionId: "ws_probe",
      submittedBy: "probe",
      completionPolicy: "reviewer_approval_required",
      workflowMode: "kontrol_enforced",
    });
    workSessions.updateStatus(sWaiter.id, "changes_requested");
    const cWaiter = continuationManager.create({
      sessionId: sWaiter.id,
      reviewId: "fb_probe_waiter",
      feedbackEventId: "ev_probe_waiter",
      verdict: "changes_requested",
      feedbackSummary: "revise",
      targetKind: "acp_attempt",
    });
    const dispatchFailedEvents: Array<{ sessionId: string; reason: unknown }> = [];
    const probeCfg = {
      db,
      continuationManager,
      dispatchOutbox,
      eventStore: {
        ...eventStore,
        appendEvent: (e: Parameters<typeof eventStore.appendEvent>[0]) => {
          if (e.type === "continuation.dispatch_failed") {
            dispatchFailedEvents.push({ sessionId: e.sessionId, reason: (e.payload as { reason?: unknown }).reason });
          }
          return eventStore.appendEvent(e);
        },
      },
      workSessions,
      agentRegistry: { getRunByWorkSessionId: () => undefined } as never,
    } as never;

    await runContinuationTick(probeCfg, new Set([sWaiter.id]) as never);
    const waiterOutboxTick1 = db.sqlite
      .prepare("select status from dispatch_outbox where aggregate_id = ?")
      .get(cWaiter.id) as { status: string } | undefined;
    assert.notEqual(
      waiterOutboxTick1?.status,
      "completed",
      "Probe: live waiter without durable inbox must NOT mark outbox completed while continuation stays pending",
    );

    // 2. Offline MCP-origin continuation: materializes durable inbox and NEVER calls ACP!
    const sOffline = workSessions.create({
      workspaceSessionId: "ws_probe",
      submittedBy: "probe-client",
      completionPolicy: "reviewer_approval_required",
      workflowMode: "kontrol_enforced",
    });
    const createdOrigin = originStore.createOrigin({
      workspaceSessionId: "ws_probe",
      workSessionId: sOffline.id,
      authenticatedPrincipalId: "principal-a",
    });
    workSessions.updateOriginBinding?.(sOffline.id, {
      authorOriginId: createdOrigin.origin.id,
      activeOriginId: createdOrigin.origin.id,
      activeOriginGeneration: createdOrigin.origin.bindingGeneration,
    });
    workSessions.updateStatus(sOffline.id, "changes_requested");
    const cOffline = continuationManager.create({
      sessionId: sOffline.id,
      reviewId: "fb_probe_offline",
      feedbackEventId: "ev_probe_offline",
      verdict: "changes_requested",
      feedbackSummary: "revise offline",
      targetKind: "mcp_origin",
      targetOriginId: createdOrigin.origin.id,
      targetOriginGeneration: createdOrigin.origin.bindingGeneration,
    });
    await runContinuationTick(probeCfg, new Set() as never);
    assert.equal(
      dispatchFailedEvents.filter((e) => e.sessionId === sOffline.id).length,
      0,
      "Probe: offline mcp_origin continuation must NEVER fail with 'Original ACP run not found'",
    );
    const offlineDelivery = originInbox.getByContinuationAndDestination(
      cOffline.id,
      createdOrigin.origin.id,
      createdOrigin.origin.bindingGeneration,
    );
    assert.equal(offlineDelivery?.status, "available", "Probe: offline mcp_origin continuation materialized in durable inbox");

    // 3. Manager boundary rejects completeByTool & markCompleted on actionable changes_requested!
    const sManual = workSessions.create({
      workspaceSessionId: "ws_probe",
      submittedBy: "probe-manual",
      completionPolicy: "reviewer_approval_required",
      workflowMode: "kontrol_enforced",
    });
    const cManual = continuationManager.create({
      sessionId: sManual.id,
      reviewId: "fb_probe_manual",
      feedbackEventId: "ev_probe_manual",
      verdict: "changes_requested",
      feedbackSummary: "must resubmit",
    });
    assert.ok(continuationManager.claim("original", { id: cManual.id }));
    const toolRes = continuationManager.completeByTool({ id: cManual.id, expectedSessionId: sManual.id });
    assert.equal(toolRes.ok, false, "Probe: completeByTool must reject actionable changes_requested");
    assert.equal(toolRes.ok ? "" : toolRes.code, "actionable_requires_resubmission");
    assert.throws(() => continuationManager.markCompleted(cManual.id), /actionable changes_requested/);
    assert.equal(continuationManager.get(cManual.id)?.status, "claimed");

    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ============================================================================
// Gate 1: Historical parity & explicit admission policy matrix
// ============================================================================
async function testGate1AdmissionPolicyMatrix(): Promise<void> {
  const h = createHarness();
  try {
    const client = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "user-gate1",
      authSource: "oauth",
      mcpSessionId: "gate1-client-1",
    });
    const reviewer = await h.connectMcp({
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "owner-gate1",
      authSource: "tunnel_reviewer",
      trustedOwnerContextId: "owner-ctx-gate1",
      reviewerContextId: "rev-ctx-gate1",
      reviewerContextScope: "scoped",
      globalRecoveryCapability: true,
      mcpSessionId: "gate1-reviewer-1",
    });
    const wsOpen = await client.call("open_workspace", { path: h.wsDir });
    const workspaceId = String(wsOpen.structuredContent?.workspaceId);
    assert.ok(workspaceId);

    // 1a. Ordinary direct tracking remains available.
    const direct = await client.call("start_work_session", { workspaceId, title: "direct scratch" });
    assert.equal(direct.isError, undefined, `direct failed: ${JSON.stringify(direct)}`);
    assert.equal(direct.structuredContent?.completionPolicy, "agent_completion");
    assert.equal(direct.structuredContent?.workflowMode, "direct");
    assert.equal(direct.structuredContent?.deliveryRequirement, "none");

    // 1b. Legacy `webui_approval_required` alias expresses reviewer approval ONLY (no silent browser selection).
    const legacyAlias = await client.call("start_work_session", {
      workspaceId,
      title: "legacy alias",
      completionPolicy: "webui_approval_required",
    });
    assert.equal(legacyAlias.isError, undefined);
    assert.equal(legacyAlias.structuredContent?.completionPolicy, "webui_approval_required");
    assert.equal(legacyAlias.structuredContent?.workflowMode, "direct");
    assert.equal(legacyAlias.structuredContent?.routeId, undefined, "legacy alias must not silently provision a browser route");

    // 1c. Explicit reviewTarget='webui' without binding/preset fails closed with ownerAction (NO silent inline fallback).
    const blockedWebUi = await client.call("start_work_session", {
      workspaceId,
      title: "required webui",
      task: "Implement feature with WebUI review",
      reviewTarget: "webui",
    });
    assert.equal(blockedWebUi.isError, true, "required WebUI without verified binding must fail closed");
    assert.equal(blockedWebUi.structuredContent?.code, "webui_review_route_unconfigured");
    assert.ok(String(blockedWebUi.structuredContent?.ownerAction ?? "").includes("configure_workspace_review_preset"));

    // 1d. Contradictory inputs rejected before session creation.
    const badPolicy = await client.call("start_work_session", {
      workspaceId,
      task: "Contradictory",
      reviewTarget: "native_reviewer",
      completionPolicy: "agent_completion",
    });
    assert.equal(badPolicy.isError, true);
    assert.equal(badPolicy.structuredContent?.code, "contradictory_admission_policy");

    const badDepth = await client.call("start_work_session", {
      workspaceId,
      task: "Contradictory depth",
      reviewTarget: "native_reviewer",
      reportDepth: "brief",
    });
    assert.equal(badDepth.isError, true);
    assert.equal(badDepth.structuredContent?.code, "contradictory_report_depth");

    const missingTask = await client.call("start_work_session", {
      workspaceId,
      reviewTarget: "native_reviewer",
    });
    assert.equal(missingTask.isError, true);
    assert.equal(missingTask.structuredContent?.code, "task_contract_required");

    // 1e. Client cannot configure workspace review preset (owner/reviewer only).
    const clientPresetAttempt = await client.call("configure_workspace_review_preset", {
      workspaceId,
      reviewTarget: "native_reviewer",
    });
    assert.equal(clientPresetAttempt.isError, true, "client cannot self-authorize workspace review preset");

    // 1f. Owner configures workspace preset -> client starts enforced session referencing preset + idempotency.
    const ownerPreset = await reviewer.call("configure_workspace_review_preset", {
      workspaceId,
      presetName: "team-default",
      reviewTarget: "native_reviewer",
      deliveryTransport: "mcp_app",
      maxReviewRounds: 4,
    });
    assert.equal(ownerPreset.isError, undefined);
    assert.equal(ownerPreset.structuredContent?.revision, 1);

    const mutKey = "mut-gate1-admit-1";
    const enforced = await client.call("start_work_session", {
      workspaceId,
      task: "Deliver verified patch",
      reviewTarget: "native_reviewer",
      routePreset: "team-default",
      clientMutationId: mutKey,
    });
    assert.equal(enforced.isError, undefined);
    assert.equal(enforced.structuredContent?.completionPolicy, "reviewer_approval_required");
    assert.equal(enforced.structuredContent?.workflowMode, "kontrol_enforced");
    assert.equal(enforced.structuredContent?.deliveryRequirement, "reviewer_route_required");
    assert.ok(enforced.structuredContent?.originId);
    assert.equal(enforced.structuredContent?.originGeneration, 1);
    const cred = (enforced._meta as { hostOriginCredential?: { resumeToken?: string } } | undefined)?.hostOriginCredential;
    assert.ok(cred?.resumeToken?.startsWith("korig_"), "one-time resumeToken returned on host channel");

    // Verify resumeToken is NEVER stored in client_mutation_receipts!
    const receiptRow = h.db.sqlite
      .prepare("select result_json from client_mutation_receipts where client_mutation_id = ?")
      .get(mutKey) as { result_json: string } | undefined;
    assert.ok(receiptRow?.result_json);
    assert.equal(receiptRow!.result_json.includes(cred!.resumeToken!), false, "resume secret must NEVER be stored in mutation receipts");

    // Retry with same clientMutationId restores the same sessionId without creating a duplicate.
    const replayed = await client.call("start_work_session", {
      workspaceId,
      task: "Deliver verified patch",
      reviewTarget: "native_reviewer",
      routePreset: "team-default",
      clientMutationId: mutKey,
    });
    assert.equal(replayed.structuredContent?.sessionId, enforced.structuredContent?.sessionId);

    // 1g. Explicit owner adoption of an older direct session captures fresh baseline.
    const adopted = await reviewer.call("adopt_work_session_review_contract", {
      workSessionId: String(direct.structuredContent?.sessionId),
      task: "Adopt legacy scratch into enforced review",
      reviewTarget: "native_reviewer",
    });
    assert.equal(adopted.isError, undefined);
    assert.equal(adopted.structuredContent?.workflowMode, "kontrol_enforced");
    assert.equal(adopted.structuredContent?.completionPolicy, "reviewer_approval_required");
    assert.equal(adopted.structuredContent?.freshBaselineCaptured, true);
  } finally {
    await h.close();
  }
}

// ============================================================================
// Gate 2: Two full revision rounds (approval + rejection) with ZERO ACP runs
// ============================================================================
async function testGate2TwoRevisionRounds(): Promise<void> {
  const h = createHarness();
  try {
    const clientA = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "agent-alpha",
      authSource: "oauth",
      mcpSessionId: "gate2-client-a",
    });
    const reviewer = await h.connectMcp({
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "human-reviewer",
      authSource: "tunnel_reviewer",
      trustedOwnerContextId: "owner-ctx-gate2",
      reviewerContextId: "rev-ctx-gate2",
      reviewerContextScope: "scoped",
      globalRecoveryCapability: true,
      mcpSessionId: "gate2-reviewer",
    });
    const wsOpen = await clientA.call("open_workspace", { path: h.wsDir });
    const workspaceId = String(wsOpen.structuredContent?.workspaceId);

    const started = await clientA.call("start_work_session", {
      workspaceId,
      task: "Implement feature X through two review rounds",
      reviewTarget: "native_reviewer",
      workerIdentity: { harness: "external-mcp", provider: "custom", model: "model-a" },
    });
    assert.equal(started.isError, undefined);
    const sessionId = String(started.structuredContent?.sessionId);
    const originId = String(started.structuredContent?.originId);
    const resumeToken = String((started._meta as { hostOriginCredential?: { resumeToken?: string } })?.hostOriginCredential?.resumeToken);

    // Round 1 submit
    writeFileSync(join(h.wsDir, "app.ts"), "export const version = 1;\n", "utf8");
    const sub1 = await clientA.call("submit_for_review", {
      sessionId,
      originId,
      message: "Round 1 implementation",
      implementationReport: validImplementationReport("Implemented version 1 of app.ts for initial review.", "app.ts"),
    });
    assert.equal(sub1.isError, undefined, `sub1 failed: ${JSON.stringify(sub1)}`);
    assert.equal(sub1.structuredContent?.reviewEpoch, 1);
    assert.equal(sub1.structuredContent?.authorOriginId, originId);

    // Reviewer requests changes #1
    const fb1 = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(sub1.structuredContent?.submissionId),
      diffSha256: String(sub1.structuredContent?.diffSha256),
      reviewEpoch: 1,
      verdict: "changes_requested",
      comments: "Bump version to 2",
      requiredActions: ["Set version = 2 in app.ts"],
    });
    assert.equal(fb1.isError, undefined);
    const delivery1Id = String(fb1.structuredContent?.originDeliveryId);
    assert.ok(delivery1Id, "durable origin delivery materialized in feedback tx");
    assert.equal(fb1.structuredContent?.destinationOriginId, originId);

    // Dispatcher tick with empty ACP registry must NOT fail or spawn ACP!
    await runContinuationTick({
      db: h.db,
      workspaces: h.workspaces,
      workSessions: h.workSessions,
      reviewCheckpoints: h.checkpoints,
      agentRegistry: h.agentRegistry,
      eventStore: h.eventStore,
      continuationManager: h.continuationManager,
      reviewWorkflow: h.reviewWorkflow,
      dispatchOutbox: h.dispatchOutbox,
      liveWaiters: h.liveWaiters,
      knownAgents: [],
    });

    // Read-only await_review_feedback returns feedback_ready + deliveryId WITHOUT mutating continuation!
    const wait1 = await clientA.call("await_review_feedback", { sessionId, originId, timeoutMs: 2000 });
    assert.equal(wait1.structuredContent?.status, "feedback_ready");
    const fb1Data = wait1.structuredContent?.feedback as Record<string, unknown>;
    assert.equal(fb1Data.deliveryId, delivery1Id);
    const cont1Id = String(fb1Data.continuationId);
    assert.equal(h.continuationManager.get(cont1Id)?.status, "pending", "read-only await_review_feedback must NOT mutate continuation");

    // Claim -> Acknowledge -> Revise -> Submit Round 2
    const claim1 = await clientA.call("claim_review_work", { deliveryId: delivery1Id, originId, originResumeToken: resumeToken });
    assert.equal(claim1.isError, undefined);
    assert.equal(claim1.structuredContent?.claimGeneration, 1);

    const ack1 = await clientA.call("acknowledge_review_work", {
      deliveryId: delivery1Id,
      originId,
      originResumeToken: resumeToken,
      claimGeneration: 1,
    });
    assert.equal(ack1.isError, undefined);
    assert.equal(ack1.structuredContent?.status, "acknowledged");
    assert.notEqual(h.continuationManager.get(cont1Id)?.status, "completed", "acknowledgement proves receipt, not resolution");

    writeFileSync(join(h.wsDir, "app.ts"), "export const version = 2;\n", "utf8");
    const sub2 = await clientA.call("submit_for_review", {
      sessionId,
      originId,
      continuationId: cont1Id,
      claimGeneration: 1,
      message: "Round 2 implementation",
      implementationReport: validImplementationReport("Updated version to 2 in app.ts addressing round 1 feedback.", "app.ts"),
    });
    assert.equal(sub2.isError, undefined);
    assert.equal(sub2.structuredContent?.reviewEpoch, 2);
    assert.equal(h.continuationManager.get(cont1Id)?.status, "completed");
    assert.equal(h.continuationManager.get(cont1Id)?.resultingSubmissionId, sub2.structuredContent?.submissionId);

    // Reviewer requests changes #2
    const fb2 = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(sub2.structuredContent?.submissionId),
      diffSha256: String(sub2.structuredContent?.diffSha256),
      reviewEpoch: 2,
      verdict: "changes_requested",
      comments: "Bump version to 3",
      requiredActions: ["Set version = 3 in app.ts"],
    });
    assert.equal(fb2.isError, undefined);
    const delivery2Id = String(fb2.structuredContent?.originDeliveryId);
    const wait2 = await clientA.call("await_review_feedback", {
      sessionId,
      originId,
      afterSeq: Number(wait1.structuredContent?.nextSeq),
      timeoutMs: 2000,
    });
    assert.equal(wait2.structuredContent?.status, "feedback_ready");
    const cont2Id = String((wait2.structuredContent?.feedback as Record<string, unknown>).continuationId);

    const claim2 = await clientA.call("claim_review_work", { deliveryId: delivery2Id, originId, originResumeToken: resumeToken });
    assert.equal(claim2.isError, undefined);
    const ack2 = await clientA.call("acknowledge_review_work", {
      deliveryId: delivery2Id,
      originId,
      originResumeToken: resumeToken,
      claimGeneration: 1,
    });
    assert.equal(ack2.isError, undefined);

    writeFileSync(join(h.wsDir, "app.ts"), "export const version = 3;\n", "utf8");
    const sub3 = await clientA.call("submit_for_review", {
      sessionId,
      originId,
      continuationId: cont2Id,
      claimGeneration: 1,
      message: "Round 3 final implementation",
      implementationReport: validImplementationReport("Updated version to 3 in app.ts addressing round 2 feedback.", "app.ts"),
    });
    assert.equal(sub3.isError, undefined);
    assert.equal(sub3.structuredContent?.reviewEpoch, 3);

    // Reviewer approves exact 3rd snapshot
    const fb3 = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(sub3.structuredContent?.submissionId),
      diffSha256: String(sub3.structuredContent?.diffSha256),
      reviewEpoch: 3,
      verdict: "approve",
      comments: "Looks good!",
    });
    assert.equal(fb3.isError, undefined);
    assert.equal(fb3.structuredContent?.status, "approved");

    // Verify Gate 2 invariants: 3 submissions, 2 resolved continuations, 1 terminal notice, same author, 0 ACP runs.
    const subs = h.workSessions.getSubmissions(sessionId);
    assert.equal(subs.length, 3);
    const conts = h.continuationManager.listForSession(sessionId);
    assert.equal(conts.length, 2);
    assert.equal(conts[0]!.resultingSubmissionId, subs[1]!.id);
    assert.equal(conts[1]!.resultingSubmissionId, subs[2]!.id);
    assert.equal(h.agentRegistry.getRunByWorkSessionId(sessionId), undefined, "zero ACP runs created");
    const links = createMcpOriginStore(h.db).listSubmissionOriginLinks(sessionId);
    assert.equal(links.length, 3);
    assert.ok(links.every((l) => l.originId === originId), "all 3 submissions bound to same immutable author origin");

    // Terminal notice is replayable via resume_review_work and ackable!
    const resumedFinal = await clientA.call("resume_review_work", { originId, originResumeToken: resumeToken });
    const finalDeliveries = resumedFinal.structuredContent?.deliveries as Array<Record<string, unknown>>;
    assert.equal(finalDeliveries.length, 1);
    assert.equal(finalDeliveries[0]!.kind, "terminal_notice");
    assert.equal(finalDeliveries[0]!.verdict, "approve");
    const ackNotice = await clientA.call("acknowledge_review_work", {
      deliveryId: String(finalDeliveries[0]!.deliveryId),
      originId,
      originResumeToken: resumeToken,
    });
    assert.equal(ackNotice.structuredContent?.status, "resolved");

    // Repeat with rejected final result
    const startedRej = await clientA.call("start_work_session", {
      workspaceId,
      task: "Rejected session check",
      reviewTarget: "native_reviewer",
    });
    const rejSessionId = String(startedRej.structuredContent?.sessionId);
    const rejOriginId = String(startedRej.structuredContent?.originId);
    const rejToken = String((startedRej._meta as { hostOriginCredential?: { resumeToken?: string } })?.hostOriginCredential?.resumeToken);
    writeFileSync(join(h.wsDir, "app.ts"), "export const version = 4;\n", "utf8");
    const rejSub = await clientA.call("submit_for_review", {
      sessionId: rejSessionId,
      originId: rejOriginId,
      implementationReport: validImplementationReport("Submitted version 4 for rejection verification.", "app.ts"),
    });
    const rejFb = await reviewer.call("provide_review_feedback", {
      sessionId: rejSessionId,
      submissionId: String(rejSub.structuredContent?.submissionId),
      diffSha256: String(rejSub.structuredContent?.diffSha256),
      reviewEpoch: 1,
      verdict: "reject",
      comments: "Approach rejected",
    });
    assert.equal(rejFb.structuredContent?.status, "rejected");
    assert.equal(h.continuationManager.listForSession(rejSessionId).length, 0, "reject creates no corrective continuation");
    const rejResume = await clientA.call("resume_review_work", { originId: rejOriginId, originResumeToken: rejToken });
    const rejDeliveries = rejResume.structuredContent?.deliveries as Array<Record<string, unknown>>;
    assert.equal(rejDeliveries[0]?.kind, "terminal_notice");
    assert.equal(rejDeliveries[0]?.verdict, "reject");
    const lateSubmit = await clientA.call("submit_for_review", { sessionId: rejSessionId, originId: rejOriginId });
    assert.equal(lateSubmit.isError, true, "rejected session refuses late submissions");
  } finally {
    await h.close();
  }
}

// ============================================================================
// Gate 3: Identity isolation (A & B share principal, workspace, harness, model)
// ============================================================================
async function testGate3IdentityIsolation(): Promise<void> {
  const h = createHarness();
  try {
    const sharedPrincipal = "shared-user-1";
    const clientA = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: sharedPrincipal,
      authSource: "oauth",
      mcpSessionId: "gate3-transport-A",
    });
    const clientB = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: sharedPrincipal,
      authSource: "oauth",
      mcpSessionId: "gate3-transport-B",
    });
    const clientC = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "unrelated-user-C",
      authSource: "oauth",
      mcpSessionId: "gate3-transport-C",
    });
    const reviewer = await h.connectMcp({
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "human-reviewer",
      authSource: "tunnel_reviewer",
      trustedOwnerContextId: "owner-ctx-gate3",
      reviewerContextId: "rev-ctx-gate3",
      reviewerContextScope: "scoped",
      globalRecoveryCapability: true,
      mcpSessionId: "gate3-reviewer",
    });

    const wsOpen = await clientA.call("open_workspace", { path: h.wsDir });
    const workspaceId = String(wsOpen.structuredContent?.workspaceId);

    const started = await clientA.call("start_work_session", {
      workspaceId,
      task: "Isolated work owned by A",
      reviewTarget: "native_reviewer",
      workerIdentity: { harness: "same-harness", provider: "same-provider", model: "same-model" },
    });
    const sessionId = String(started.structuredContent?.sessionId);
    const originIdA = String(started.structuredContent?.originId);
    const tokenA = String((started._meta as { hostOriginCredential?: { resumeToken?: string } })?.hostOriginCredential?.resumeToken);

    // Client B (same principal, workspace, harness, model, different transport) cannot submit!
    writeFileSync(join(h.wsDir, "app.ts"), "export const version = 10;\n", "utf8");
    const subB = await clientB.call("submit_for_review", {
      sessionId,
      workerIdentity: { harness: "same-harness", provider: "same-provider", model: "same-model" },
    });
    assert.equal(subB.isError, true, "Client B with shared principal/harness/model must NOT submit A's session");
    assert.equal(h.workSessions.getSubmissions(sessionId).length, 0, "denied B submit creates zero submissions");

    // Client A submits validly
    const subA = await clientA.call("submit_for_review", {
      sessionId,
      originId: originIdA,
      implementationReport: validImplementationReport("Client A submitted valid version 10.", "app.ts"),
    });
    assert.equal(subA.isError, undefined);

    // Self-approval by Client A denied!
    const selfApprove = await clientA.call("provide_review_feedback", {
      sessionId,
      submissionId: String(subA.structuredContent?.submissionId),
      diffSha256: String(subA.structuredContent?.diffSha256),
      reviewEpoch: 1,
      verdict: "approve",
    });
    assert.equal(selfApprove.isError, true, "client A cannot self-approve");

    // Reviewer requests changes
    const fb = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(subA.structuredContent?.submissionId),
      diffSha256: String(subA.structuredContent?.diffSha256),
      reviewEpoch: 1,
      verdict: "changes_requested",
      comments: "Fix edge case",
    });
    const deliveryId = String(fb.structuredContent?.originDeliveryId);

    // Client B cannot await, resume, claim, or acknowledge without A's resume proof
    const awaitB = await clientB.call("await_review_feedback", { sessionId, timeoutMs: 1000 });
    assert.equal(awaitB.isError, true, "Client B cannot attach waiter to A's session");
    assert.equal(h.liveWaiters.has(sessionId), false, "denied B wait leaves zero live waiters");

    const resumeB = await clientB.call("resume_review_work", { originId: originIdA });
    assert.equal(resumeB.isError, true, "Client B cannot resume A's origin without resumeToken");

    const claimB = await clientB.call("claim_review_work", { deliveryId, originId: originIdA });
    assert.equal(claimB.isError, true, "Client B cannot claim A's delivery");
    assert.equal(claimB.structuredContent?.promptText, undefined, "denied claimant receives zero executable instructions");

    // Client C (unrelated principal) EVEN WITH A's leaked resumeToken is rejected (principal mismatch)!
    const resumeC = await clientC.call("resume_review_work", { originId: originIdA, originResumeToken: tokenA });
    assert.equal(resumeC.isError, true, "unrelated principal must be denied even if token leaks");
    assert.equal(resumeC.structuredContent?.code, "origin_principal_mismatch");

    // Stale/forged token from B rejected!
    const forgedB = await clientB.call("resume_review_work", { originId: originIdA, originResumeToken: "korig_forged_token" });
    assert.equal(forgedB.isError, true);
    assert.equal(forgedB.structuredContent?.code, "origin_proof_invalid");

    // Reviewer-as-worker denied!
    const revAsWorker = await reviewer.call("resume_review_work", { originId: originIdA, originResumeToken: tokenA });
    assert.equal(revAsWorker.isError, true, "reviewer cannot impersonate client origin");

    // Inbox delivery stayed completely untouched (`available`, claimGeneration 0).
    const inboxItem = createOriginReturnInboxStore(h.db).get(deliveryId);
    assert.equal(inboxItem?.status, "available");
    assert.equal(inboxItem?.claimGeneration, 0);
  } finally {
    await h.close();
  }
}

// ============================================================================
// Gate 4: Disconnect & server restart recovery at every boundary + cursor validation
// ============================================================================
async function testGate4RecoveryAndCursorValidation(): Promise<void> {
  const root = mkCanonicalTemp("kontrol-gate4-");
  const wsDir = join(root, "workspace");
  const stateDir = join(root, "state");
  let h = createHarness({ existingRoot: root, existingWsDir: wsDir, existingStateDir: stateDir });
  try {
    let client = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "agent-recover",
      authSource: "oauth",
      mcpSessionId: "gate4-conn-1",
    });
    let reviewer = await h.connectMcp({
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "reviewer-recover",
      authSource: "tunnel_reviewer",
      trustedOwnerContextId: "owner-ctx-gate4",
      reviewerContextId: "rev-ctx-gate4",
      reviewerContextScope: "scoped",
      globalRecoveryCapability: true,
      mcpSessionId: "gate4-rev-1",
    });
    const wsOpen = await client.call("open_workspace", { path: wsDir });
    const workspaceId = String(wsOpen.structuredContent?.workspaceId);
    const started = await client.call("start_work_session", {
      workspaceId,
      task: "Crash-resilient task",
      reviewTarget: "native_reviewer",
    });
    const sessionId = String(started.structuredContent?.sessionId);
    const originId = String(started.structuredContent?.originId);
    const resumeToken = String((started._meta as { hostOriginCredential?: { resumeToken?: string } })?.hostOriginCredential?.resumeToken);

    writeFileSync(join(wsDir, "app.ts"), "export const version = 41;\n", "utf8");
    const sub1 = await client.call("submit_for_review", {
      sessionId,
      originId,
      implementationReport: validImplementationReport("Initial submission before disconnect.", "app.ts"),
    });
    assert.equal(sub1.isError, undefined, `sub1 failed: ${JSON.stringify(sub1)}`);

    // 1. Client disconnects BEFORE feedback; reviewer commits feedback while client is offline.
    await client.close();
    const fb1 = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(sub1.structuredContent?.submissionId),
      diffSha256: String(sub1.structuredContent?.diffSha256),
      reviewEpoch: 1,
      verdict: "changes_requested",
      comments: "Fix after offline restart",
    });
    assert.equal(fb1.isError, undefined);
    const deliveryId = String(fb1.structuredContent?.originDeliveryId);

    // Full server restart!
    await h.close(false);
    h = createHarness({ existingRoot: root, existingWsDir: wsDir, existingStateDir: stateDir });
    client = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "agent-recover",
      authSource: "oauth",
      mcpSessionId: "gate4-conn-2-after-restart",
    });

    // Cursor validation tests: unknown lastSeenFeedbackId & out-of-range afterSeq -> resync_required (NEVER restart from 0!)
    const badAnchor = await client.call("await_review_feedback", {
      sessionId,
      originId,
      originResumeToken: resumeToken,
      lastSeenFeedbackId: "fb_nonexistent_anchor",
      timeoutMs: 1000,
    });
    assert.equal(badAnchor.structuredContent?.status, "resync_required", "unknown anchor must return resync_required");

    const futureSeq = await client.call("await_review_feedback", {
      sessionId,
      originId,
      originResumeToken: resumeToken,
      afterSeq: 999999,
      timeoutMs: 1000,
    });
    assert.equal(futureSeq.structuredContent?.status, "resync_required", "out-of-range afterSeq must return resync_required");

    // 2. Reconnected client recovers available delivery via resume_review_work
    const res1 = await client.call("resume_review_work", { originId, originResumeToken: resumeToken });
    const d1 = (res1.structuredContent?.deliveries as Array<Record<string, unknown>>)[0];
    assert.equal(d1?.deliveryId, deliveryId);
    assert.equal(d1?.status, "available");

    // 3. Claim, then restart server BEFORE ACK -> resume_review_work still exposes claimed delivery!
    const claimed = await client.call("claim_review_work", { deliveryId, originId, originResumeToken: resumeToken });
    assert.equal(claimed.structuredContent?.claimGeneration, 1);
    const contId = String(claimed.structuredContent?.continuationId);

    await h.close(false);
    h = createHarness({ existingRoot: root, existingWsDir: wsDir, existingStateDir: stateDir });
    client = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "agent-recover",
      authSource: "oauth",
      mcpSessionId: "gate4-conn-3-after-claim",
    });
    const res2 = await client.call("resume_review_work", { originId, originResumeToken: resumeToken });
    const d2 = (res2.structuredContent?.deliveries as Array<Record<string, unknown>>)[0];
    assert.equal(d2?.status, "claimed", "already-claimed delivery stays recoverable across restart");
    assert.equal(d2?.claimGeneration, 1);

    // 4. ACK, then restart server BEFORE revision -> resume_review_work exposes acknowledged delivery!
    const acked = await client.call("acknowledge_review_work", {
      deliveryId,
      originId,
      originResumeToken: resumeToken,
      claimGeneration: 1,
    });
    assert.equal(acked.structuredContent?.status, "acknowledged");

    await h.close(false);
    h = createHarness({ existingRoot: root, existingWsDir: wsDir, existingStateDir: stateDir });
    client = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "agent-recover",
      authSource: "oauth",
      mcpSessionId: "gate4-conn-4-after-ack",
    });
    const res3 = await client.call("resume_review_work", { originId, originResumeToken: resumeToken });
    assert.equal((res3.structuredContent?.deliveries as Array<Record<string, unknown>>)[0]?.status, "acknowledged");

    // 5. Commit revision with clientMutationId, then simulate lost response + retry -> same receipt, zero duplicate!
    writeFileSync(join(wsDir, "app.ts"), "export const version = 42;\n", "utf8");
    const subKey = "gate4-rev-mut-1";
    const sub2First = await client.call("submit_for_review", {
      sessionId,
      originId,
      originResumeToken: resumeToken,
      continuationId: contId,
      claimGeneration: 1,
      clientMutationId: subKey,
      implementationReport: validImplementationReport("Revision 42 submitted after full restart recovery.", "app.ts"),
    });
    assert.equal(sub2First.isError, undefined, `sub2First failed: ${JSON.stringify(sub2First)}`);

    const sub2Retry = await client.call("submit_for_review", {
      sessionId,
      originId,
      originResumeToken: resumeToken,
      continuationId: contId,
      claimGeneration: 1,
      clientMutationId: subKey,
      implementationReport: validImplementationReport("Revision 42 submitted after full restart recovery.", "app.ts"),
    });
    assert.equal(sub2Retry.structuredContent?.submissionId, sub2First.structuredContent?.submissionId);
    assert.equal(h.workSessions.getSubmissions(sessionId).length, 2, "retry must not create duplicate submission");
  } finally {
    await h.close(true);
  }
}

// ============================================================================
// Gate 5: Enforcement (omit continuation, wrong epoch, mark-consumed, deny resubmit, stub report, drifted snapshot, expired lease)
// ============================================================================
async function testGate5Enforcement(): Promise<void> {
  const h = createHarness();
  try {
    const client = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "agent-enforce",
      authSource: "oauth",
      mcpSessionId: "gate5-client",
    });
    const reviewer = await h.connectMcp({
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "reviewer-enforce",
      authSource: "tunnel_reviewer",
      trustedOwnerContextId: "owner-ctx-gate5",
      reviewerContextId: "rev-ctx-gate5",
      reviewerContextScope: "scoped",
      globalRecoveryCapability: true,
      mcpSessionId: "gate5-reviewer",
    });
    const wsOpen = await client.call("open_workspace", { path: h.wsDir });
    const workspaceId = String(wsOpen.structuredContent?.workspaceId);

    const started = await client.call("start_work_session", {
      workspaceId,
      task: "Enforced reporting and revision obligations",
      reviewTarget: "native_reviewer",
    });
    const sessionId = String(started.structuredContent?.sessionId);
    const originId = String(started.structuredContent?.originId);
    const resumeToken = String((started._meta as { hostOriginCredential?: { resumeToken?: string } })?.hostOriginCredential?.resumeToken);

    // 5a. Submit stub report -> approve MUST be blocked, while changes_requested is STILL allowed!
    writeFileSync(join(h.wsDir, "app.ts"), "export const version = 51;\n", "utf8");
    const subStub = await client.call("submit_for_review", {
      sessionId,
      originId,
      message: "Done.",
    });
    assert.equal(subStub.isError, undefined);
    const stubApprove = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(subStub.structuredContent?.submissionId),
      diffSha256: String(subStub.structuredContent?.diffSha256),
      reviewEpoch: 1,
      verdict: "approve",
    });
    assert.equal(stubApprove.isError, true, "stub report must block approval");

    // Request changes with resubmit allowed
    const fb1 = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(subStub.structuredContent?.submissionId),
      diffSha256: String(subStub.structuredContent?.diffSha256),
      reviewEpoch: 1,
      verdict: "changes_requested",
      comments: "Provide full report and fix code",
    });
    assert.equal(fb1.isError, undefined, "changes_requested allowed even when approval was blocked");
    const delivery1Id = String(fb1.structuredContent?.originDeliveryId);
    const cont1 = h.continuationManager.listForSession(sessionId)[0]!;

    // 5b. Omit continuationId -> REJECTED!
    writeFileSync(join(h.wsDir, "app.ts"), "export const version = 52;\n", "utf8");
    const omitCont = await client.call("submit_for_review", {
      sessionId,
      originId,
      implementationReport: validImplementationReport("Omitted continuationId attempt.", "app.ts"),
    });
    assert.equal(omitCont.isError, true, "omitting continuationId on reviewed client revision must fail");

    // 5c. Call mark_continuation_consumed -> REJECTED!
    const markConsumed = await client.call("mark_continuation_consumed", { continuationId: cont1.id });
    assert.equal(markConsumed.isError, true, "mark_continuation_consumed must refuse actionable changes_requested");

    // 5d. Claim, expire the editing lease -> submit with expired lease REJECTED!
    const claim1 = await client.call("claim_review_work", { deliveryId: delivery1Id, originId, originResumeToken: resumeToken });
    assert.equal(claim1.structuredContent?.claimGeneration, 1);
    h.db.sqlite.prepare("update origin_return_inbox set claim_expires_at = ? where id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), delivery1Id);
    const expiredSubmit = await client.call("submit_for_review", {
      sessionId,
      originId,
      continuationId: cont1.id,
      claimGeneration: 1,
      implementationReport: validImplementationReport("Expired editing lease submission attempt.", "app.ts"),
    });
    assert.equal(expiredSubmit.isError, true, "expired editing lease must reject submission");

    // Reclaim (advances claimGeneration to 2!) -> valid correction succeeds!
    const reclaim = await client.call("claim_review_work", { deliveryId: delivery1Id, originId, originResumeToken: resumeToken });
    assert.equal(reclaim.structuredContent?.claimGeneration, 2);
    const sub2 = await client.call("submit_for_review", {
      sessionId,
      originId,
      continuationId: cont1.id,
      claimGeneration: 2,
      implementationReport: validImplementationReport("Valid full implementation report after reclaiming lease.", "app.ts"),
    });
    assert.equal(sub2.isError, undefined, "valid correction succeeds after reclaim");

    // 5e. Mutate workspace snapshot after review -> approve BLOCKED (stale_submission)!
    writeFileSync(join(h.wsDir, "app.ts"), "export const version = 52_drifted;\n", "utf8");
    const driftedApprove = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(sub2.structuredContent?.submissionId),
      diffSha256: String(sub2.structuredContent?.diffSha256),
      reviewEpoch: 2,
      verdict: "approve",
    });
    assert.equal(driftedApprove.isError, true, "drifted workspace snapshot must block approval");

    // 5f. Reviewer denies `resubmit` in allowedNextActions -> submit_for_review REJECTED!
    const fbNoResubmit = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(sub2.structuredContent?.submissionId),
      diffSha256: String(sub2.structuredContent?.diffSha256),
      reviewEpoch: 2,
      verdict: "changes_requested",
      comments: "Do not resubmit; clarify only",
      allowedNextActions: ["read_files"],
    });
    assert.equal(fbNoResubmit.isError, undefined);
    const blockedResubmit = await client.call("submit_for_review", {
      sessionId,
      originId,
      continuationId: h.continuationManager.listForSession(sessionId)[1]!.id,
      claimGeneration: 1,
    });
    assert.equal(blockedResubmit.isError, true, "explicit denial of resubmit must block submit_for_review");
  } finally {
    await h.close();
  }
}

// ============================================================================
// Gate 6: Concurrency — 100 deterministic repetitions per race
// ============================================================================
async function testGate6Concurrency100Reps(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "kontrol-gate6-"));
  try {
    const dbPath = join(root, "race-db");
    const dbA = openDatabase(dbPath);
    const dbB = openDatabase(dbPath);
    const cmA = createContinuationManager(dbA);
    const cmB = createContinuationManager(dbB);
    const inboxA = createOriginReturnInboxStore(dbA);
    const inboxB = createOriginReturnInboxStore(dbB);
    const originStoreA = createMcpOriginStore(dbA);
    const wsA = createWorkSessionManager(dbA);
    const routesA = createReviewRouteStore(dbA);

    dbA.sqlite.prepare(
      "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'checkout', 'false', ?, ?)",
    ).run("ws_race", root, new Date().toISOString(), new Date().toISOString());

    const REPS = 100;

    // Race 1 (100 reps): Two competing claim attempts on an available delivery -> exactly 1 fresh claim winner!
    for (let i = 0; i < REPS; i += 1) {
      const s = wsA.create({ workspaceSessionId: "ws_race", submittedBy: "racer", completionPolicy: "reviewer_approval_required", workflowMode: "kontrol_enforced" });
      const orig = originStoreA.createOrigin({ workspaceSessionId: "ws_race", workSessionId: s.id, authenticatedPrincipalId: "p1" });
      wsA.updateOriginBinding?.(s.id, { authorOriginId: orig.origin.id, activeOriginId: orig.origin.id, activeOriginGeneration: 1 });
      const cont = cmA.create({ sessionId: s.id, reviewId: `fb_r1_${i}`, feedbackEventId: `ev_r1_${i}`, verdict: "changes_requested", targetKind: "mcp_origin", targetOriginId: orig.origin.id, targetOriginGeneration: 1 });
      const dlv = inboxA.enqueueContinuationDelivery({
        workSessionId: s.id,
        workspaceSessionId: "ws_race",
        continuationId: cont.id,
        feedbackId: `fb_r1_${i}`,
        reviewEpoch: 1,
        verdict: "changes_requested",
        destinationOriginId: orig.origin.id,
        destinationGeneration: 1,
      });
      const r1 = inboxA.claimDelivery({ deliveryId: dlv.id, originId: orig.origin.id, originGeneration: 1 });
      const r2 = inboxB.claimDelivery({ deliveryId: dlv.id, originId: "orig_foreign_loser", originGeneration: 1 });
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, false);
      assert.equal(inboxA.get(dlv.id)?.claimGeneration, 1);
    }

    // Race 2 (100 reps): Two DB connections with barrier — expiry scan vs completion & vs newer claim!
    for (let i = 0; i < REPS; i += 1) {
      const s = wsA.create({ workspaceSessionId: "ws_race", submittedBy: "racer", completionPolicy: "reviewer_approval_required", workflowMode: "kontrol_enforced" });
      const cont = cmA.create({ sessionId: s.id, reviewId: `fb_r2_${i}`, feedbackEventId: `ev_r2_${i}`, verdict: "changes_requested" });
      const claimed = cmA.claim("owner-1", { id: cont.id, leaseMs: 1_000 })!;
      // Make it appear expired for the scan.
      const pastIso = new Date(Date.now() - 120_000).toISOString();
      dbA.sqlite.prepare("update continuations set claimed_at = ?, claim_expires_at = ? where id = ?").run(pastIso, pastIso, cont.id);

      // Barrier: right after dbA selects the expired row, dbB completes it (even rep) OR reclaims it (odd rep)!
      const reaped = cmA.reapExpiredClaims(60_000, undefined, {
        onBeforeUpdate: (row) => {
          if (row.id !== cont.id) return;
          if (i % 2 === 0) {
            const done = cmB.completeConsumedContinuation({
              continuationId: cont.id,
              expectedStatus: "claimed",
              expectedClaimOwner: "owner-1",
              expectedFeedbackId: `fb_r2_${i}`,
              expectedSessionId: s.id,
              resultingSubmissionId: `sub_win_${i}`,
            });
            assert.equal(done.ok, true);
          } else {
            // Simulate another reaper + newer claim generation winning before our stale UPDATE runs!
            dbB.sqlite.prepare("update continuations set claim_generation = claim_generation + 1, claim_owner = 'owner-2', claim_expires_at = ? where id = ?")
              .run(new Date(Date.now() + 60_000).toISOString(), cont.id);
          }
        },
      });
      assert.equal(reaped, 0, `Rep ${i}: stale expiry scan must NEVER overwrite completed or newer-generation row`);
      const after = cmA.get(cont.id)!;
      if (i % 2 === 0) {
        assert.equal(after.status, "completed");
      } else {
        assert.equal(after.status, "claimed");
        assert.equal(after.claimOwner, "owner-2");
        assert.equal(after.claimGeneration, claimed.claimGeneration + 1);
      }
    }

    // Race 3 (100 reps): Late ACK vs explicit MCP origin transfer -> source frozen, late ACK fails with `transferred`!
    for (let i = 0; i < REPS; i += 1) {
      const s = wsA.create({ workspaceSessionId: "ws_race", submittedBy: "racer", completionPolicy: "reviewer_approval_required", workflowMode: "kontrol_enforced" });
      const origA = originStoreA.createOrigin({ workspaceSessionId: "ws_race", workSessionId: s.id, authenticatedPrincipalId: "pa" });
      const origB = originStoreA.createOrigin({ workspaceSessionId: "ws_race", workSessionId: s.id, authenticatedPrincipalId: "pb" });
      wsA.updateOriginBinding?.(s.id, { authorOriginId: origA.origin.id, activeOriginId: origA.origin.id, activeOriginGeneration: 1 });
      const cont = cmA.create({ sessionId: s.id, reviewId: `fb_r4_${i}`, feedbackEventId: `ev_r4_${i}`, verdict: "changes_requested", targetKind: "mcp_origin", targetOriginId: origA.origin.id, targetOriginGeneration: 1 });
      const dlvA = inboxA.enqueueContinuationDelivery({
        workSessionId: s.id,
        workspaceSessionId: "ws_race",
        continuationId: cont.id,
        feedbackId: `fb_r4_${i}`,
        reviewEpoch: 1,
        verdict: "changes_requested",
        destinationOriginId: origA.origin.id,
        destinationGeneration: 1,
      });
      const claimA = inboxA.claimDelivery({ deliveryId: dlvA.id, originId: origA.origin.id, originGeneration: 1 });
      assert.equal(claimA.ok, true);

      // Transfer occurs before A's late ACK arrives
      originStoreA.markOriginStatus({ originId: origA.origin.id, expectedGeneration: 1, status: "transferred" });
      wsA.updateOriginBinding?.(s.id, { activeOriginId: origB.origin.id, activeOriginGeneration: 1 });
      const moved = inboxA.transferOpenDeliveries({
        workSessionId: s.id,
        fromOriginId: origA.origin.id,
        toOriginId: origB.origin.id,
        toOriginGeneration: 1,
        transferId: `tr_${i}`,
      });
      assert.equal(moved, 1);

      const lateAck = inboxB.acknowledgeDelivery({
        deliveryId: dlvA.id,
        originId: origA.origin.id,
        originGeneration: 1,
        claimGeneration: 1,
      });
      assert.equal(lateAck.ok, false);
      assert.equal(lateAck.ok ? "" : lateAck.code, "transferred");
      assert.equal(wsA.get(s.id)?.authorOriginId, origA.origin.id, "author remains immutable after transfer");
      assert.equal(wsA.get(s.id)?.activeOriginId, origB.origin.id, "active assignee updated to B");
    }

    // Race 4 (100 reps): Cancel vs late claim/ack -> cancelled fences inbox & creates replayable terminal notice!
    for (let i = 0; i < REPS; i += 1) {
      const s = wsA.create({ workspaceSessionId: "ws_race", submittedBy: "racer", completionPolicy: "reviewer_approval_required", workflowMode: "kontrol_enforced" });
      const origA = originStoreA.createOrigin({ workspaceSessionId: "ws_race", workSessionId: s.id, authenticatedPrincipalId: "pa" });
      wsA.updateOriginBinding?.(s.id, { authorOriginId: origA.origin.id, activeOriginId: origA.origin.id, activeOriginGeneration: 1 });
      const cont = cmA.create({ sessionId: s.id, reviewId: `fb_r5_${i}`, feedbackEventId: `ev_r5_${i}`, verdict: "changes_requested", targetKind: "mcp_origin", targetOriginId: origA.origin.id, targetOriginGeneration: 1 });
      const dlv = inboxA.enqueueContinuationDelivery({
        workSessionId: s.id,
        workspaceSessionId: "ws_race",
        continuationId: cont.id,
        feedbackId: `fb_r5_${i}`,
        reviewEpoch: 1,
        verdict: "changes_requested",
        destinationOriginId: origA.origin.id,
        destinationGeneration: 1,
      });
      inboxA.cancelForSession(s.id, "user cancelled");
      const lateClaim = inboxB.claimDelivery({ deliveryId: dlv.id, originId: origA.origin.id, originGeneration: 1 });
      assert.equal(lateClaim.ok, false);
      assert.equal(lateClaim.ok ? "" : lateClaim.code, "cancelled");
    }

    // Race 5 (100 reps): Duplicate feedback & route pause vs required-WebUI commit
    const workflowA = createReviewWorkflowService({
      workSessions: wsA,
      agentRegistry: createAgentRegistryManager(dbA),
      continuationManager: cmA,
      eventStore: createEventStore(dbA),
      db: dbA,
      reviewRoutes: routesA,
    });
    for (let i = 0; i < REPS; i += 1) {
      const s = wsA.create({
        workspaceSessionId: "ws_race",
        submittedBy: "racer",
        completionPolicy: "reviewer_approval_required",
        workflowMode: "kontrol_enforced",
        requiredReviewTarget: "webui",
      });
      const route = routesA.configure({
        workSessionId: s.id,
        enabled: true,
        mode: "isolated_review",
        deliveryTransport: "mcp_app",
        ownerPrincipalId: "owner",
        ownerContextId: "owner-ctx",
        maxReviewRounds: 3,
      });
      routesA.setStatus({ workSessionId: s.id, status: "paused", expectedRevision: route.revision });
      dbA.sqlite.prepare("update work_sessions set required_route_id = ? where id = ?").run(route.id, s.id);
      let failed = false;
      try {
        await workflowA.submitForReview({
          workSessionId: s.id,
          diff: "+hello\n",
          diffSha256: "a".repeat(64),
          snapshotKind: "filesystem",
          snapshotRef: `fs:${"2".repeat(64)}`,
          invocationOrigin: "client",
        });
      } catch {
        failed = true;
      }
      assert.equal(failed, true, `Rep ${i}: paused required-WebUI route must reject submission atomically`);
      assert.equal(wsA.getSubmissions(s.id).length, 0);
    }

    // Duplicate feedback race (100 reps)
    for (let i = 0; i < REPS; i += 1) {
      const s = wsA.create({ workspaceSessionId: "ws_race", submittedBy: "racer", completionPolicy: "reviewer_approval_required", workflowMode: "kontrol_enforced" });
      const sub = wsA.submitForReview({ workSessionId: s.id, diff: "+x\n", diffSha256: "b".repeat(64), snapshotKind: "filesystem", snapshotRef: `fs:${"1".repeat(64)}` });
      const first = await workflowA.provideFeedback({
        sessionId: s.id,
        submissionId: sub.id,
        diffSha256: sub.diffSha256,
        reviewEpoch: sub.reviewEpoch,
        verdict: "changes_requested",
        comments: "fix",
        invocationOrigin: "authenticated_reviewer",
        reviewerPrincipalId: "rev-1",
      });
      assert.equal(first.status, "changes_requested");
      let dupFailed = false;
      try {
        await workflowA.provideFeedback({
          sessionId: s.id,
          submissionId: sub.id,
          diffSha256: sub.diffSha256,
          reviewEpoch: sub.reviewEpoch,
          verdict: "changes_requested",
          comments: "duplicate",
          invocationOrigin: "authenticated_reviewer",
          reviewerPrincipalId: "rev-1",
        });
      } catch {
        dupFailed = true;
      }
      assert.equal(dupFailed, true, `Rep ${i}: duplicate feedback on already-reviewed submission must fail`);
      assert.equal(cmA.listForSession(s.id).length, 1);
    }

    dbA.close();
    dbB.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ============================================================================
// Gate 7: Non-Git filesystem compatibility, explicit MCP transfer, host wake listener, operator visibility/recovery
// ============================================================================
async function testGate7CompatibilityAndOperatorVisibility(): Promise<void> {
  const h = createHarness({ nonGit: true });
  try {
    const clientA = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "fs-agent-a",
      authSource: "oauth",
      mcpSessionId: "gate7-client-a",
    });
    const clientB = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "fs-agent-b",
      authSource: "oauth",
      mcpSessionId: "gate7-client-b",
    });
    const reviewer = await h.connectMcp({
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "fs-reviewer",
      authSource: "tunnel_reviewer",
      trustedOwnerContextId: "owner-ctx-gate7",
      reviewerContextId: "rev-ctx-gate7",
      reviewerContextScope: "scoped",
      globalRecoveryCapability: true,
      mcpSessionId: "gate7-reviewer",
    });

    const wsOpen = await clientA.call("open_workspace", { path: h.wsDir });
    const workspaceId = String(wsOpen.structuredContent?.workspaceId);

    const startedA = await clientA.call("start_work_session", {
      workspaceId,
      task: "Non-Git enforced task",
      reviewTarget: "native_reviewer",
    });
    const sessionId = String(startedA.structuredContent?.sessionId);
    const originAId = String(startedA.structuredContent?.originId);

    // Real two-client transfer invitation flow WITHOUT DB seeding (Item D)!
    const invRes = await reviewer.call("create_origin_transfer_invitation", {
      workSessionId: sessionId,
      expectedSourceGeneration: 1,
      reason: "Prepare specialist B takeover",
    });
    assert.equal(invRes.isError, undefined, `create_origin_transfer_invitation failed: ${JSON.stringify(invRes)}`);
    const invitationId = String(invRes.structuredContent?.invitationId);
    const invitationToken = String((invRes._meta as { hostTransferInvitation?: { invitationToken?: string } })?.hostTransferInvitation?.invitationToken);
    assert.ok(invitationToken.startsWith("ktrf_"));

    const acceptedB = await clientB.call("accept_origin_transfer_invitation", {
      invitationId,
      invitationToken,
      workerIdentity: { harness: "codex-cli", model: "gpt-5" },
    });
    assert.equal(acceptedB.isError, undefined, `accept_origin_transfer_invitation failed: ${JSON.stringify(acceptedB)}`);
    const originBId = String(acceptedB.structuredContent?.originId);
    const originBGen = Number(acceptedB.structuredContent?.originGeneration);
    assert.equal(originBGen, 1);

    writeFileSync(join(h.wsDir, "notes.txt"), "v1\n", "utf8");
    const sub1 = await clientA.call("submit_for_review", {
      sessionId,
      originId: originAId,
      implementationReport: validImplementationReport("Non-Git filesystem revision v1.", "notes.txt"),
    });
    assert.equal(sub1.isError, undefined, `sub1 failed: ${JSON.stringify(sub1)}`);
    assert.equal(sub1.structuredContent?.snapshotKind, "filesystem");

    // Reviewer explicitly transfers session to verified alternate origin B!
    const transferred = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(sub1.structuredContent?.submissionId),
      diffSha256: String(sub1.structuredContent?.diffSha256),
      reviewEpoch: 1,
      verdict: "changes_requested",
      comments: "Transferring revision to agent B",
      handoff: {
        toOriginId: originBId,
        expectedSourceGeneration: 1,
        expectedDestinationGeneration: originBGen,
        reason: "Specialist takeover",
      },
    });
    assert.equal(transferred.isError, undefined, `transfer failed: ${JSON.stringify(transferred)}`);
    assert.equal(transferred.structuredContent?.destinationOriginId, originBId);

    // Stale source A receives transferred error on resume AND is blocked from workspace writes (Item D)!
    const staleResumeA = await clientA.call("resume_review_work", { originId: originAId });
    assert.equal(staleResumeA.isError, true);
    assert.equal(staleResumeA.structuredContent?.code, "origin_transferred");
    const staleWriteA = await clientA.call("write", { workspaceId, path: "notes.txt", content: "unauthorized overwrite by A\n" });
    assert.equal(staleWriteA.isError, true, "Item D: transferred Origin A MUST be blocked from workspace write");

    // Client B calling write BEFORE acquiring editing lease is blocked!
    const wsOpenB = await clientB.call("open_workspace", { path: h.wsDir });
    const wsIdB = String(wsOpenB.structuredContent?.workspaceId);
    const unleasedWriteB = await clientB.call("write", { workspaceId: wsIdB, path: "notes.txt", content: "unleased write by B\n" });
    assert.equal(unleasedWriteB.isError, true, "Item D: Client B MUST hold active editing lease before writing during changes_requested");

    // Operator visibility in get_work_result AND get_work_session_snapshot shows immutable author A + active assignee B!
    const wr = await reviewer.call("get_work_result", { sessionId });
    const originReturn = wr.structuredContent?.originReturn as Record<string, unknown>;
    assert.equal(originReturn?.authorOriginId, originAId, "author remains immutable after transfer");
    assert.equal(originReturn?.assigneeOriginId, originBId, "assignee updated to B");
    assert.equal(originReturn?.deliveryState, "available");

    const snap = await reviewer.call("get_work_session_snapshot", { sessionId });
    assert.equal(snap.isError, undefined);
    const snapOriginReturn = snap.structuredContent?.originReturn as Record<string, unknown>;
    assert.equal(snapOriginReturn?.authorOriginId, originAId, "Item G: snapshot exposes authorOriginId");
    assert.equal(snapOriginReturn?.assigneeOriginId, originBId, "Item G: snapshot exposes assigneeOriginId");

    // Owner rebind with mode='replace_instance' rotates generation, invalidates old connector, and issues exchange handle!
    const rebound = await reviewer.call("rebind_client_origin", {
      workSessionId: sessionId,
      originId: originBId,
      expectedGeneration: 1,
      mode: "replace_instance",
      reason: "Rotate credential after host migration",
    });
    assert.equal(rebound.isError, undefined);
    assert.equal(rebound.structuredContent?.bindingGeneration, 2);
    assert.equal(rebound.structuredContent?.mode, "replace_instance");
    const exchangeId = String(rebound.structuredContent?.exchangeId);
    const exchangeToken = String((rebound._meta as { hostOriginCredential?: { exchangeToken?: string } })?.hostOriginCredential?.exchangeToken);
    assert.ok(exchangeToken.startsWith("kxch_"));

    // Old clientB connector instance without new token is immediately rejected after replace_instance!
    const oldConnRejected = await clientB.call("resume_review_work", { originId: originBId });
    assert.equal(oldConnRejected.isError, true, "Item D: replace_instance invalidates prior connectorInstanceId");

    // New transport for clientB redeems the one-time exchange handle on its OWN authenticated channel!
    const clientBNew = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "fs-agent-b",
      authSource: "oauth",
      mcpSessionId: "gate7-client-b-rebound",
    });
    const wsOpenBNew = await clientBNew.call("open_workspace", { path: h.wsDir });
    const wsIdBNew = String(wsOpenBNew.structuredContent?.workspaceId);
    const redeemed = await clientBNew.call("redeem_origin_credential", { exchangeId, exchangeToken });
    assert.equal(redeemed.isError, undefined, `redeem failed: ${JSON.stringify(redeemed)}`);
    const newTokenB = String((redeemed._meta as { hostOriginCredential?: { resumeToken?: string } })?.hostOriginCredential?.resumeToken);
    assert.ok(newTokenB.startsWith("korig_"));
    // Second redemption of same exchange handle MUST fail (one-time use)!
    const replayRedeem = await clientBNew.call("redeem_origin_credential", { exchangeId, exchangeToken });
    assert.equal(replayRedeem.isError, true, "credential exchange is strictly one-time");

    // Client B resumes with rotated credential, claims (receiving contextTransferPacket!), writes, submits, and reviewer approves!
    const resumeB = await clientBNew.call("resume_review_work", { originId: originBId, originResumeToken: newTokenB });
    const delB = (resumeB.structuredContent?.deliveries as Array<Record<string, unknown>>)[0]!;
    const claimB = await clientBNew.call("claim_review_work", {
      deliveryId: String(delB.deliveryId),
      originId: originBId,
      originResumeToken: newTokenB,
    });
    assert.equal(claimB.isError, undefined);
    assert.ok(claimB.structuredContent?.contextTransferPacket, "Item D: authenticated claim delivers contextTransferPacket");
    assert.ok(claimB.structuredContent?.contextTransferSha256, "Item D: authenticated claim delivers contextTransferSha256");

    // Now that Client B holds an active editing lease, workspace write SUCCEEDS!
    const leasedWriteB = await clientBNew.call("write", { workspaceId: wsIdBNew, path: "notes.txt", content: "v2\n" });
    assert.equal(leasedWriteB.isError, undefined, `leased write failed: ${JSON.stringify(leasedWriteB)}`);

    const sub2 = await clientBNew.call("submit_for_review", {
      sessionId,
      originId: originBId,
      originResumeToken: newTokenB,
      continuationId: String(delB.continuationId),
      claimGeneration: Number(claimB.structuredContent?.claimGeneration),
      implementationReport: validImplementationReport("Agent B completed specialist revision v2.", "notes.txt"),
    });
    assert.equal(sub2.isError, undefined);
    const finalApprove = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(sub2.structuredContent?.submissionId),
      diffSha256: String(sub2.structuredContent?.diffSha256),
      reviewEpoch: 2,
      verdict: "approve",
    });
    assert.equal(finalApprove.structuredContent?.status, "approved");

    // Item G: Terminal notice on approved session advertises `acknowledge_review_work`, NEVER `claim_review_work`!
    const wrApproved = await reviewer.call("get_work_result", { sessionId });
    const approvedOriginReturn = wrApproved.structuredContent?.originReturn as Record<string, unknown>;
    assert.equal(approvedOriginReturn?.deliveryKind, "terminal_notice");
    assert.equal(approvedOriginReturn?.nextPermittedAction, "acknowledge_review_work");

    // Metrics check
    const metrics = await reviewer.call("get_return_inbox_metrics", {});
    assert.equal(metrics.isError, undefined);
    assert.equal(metrics.structuredContent?.unexpectedAcpFallbackCount, 0);
    assert.equal(metrics.structuredContent?.terminalWithLiveObligationCount, 0);

    // Item F: Host wake listener exact generation, concurrent coalescing, and restart-safe dedup persistence!
    let wakeCount = 0;
    const wakeMapPath = join(h.root, "wake-map.json");
    const listener = createHostWakeListener({
      mappingPath: wakeMapPath,
      onWakeReference: async () => {
        await new Promise((r) => setTimeout(r, 20));
        wakeCount += 1;
      },
    });
    listener.bindOriginConversation({ originId: originBId, workSessionId: sessionId, hostConversationId: "conv-1", generation: 2 });
    // Future generation (> mapping.generation) AND stale generation (< mapping.generation) BOTH rejected!
    const futureWake = await listener.handleWakeReference({ deliveryId: "d-future", workSessionId: sessionId, originId: originBId, generation: 3, kind: "continuation" });
    assert.equal(futureWake.handled, false, "Item F: future generation rejected by exact equality check");
    const staleWake = await listener.handleWakeReference({ deliveryId: "d-stale", workSessionId: sessionId, originId: originBId, generation: 1, kind: "continuation" });
    assert.equal(staleWake.handled, false, "Item F: stale generation rejected");

    // Concurrent duplicate wakes coalesce to a single callback invocation!
    const wakeRef = { deliveryId: String(delB.deliveryId), workSessionId: sessionId, originId: originBId, generation: 2, kind: "continuation" as const };
    const [w1, w2] = await Promise.all([
      listener.handleWakeReference(wakeRef),
      listener.handleWakeReference(wakeRef),
    ]);
    assert.equal(w1.handled, true);
    assert.equal(w2.handled, true);
    assert.equal(wakeCount, 1, "Item F: concurrent duplicate wakes coalesce to 1 invocation");

    // Restart listener from same persisted file -> dedup survives restart!
    const restartedListener = createHostWakeListener({
      mappingPath: wakeMapPath,
      onWakeReference: async () => { wakeCount += 1; },
    });
    const w3 = await restartedListener.handleWakeReference(wakeRef);
    assert.equal(w3.handled, true);
    assert.equal(w3.deduplicated, true, "Item F: persisted dedup key survives restart");
    assert.equal(wakeCount, 1);

    // Item F: Secret canary sweep across EVERY table in SQLite — ZERO plaintext tokens persisted!
    const secretsToCheck = [invitationToken, exchangeToken, newTokenB];
    const allTables = (h.db.sqlite.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").all() as Array<{ name: string }>).map((r) => r.name);
    assert.ok(allTables.length >= 10, "canary scans real SQLite schema tables");
    for (const table of allTables) {
      const rows = h.db.sqlite.prepare(`select * from "${table}"`).all();
      const serialized = JSON.stringify(rows);
      for (const secret of secretsToCheck) {
        assert.equal(serialized.includes(secret), false, `Item F canary: plaintext secret leaked into table ${table}!`);
      }
    }
  } finally {
    await h.close();
  }
}

// ============================================================================
// Gate 8: Schema-164 upgrade migration, backfill, and quarantine reconciliation
// ============================================================================
async function testGate8Schema164UpgradeMigration(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "kontrol-gate8-upgrade-"));
  try {
    const dbFile = databasePath(root);
    const sqlite = new Database(dbFile);
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(`
      create table if not exists kontrol_schema_migrations (
        version integer primary key,
        name text not null,
        applied_at text not null
      );
    `);
    const record = sqlite.prepare("insert into kontrol_schema_migrations (version, name, applied_at) values (?, ?, ?)");
    const now = new Date().toISOString();
    for (const m of migrationChain.filter((entry) => entry.version <= 164)) {
      m.up(sqlite);
      record.run(m.version, m.name, now);
    }

    // Seed schema-164 rows:
    // 1. ACP run + continuation
    // 2. Peer-pull scheduled job + continuation
    // 3. Ambiguous legacy continuation (label 'cli', no ACP run, no peer job, no origin)
    sqlite.prepare(
      "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values ('ws_164', ?, 'active', 'checkout', 'false', ?, ?)",
    ).run(root, now, now);
    for (const id of ["wsess_acp", "wsess_peer", "wsess_ambig"]) {
      sqlite.prepare(
        "insert into work_sessions (id, workspace_session_id, status, completion_policy, workflow_mode, submitted_by, created_at, updated_at) values (?, 'ws_164', 'changes_requested', 'reviewer_approval_required', 'kontrol_enforced', 'cli', ?, ?)",
      ).run(id, now, now);
    }
    sqlite.prepare(
      "insert into acp_runs (run_id, agent_name, work_session_id, workspace_session_id, status, created_at) values ('run_164', 'crush', 'wsess_acp', 'ws_164', 'changes_requested', ?)",
    ).run(now);
    sqlite.prepare(
      "insert into scheduled_jobs (id, principal_id, owner_context_id, project_id, workspace_root, run_at, instruction_json, policy_snapshot_json, dispatch_target, max_runtime_ms, work_session_id, created_at, updated_at) values ('sj_164', 'owner', 'ctx', 'proj', ?, ?, '{}', '{}', 'peer_pull', 60000, 'wsess_peer', ?, ?)",
    ).run(root, now, now, now);
    sqlite.prepare(
      "insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, created_at) values ('cont_acp', 'wsess_acp', 'fb_acp', 'ev_acp', 1, 'changes_requested', 'fix acp', 'pending', ?)",
    ).run(now);
    sqlite.prepare(
      "insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, created_at) values ('cont_peer', 'wsess_peer', 'fb_peer', 'ev_peer', 1, 'changes_requested', 'fix peer', 'pending', ?)",
    ).run(now);
    sqlite.prepare(
      "insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, created_at) values ('cont_ambig', 'wsess_ambig', 'fb_ambig', 'ev_ambig', 1, 'changes_requested', 'fix ambig', 'pending', ?)",
    ).run(now);

    // Run real v165 upgrade migration!
    migrateDatabase(sqlite);
    const contract = inspectDatabaseSchemaContract(sqlite);
    assert.equal(contract.ok, true);
    assert.equal(contract.appliedVersion, LATEST_SCHEMA_VERSION);
    sqlite.close();

    // Reopen through full Kontrol stores & reconcile
    const db = openDatabase(root);
    const cm = createContinuationManager(db);
    const inbox = createOriginReturnInboxStore(db);
    assert.equal(cm.get("cont_acp")?.targetKind, "acp_attempt", "Gate 8: old ACP row keeps acp_attempt target");
    assert.equal(cm.get("cont_peer")?.targetKind, "peer_pull", "Gate 8: old peer row keeps peer_pull target");
    assert.equal(cm.get("cont_ambig")?.targetKind, "legacy_unknown", "Gate 8: ambiguous legacy row NEVER inferred from 'cli' label");

    const rec = inbox.reconcileActionableContinuations();
    assert.equal(rec.quarantined, 1, "Gate 8: ambiguous legacy continuation is quarantined");
    const ambigDelivery = inbox.listForSession("wsess_ambig")[0];
    assert.equal(ambigDelivery?.status, "quarantined");
    assert.equal(createMcpOriginStore(db).listOriginsForSession("wsess_ambig").length, 0, "no author origin fabricated from label");
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ============================================================================
// Gate 9 (Items B, C, D, E, F, G): Corrective-review hard invariants
// ============================================================================
async function testGate9CorrectiveReviewHardInvariants(): Promise<void> {
  const h = createHarness();
  try {
    const client = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "agent-cr9",
      authSource: "oauth",
      mcpSessionId: "cr9-client",
    });
    const reviewer = await h.connectMcp({
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "rev-cr9",
      authSource: "tunnel_reviewer",
      trustedOwnerContextId: "owner-ctx-cr9",
      reviewerContextId: "rev-ctx-cr9",
      reviewerContextScope: "scoped",
      globalRecoveryCapability: true,
      mcpSessionId: "cr9-reviewer",
    });
    const foreignReviewer = await h.connectMcp({
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "rev-foreign-cr9",
      authSource: "tunnel_reviewer",
      trustedOwnerContextId: "owner-ctx-foreign-cr9",
      reviewerContextId: "rev-ctx-foreign-cr9",
      reviewerContextScope: "scoped",
      globalRecoveryCapability: false,
      mcpSessionId: "cr9-foreign-reviewer",
    });

    const wsOpen = await client.call("open_workspace", { path: h.wsDir });
    const workspaceId = String(wsOpen.structuredContent?.workspaceId);

    // 1. Item C: Explicit workflowMode='kontrol_enforced' without reviewTarget/routePreset
    //    applies full enforced constraints (requires task, sets reviewer_approval_required).
    const enforcedNoTask = await client.call("start_work_session", {
      workspaceId,
      workflowMode: "kontrol_enforced",
    });
    assert.equal(enforcedNoTask.isError, true, "Item C: explicit kontrol_enforced without task must fail");

    // 2. Item F: Client-declared verifiedWake MUST NOT self-advertise `verified_wake`!
    const started = await client.call("start_work_session", {
      workspaceId,
      task: "Gate 9 lease, cancellation, and dispatch tests",
      reviewTarget: "native_reviewer",
      transportCapabilities: { connectedWait: true, resumablePull: true, verifiedWake: true },
    });
    assert.equal(started.isError, undefined, `start failed: ${JSON.stringify(started)}`);
    const sessionId = String(started.structuredContent?.sessionId);
    const originId = String(started.structuredContent?.originId);
    const resumeToken = String((started._meta as { hostOriginCredential?: { resumeToken?: string } })?.hostOriginCredential?.resumeToken);
    const modes = (started.structuredContent?.supportedResumeModes ?? []) as string[];
    assert.equal(modes.includes("verified_wake"), false, "Item F: client-declared verifiedWake must never self-advertise verified_wake");

    // 3. Item B: Single authoritative editing lease + discriminated renewal + clock advance + runContinuationTick
    writeFileSync(join(h.wsDir, "file.txt"), "gate9 v1\n", "utf8");
    const sub1 = await client.call("submit_for_review", {
      sessionId,
      originId,
      originResumeToken: resumeToken,
      implementationReport: validImplementationReport("Gate 9 initial submission.", "file.txt"),
    });
    assert.equal(sub1.isError, undefined);
    const fb1 = await reviewer.call("provide_review_feedback", {
      sessionId,
      submissionId: String(sub1.structuredContent?.submissionId),
      diffSha256: String(sub1.structuredContent?.diffSha256),
      reviewEpoch: 1,
      verdict: "changes_requested",
      comments: "Fix item B lease check",
    });
    assert.equal(fb1.isError, undefined);
    const deliveryId = String(fb1.structuredContent?.originDeliveryId);

    // Renewal without expectedClaimGeneration MUST fail!
    const renewNoGen = await client.call("claim_review_work", {
      deliveryId,
      originId,
      originResumeToken: resumeToken,
      action: "renew",
    });
    assert.equal(renewNoGen.isError, true, "Item B: renew without expectedClaimGeneration refused");

    // Claim for 5s, renew for 60s -> matching deadlines on inbox & continuation, generation unchanged (1)!
    const claim5s = await client.call("claim_review_work", {
      deliveryId,
      originId,
      originResumeToken: resumeToken,
      leaseMs: 5_000,
    });
    assert.equal(claim5s.isError, undefined);
    assert.equal(claim5s.structuredContent?.claimGeneration, 1);

    const renew60s = await client.call("claim_review_work", {
      deliveryId,
      originId,
      originResumeToken: resumeToken,
      action: "renew",
      expectedClaimGeneration: 1,
      leaseMs: 60_000,
    });
    assert.equal(renew60s.isError, undefined, `renew60s failed: ${JSON.stringify(renew60s)}`);
    assert.equal(renew60s.structuredContent?.claimGeneration, 1, "Item B: renewal preserves generation");
    const inboxRow = createOriginReturnInboxStore(h.db).get(deliveryId)!;
    const contRow = h.continuationManager.get(inboxRow.continuationId!)!;
    assert.equal(inboxRow.claimExpiresAt, contRow.claimExpiresAt, "Item B: single authoritative lease expiry across inbox & continuation");

    // Item B + E: Run continuation tick while claimed (and simulate generic 60s reap) -> mcp_origin is NEVER reaped by generic continuation reaper!
    h.db.sqlite.prepare("update continuations set claimed_at = '2020-01-01T00:00:00.000Z' where id = ?").run(contRow.id);
    await runContinuationTick({
      db: h.db,
      workspaces: h.workspaces,
      reviewCheckpoints: h.checkpoints,
      workSessions: h.workSessions,
      agentRegistry: h.agentRegistry,
      eventStore: h.eventStore,
      continuationManager: h.continuationManager,
      dispatchOutbox: h.dispatchOutbox,
      reviewWorkflow: h.reviewWorkflow,
      reviewRoutes: h.reviewRoutes,
      reviewThreads: h.reviewThreads,
      knownAgents: [],
      adapterSecret: "gate9-secret",
      liveWaiters: h.liveWaiters,
    });
    const afterTickInbox = createOriginReturnInboxStore(h.db).get(deliveryId)!;
    const afterTickCont = h.continuationManager.get(contRow.id)!;
    assert.equal(afterTickInbox.status, "claimed", "Item B: renewed MCP lease survives runContinuationTick");
    assert.equal(afterTickCont.status, "claimed", "Item B: generic continuation reaper excludes mcp_origin");

    // Expire inbox claim and send renew=true with wrong expectedClaimGeneration=999 -> MUST fail with ZERO writes & generation stays 1!
    const pastIso = new Date(Date.now() - 10_000).toISOString();
    h.db.sqlite.prepare("update origin_return_inbox set claim_expires_at = ? where id = ?").run(pastIso, deliveryId);
    const badRenew = await client.call("claim_review_work", {
      deliveryId,
      originId,
      originResumeToken: resumeToken,
      renew: true,
      expectedClaimGeneration: 999,
    });
    assert.equal(badRenew.isError, true, "Item B: expired/mismatched renew refused");
    assert.equal(createOriginReturnInboxStore(h.db).get(deliveryId)!.claimGeneration, 1, "Item B: failed renew NEVER advances generation");

    // 4. Item D: resume_review_work is strictly read-only (does NOT reap/mutate expired claim row!)
    const beforeResume = createOriginReturnInboxStore(h.db).get(deliveryId)!;
    const readOnlyRes = await client.call("resume_review_work", { originId, originResumeToken: resumeToken });
    assert.equal(readOnlyRes.isError, undefined);
    const afterResume = createOriginReturnInboxStore(h.db).get(deliveryId)!;
    assert.equal(afterResume.updatedAt, beforeResume.updatedAt, "Item D: read-only resume_review_work performs zero writes");

    // 5. Item D: redrive_origin_delivery requires continuationId + expectedOriginGeneration + clientMutationId & repairs current destination only
    const redriven = await reviewer.call("redrive_origin_delivery", {
      workSessionId: sessionId,
      continuationId: contRow.id,
      expectedOriginGeneration: 1,
      reason: "Verify scoped current-destination repair",
      clientMutationId: "mut-redrive-gate9-1",
    });
    assert.equal(redriven.isError, undefined, `redrive failed: ${JSON.stringify(redriven)}`);
    assert.equal(redriven.structuredContent?.destinationOriginId, originId);

    // 6. Item G: Workspace-scoped get_return_inbox_metrics hides foreign workspace counts!
    const foreignMetrics = await foreignReviewer.call("get_return_inbox_metrics", {});
    assert.equal(foreignMetrics.isError, undefined);
    assert.equal(foreignMetrics.structuredContent?.unclaimedCorrectionCount, 0, "Item G: foreign reviewer without globalRecoveryCapability sees 0 foreign workspace deliveries");

    // 7. Item F: Delayed cancellation finality — `cancelling` fences claims immediately and emits ZERO `cancelled` terminal notice
    //    until `finalizeCancellation()` actually completes!
    const childSession = h.workSessions.create({
      workspaceSessionId: workspaceId,
      submittedBy: "child-worker",
      completionPolicy: "reviewer_approval_required",
      workflowMode: "kontrol_enforced",
    });
    h.db.sqlite.prepare("update work_sessions set parent_work_session_id = ? where id = ?").run(sessionId, childSession.id);
    // Seed an active ACP run on child so child stays `cancelling` instead of finalizing immediately!
    h.agentRegistry.createRun({
      agentName: "stub-child-agent",
      workspaceSessionId: workspaceId,
      workSessionId: childSession.id,
      inputPreview: "child run keeping cancellation non-terminal",
      status: "running",
      remoteRunId: "remote-child-run-1",
    });

    const cancellingRes = h.reviewWorkflow.cancelSession({ sessionId, reason: "Operator stop with active child" });
    assert.equal(cancellingRes.status, "cancelling", "Item F: parent stays cancelling while child run is unquiesced");
    // Claims are fenced immediately on `cancelling`!
    const claimWhileCancelling = await client.call("claim_review_work", {
      deliveryId,
      originId,
      originResumeToken: resumeToken,
    });
    assert.equal(claimWhileCancelling.isError, true, "Item F: cancelling fences late claims immediately");
    // ZERO `cancelled` terminal notice emitted while still `cancelling`!
    const noticesWhileCancelling = createOriginReturnInboxStore(h.db)
      .listForSession(sessionId)
      .filter((d) => d.kind === "terminal_notice" && d.verdict === "cancelled");
    assert.equal(noticesWhileCancelling.length, 0, "Item F: NO cancelled terminal notice while session is only cancelling");

    // Now finalize child -> parent finalizes to `cancelled` -> replayable `cancelled` terminal notice appears!
    h.reviewWorkflow.finalizeCancellation({
      sessionId: childSession.id,
      reason: "child stopped",
      terminalProof: {
        kind: "remote_absent_confirmed",
        runId: h.agentRegistry.getRunByWorkSessionId(childSession.id)!.runId,
        statusCode: 404,
      },
    });
    assert.equal(h.workSessions.get(sessionId)?.status, "cancelled", "parent finalized to cancelled after child quiesced");
    const noticesAfterFinalize = createOriginReturnInboxStore(h.db)
      .listForSession(sessionId)
      .filter((d) => d.kind === "terminal_notice" && d.verdict === "cancelled");
    assert.equal(noticesAfterFinalize.length, 1, "Item F: cancelled terminal notice emitted ONLY upon finalization");
    assert.equal(noticesAfterFinalize[0]!.status, "available");

    // Item G: Terminal cancelled notice advertises `acknowledge_review_work` and resolves to `none` after ACK!
    const wrCancelled = await reviewer.call("get_work_result", { sessionId });
    assert.equal((wrCancelled.structuredContent?.originReturn as Record<string, unknown>)?.nextPermittedAction, "acknowledge_review_work");
    const ackCancelled = await client.call("acknowledge_review_work", {
      deliveryId: noticesAfterFinalize[0]!.id,
      originId,
      originResumeToken: resumeToken,
    });
    assert.equal(ackCancelled.isError, undefined);
    const wrAfterAck = await reviewer.call("get_work_result", { sessionId });
    assert.equal((wrAfterAck.structuredContent?.originReturn as Record<string, unknown>)?.nextPermittedAction, "none");

    // 8. Item B: Superseded continuation cannot be claimed (rejects & reconciles stale inbox item)!
    const sSup = await client.call("start_work_session", {
      workspaceId,
      task: "Superseded continuation test",
      reviewTarget: "native_reviewer",
    });
    const supSessionId = String(sSup.structuredContent?.sessionId);
    const supOriginId = String(sSup.structuredContent?.originId);
    const supToken = String((sSup._meta as { hostOriginCredential?: { resumeToken?: string } })?.hostOriginCredential?.resumeToken);
    writeFileSync(join(h.wsDir, "sup.txt"), "sup v1\n", "utf8");
    const supSub = await client.call("submit_for_review", {
      sessionId: supSessionId,
      originId: supOriginId,
      originResumeToken: supToken,
      implementationReport: validImplementationReport("Superseded test submission.", "sup.txt"),
    });
    const supFb = await reviewer.call("provide_review_feedback", {
      sessionId: supSessionId,
      submissionId: String(supSub.structuredContent?.submissionId),
      diffSha256: String(supSub.structuredContent?.diffSha256),
      reviewEpoch: 1,
      verdict: "changes_requested",
      comments: "Will be superseded",
    });
    const supDeliveryId = String(supFb.structuredContent?.originDeliveryId);
    const supContId = createOriginReturnInboxStore(h.db).get(supDeliveryId)!.continuationId!;
    h.continuationManager.supersede(supContId, "manually superseded");
    const claimSuperseded = await client.call("claim_review_work", {
      deliveryId: supDeliveryId,
      originId: supOriginId,
      originResumeToken: supToken,
    });
    assert.equal(claimSuperseded.isError, true, "Item B: claiming superseded continuation MUST fail");
    assert.equal(createOriginReturnInboxStore(h.db).get(supDeliveryId)!.status, "superseded", "Item B: stale inbox row reconciled to superseded");
  } finally {
    await h.close();
  }
}

// ============================================================================
// Gate 10 (Corrective Review 95884e88 Items 2, 3, 4, 5, 6):
//   - Universal quarantine across ALL dispatchers (MCP, ACP, peer_pull, participant)
//     + owner_reconcile_migration_conflict + storage fail-closed
//   - Durable admission reservations, drafting exclusion, startup recovery, plan tamper refusal
//   - Parked transfer intents (stable transferId across waiter/restart), writer freeze,
//     overlapping-session ambiguity refusal, strict invitation tuple commit, abort
//   - Allowlist receipts canary with clientMutationId + replace_instance exchange-only
//     + scoped origin_recovery profile for capped clients
//   - Truthful wake telemetry (no fake wakeAttempts on waiter presence)
// ============================================================================
async function testGate10CorrectiveReview95884e88(): Promise<void> {
  const h = createHarness();
  try {
    const clientA = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "agent-g10-a",
      authSource: "oauth",
      mcpSessionId: "g10-client-a",
    });
    const clientB = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "agent-g10-b",
      authSource: "oauth",
      mcpSessionId: "g10-client-b",
    });
    const reviewer = await h.connectMcp({
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "rev-g10",
      authSource: "tunnel_reviewer",
      trustedOwnerContextId: "owner-ctx-g10",
      reviewerContextId: "rev-ctx-g10",
      reviewerContextScope: "scoped",
      globalRecoveryCapability: true,
      mcpSessionId: "g10-reviewer",
    });

    const wsOpen = await clientA.call("open_workspace", { path: h.wsDir });
    const workspaceId = String(wsOpen.structuredContent?.workspaceId);

    // ── Part A (Item 2): Universal quarantine across ACP, peer_pull, participant, and MCP
    //    with BOTH pending & claimed outbox entries + owner_reconcile_migration_conflict ──
    {
      const nowIso = new Date().toISOString();
      const targets: Array<{ label: string; kind: "acp_attempt" | "peer_pull" | "participant" | "mcp_origin" }> = [
        { label: "acp", kind: "acp_attempt" },
        { label: "peer", kind: "peer_pull" },
        { label: "part", kind: "participant" },
        { label: "mcp", kind: "mcp_origin" },
      ];
      let acpDispatchCalls = 0;
      const seededSessions: Record<string, { sessionId: string; reviewId: string; c1: string; c2: string }> = {};
      const probeServer = createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/health") {
          res.statusCode = 200;
          res.end(JSON.stringify({ ok: true, ready: true }));
          return;
        }
        if (req.url?.startsWith("/runs/by-dispatch-id/")) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: { code: "not_found" } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: { code: "not_found" } }));
      });
      await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
      const probeAddr = probeServer.address();
      const probePort = typeof probeAddr === "object" && probeAddr ? probeAddr.port : 0;
      const probeUrl = `http://127.0.0.1:${probePort}`;

      try {
      for (const t of targets) {
        const sess = h.workSessions.create({
          workspaceSessionId: workspaceId,
          submittedBy: `dup-${t.label}`,
          completionPolicy: "reviewer_approval_required",
          workflowMode: "kontrol_enforced",
        });
        h.workSessions.updateStatus(sess.id, "changes_requested");
        if (t.kind === "acp_attempt") {
          const registeredAcp = h.agentRegistry.register({
            name: "crush-g10",
            url: probeUrl,
            role: "agent",
          });
          h.agentRegistry.createRun({
            agentName: "crush-g10",
            agentId: registeredAcp.id,
            workspaceSessionId: workspaceId,
            workSessionId: sess.id,
            inputPreview: "conflicted acp run",
            status: "running",
          });
        }
        let origId: string | null = null;
        if (t.kind === "mcp_origin") {
          const orig = createMcpOriginStore(h.db).createOrigin({
            workspaceSessionId: workspaceId,
            workSessionId: sess.id,
            authenticatedPrincipalId: "agent-g10-a",
            connectorInstanceId: "mcp-transport:g10-client-a",
          });
          origId = orig.origin.id;
          h.workSessions.updateOriginBinding?.(sess.id, { authorOriginId: origId, activeOriginId: origId, activeOriginGeneration: 1 });
        }
        const reviewId = `fb_dup_${t.label}`;
        const c1 = `cont_${t.label}_1`;
        const c2 = `cont_${t.label}_2`;
        const grp = `dup:${reviewId}`;
        for (const [idx, cid] of [[0, c1], [1, c2]] as const) {
          h.db.sqlite.prepare(`
            insert into continuations (
              id, session_id, review_id, feedback_event_id, review_epoch, verdict,
              prompt_text, status, target_kind, target_origin_id, target_origin_generation,
              migration_conflict_group, created_at
            ) values (?, ?, ?, ?, 1, 'changes_requested', 'fix dup', ?, ?, ?, ?, ?, ?)
          `).run(cid, sess.id, reviewId, `ev_${cid}`, idx === 0 ? "pending" : "claimed", t.kind, origId, origId ? 1 : null, grp, nowIso);
          h.db.sqlite.prepare(`
            insert into continuation_migration_conflicts (
              id, review_id, continuation_id, session_id, original_status,
              has_outbox_ref, has_dispatch_attempt_ref, conflict_reason, disposition,
              preserved_row_json, created_at
            ) values (?, ?, ?, ?, ?, 1, 0, 'duplicate test group', 'pending_owner_reconciliation', '{}', ?)
          `).run(`cmc_${cid}`, reviewId, cid, sess.id, idx === 0 ? "pending" : "claimed", nowIso);
          h.dispatchOutbox.enqueue({
            eventType: "continuation.ready",
            aggregateId: cid,
            aggregateRevision: 1,
            payload: { sessionId: sess.id, continuationId: cid, revision: 1 },
          });
        }
        seededSessions[t.label] = { sessionId: sess.id, reviewId, c1, c2 };
      }

      // Run multiple dispatcher ticks -> ZERO dispatches across ALL 4 target types!
      const spyBridge = {
        db: h.db,
        workspaces: h.workspaces,
        reviewCheckpoints: h.checkpoints,
        workSessions: h.workSessions,
        agentRegistry: h.agentRegistry,
        eventStore: h.eventStore,
        continuationManager: h.continuationManager,
        dispatchOutbox: h.dispatchOutbox,
        reviewWorkflow: h.reviewWorkflow,
        reviewRoutes: h.reviewRoutes,
        reviewThreads: h.reviewThreads,
        knownAgents: [],
        adapterSecret: "g10-secret",
        liveWaiters: h.liveWaiters,
        resumeAgent: async () => { acpDispatchCalls += 1; },
      };
      await runContinuationTick(spyBridge);
      await runContinuationTick(spyBridge);
      assert.equal(acpDispatchCalls, 0, "Item 2: ZERO ACP dispatches before owner disposition");

      for (const t of targets) {
        const { sessionId: sid, c1, c2 } = seededSessions[t.label]!;
        assert.equal(h.continuationManager.claim("rogue-claim", { id: c1 }), null, `Item 2: generic claim blocks ${t.label} conflict`);
        const out1 = h.dispatchOutbox.listByAggregate(c1)[0];
        const out2 = h.dispatchOutbox.listByAggregate(c2)[0];
        assert.equal(out1?.status, "suspended", `Item 2: pending ${t.label} outbox row is suspended, never completed`);
        assert.equal(out2?.status, "suspended", `Item 2: claimed ${t.label} outbox row is suspended, never completed`);
        assert.ok(
          h.eventStore.getEventsForSession(sid).some((e) => e.type === "continuation.migration_conflict_blocked"),
          `Item 2: durable quarantine alert emitted for ${t.label}`,
        );
      }

      // Inspect via list_migration_conflicts and resolve ACP conflict with keep_one!
      const acpInfo = seededSessions.acp!;
      const listed = await reviewer.call("list_migration_conflicts", { workSessionId: acpInfo.sessionId });
      assert.equal(listed.isError, undefined);
      const grp = (listed.structuredContent?.groups as Array<Record<string, unknown>>)[0]!;
      const fingerprint = String(grp.groupFingerprint);
      assert.equal(grp.unresolvedCount, 2);

      // Stale fingerprint MUST be refused!
      const badFp = await reviewer.call("owner_reconcile_migration_conflict", {
        workSessionId: acpInfo.sessionId,
        reviewId: acpInfo.reviewId,
        expectedGroupFingerprint: "00000000000000000000000000000000",
        disposition: "keep_one",
        winnerContinuationId: acpInfo.c1,
        evidenceRefs: ["audit:1"],
        reason: "Stale fingerprint test",
        clientMutationId: "mut-cmc-stale",
      });
      assert.equal(badFp.isError, true, "Item 2: stale conflict group fingerprint refused");

      // Valid disposition keep_one preserves BOTH historical IDs, restores ONLY c1, settles c2!
      const reconciled = await reviewer.call("owner_reconcile_migration_conflict", {
        workSessionId: acpInfo.sessionId,
        reviewId: acpInfo.reviewId,
        expectedGroupFingerprint: fingerprint,
        disposition: "keep_one",
        winnerContinuationId: acpInfo.c1,
        evidenceRefs: ["receipt:acp-verified-1"],
        reason: "Verified c1 is the canonical active correction",
        clientMutationId: "mut-cmc-acp-1",
      });
      assert.equal(reconciled.isError, undefined, `reconcile failed: ${JSON.stringify(reconciled)}`);
      assert.deepEqual(reconciled.structuredContent?.preservedContinuationIds, [acpInfo.c1, acpInfo.c2]);
      assert.equal(h.continuationManager.get(acpInfo.c2)?.status, "superseded", "losing continuation superseded without deletion");
      assert.equal(h.continuationManager.get(acpInfo.c1)?.migrationConflictGroup, undefined, "winner cleared for dispatch");

      // Now run continuation tick -> EXACTLY 1 dispatch (for c1), and c2 NEVER resurrects!
      await runContinuationTick(spyBridge);
      assert.equal(acpDispatchCalls, 1, "Item 2: exactly 1 dispatch occurs after disposition");
      await runContinuationTick(spyBridge);
      assert.equal(acpDispatchCalls, 1, "Item 2: losing row never resurrects on subsequent ticks");

      // Storage error fail-closed check: dropping table on a >= 165 DB throws instead of returning false!
      const failDb = openDatabase(mkdtempSync(join(tmpdir(), "kontrol-cmc-fail-")));
      try {
        failDb.sqlite.exec("drop table continuation_migration_conflicts");
        assert.throws(
          () => isMigrationConflictBlocked(failDb, { sessionId: "any" }),
          /continuation_migration_conflicts/,
          "Item 2: storage error on v165+ DB MUST fail closed instead of returning false",
        );
      } finally {
        failDb.close();
      }

      // Close out remaining seeded conflict groups via authorized_closure so workspace stays clean
      for (const label of ["peer", "part", "mcp"] as const) {
        const info = seededSessions[label]!;
        const lg = await reviewer.call("list_migration_conflicts", { workSessionId: info.sessionId });
        const fp = String((lg.structuredContent?.groups as Array<Record<string, unknown>>)[0]!.groupFingerprint);
        const closed = await reviewer.call("owner_reconcile_migration_conflict", {
          workSessionId: info.sessionId,
          reviewId: info.reviewId,
          expectedGroupFingerprint: fp,
          disposition: "authorized_closure",
          evidenceRefs: [`closure:${label}`],
          reason: "Cleanup seeded test conflict",
          clientMutationId: `mut-cmc-close-${label}`,
        });
        assert.equal(closed.isError, undefined);
      }
      } finally {
        await new Promise<void>((resolve) => probeServer.close(() => resolve()));
      }
    }

    // ── Part B (Item 3): Drafting exclusion from live projections, startup recovery
    //    (compensate reserved vs resume verified activated), & in-place route tamper refusal ──
    {
      const unrelatedDraft = h.workSessions.create({
        workspaceSessionId: workspaceId,
        submittedBy: "unrelated-draft",
        initialStatus: "drafting",
        completionPolicy: "agent_completion",
        workflowMode: "direct",
      });
      const abandonedDraft = h.workSessions.create({
        workspaceSessionId: workspaceId,
        submittedBy: "abandoned-admission",
        initialStatus: "drafting",
        completionPolicy: "reviewer_approval_required",
        workflowMode: "kontrol_enforced",
        requiredReviewTarget: "webui",
      });
      const origAbandoned = createMcpOriginStore(h.db).createOrigin({
        workspaceSessionId: workspaceId,
        workSessionId: abandonedDraft.id,
        authenticatedPrincipalId: "agent-g10-a",
      });
      const resStore = createAdmissionReservationStore(h.db);
      const resReserved = resStore.createReservation({
        workspaceSessionId: workspaceId,
        workSessionId: abandonedDraft.id,
        originId: origAbandoned.origin.id,
        ownerPrincipalId: "agent-g10-a",
        clientMutationId: "mut-adm-crash-1",
        requestDigest: "digest-1",
        // Simulate an abandoned reservation whose owner lease has already expired (K166-02).
        leaseMs: 1_000,
        nowMs: Date.now() - 10_000,
        plannedRoute: {
          reviewTarget: "webui",
          deliveryTransport: "native_cdp",
          webuiProvider: "chatgpt",
          ownerPrincipalId: "rev-g10",
        },
      });

      // Drafting rows MUST NOT appear in live/active/surface projections!
      const liveIds = h.workSessions.listLiveWorkSessions(workspaceId).map((s) => s.id);
      assert.equal(liveIds.includes(abandonedDraft.id), false, "Item 3: drafting admission excluded from listLiveWorkSessions");
      const surfaceIds = h.workSessions.getWorkspaceSessionSurface(workspaceId, 50, "live").map((s) => s.sessionId);
      assert.equal(surfaceIds.includes(abandonedDraft.id), false, "Item 3: drafting admission excluded from live workspace surface");

      // Startup recovery compensates the abandoned admission reservation WITHOUT touching unrelatedDraft!
      const rec = recoverAbandonedAdmissionReservations({
        db: h.db,
        reviewRoutes: h.reviewRoutes,
        reviewThreads: h.reviewThreads,
        eventStore: h.eventStore,
      });
      assert.equal(rec.compensated, 1, "Item 3: abandoned admission reservation compensated");
      assert.equal(h.workSessions.get(abandonedDraft.id)?.status, "failed", "abandoned drafting session marked failed");
      assert.equal(createMcpOriginStore(h.db).getOrigin(origAbandoned.origin.id)?.status, "revoked", "unused origin revoked");
      assert.equal(resStore.get(resReserved.id)?.stage, "compensated");
      assert.equal(h.workSessions.get(unrelatedDraft.id)?.status, "drafting", "Item 3: unrelated non-reservation drafting session preserved untouched");

      // Strict finalization plan check rejects unauthorized in-place transport/provider change!
      const tamperCheck = validateLiveRouteAgainstPlannedContract({
        plan: normalizePlannedAdmissionRouteContract({
          reviewTarget: "webui",
          deliveryTransport: "native_cdp",
          webuiProvider: "chatgpt",
          ownerPrincipalId: "rev-g10",
        }),
        liveRoute: {
          id: "route-tampered",
          workSessionId: abandonedDraft.id,
          purpose: "review_loop",
          status: "active",
          mode: "isolated_review",
          deliveryTransport: "mcp_app", // tampered!
          webuiProvider: "chatgpt",
          ownerPrincipalId: "rev-g10",
          ownerContextId: "owner-ctx-g10",
          routeEpoch: 1,
          revision: 1,
          maxReviewRounds: 3,
          admittedReviewRounds: 0,
          completedReviewRounds: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } as any,
      });
      assert.equal(tamperCheck.ok, false, "Item 3: unauthorized in-place route transport mutation rejected at finalization");
    }

    // ── Part C (Item 4 + Item 5 + Item 6): Parked transfer intent (stable transferId across
    //    waiter + restart), writer freeze, allowlist receipt canary with clientMutationId,
    //    replace_instance exchange-only, capped origin_recovery profile, truthful wake telemetry ──
    {
      const s = await clientA.call("start_work_session", {
        workspaceId,
        task: "Gate 10 parked transfer & canary test",
        reviewTarget: "native_reviewer",
        clientMutationId: "mut-g10-start-1",
      });
      assert.equal(s.isError, undefined);
      const sessionId = String(s.structuredContent?.sessionId);
      const originAId = String(s.structuredContent?.originId);
      const tokenA = String((s._meta as { hostOriginCredential?: { resumeToken?: string } })?.hostOriginCredential?.resumeToken);

      writeFileSync(join(h.wsDir, "g10.txt"), "v1\n", "utf8");
      const sub1 = await clientA.call("submit_for_review", {
        sessionId,
        originId: originAId,
        implementationReport: validImplementationReport("Gate 10 v1.", "g10.txt"),
      });
      assert.equal(sub1.isError, undefined);

      // Item 5: Create transfer invitation WITH clientMutationId & verify replay + ZERO secret in receipts!
      const inv1 = await reviewer.call("create_origin_transfer_invitation", {
        workSessionId: sessionId,
        expectedSourceGeneration: 1,
        reason: "Gate 10 transfer",
        clientMutationId: "mut-g10-inv-1",
      });
      assert.equal(inv1.isError, undefined);
      const invitationId = String(inv1.structuredContent?.invitationId);
      const invitationToken = String((inv1._meta as { hostTransferInvitation?: { invitationToken?: string } })?.hostTransferInvitation?.invitationToken);
      assert.ok(invitationToken.startsWith("ktrf_"));

      // Replay with same clientMutationId -> same invitationId, NO duplicate row, NO secret in replay or receipt!
      const invReplay = await reviewer.call("create_origin_transfer_invitation", {
        workSessionId: sessionId,
        expectedSourceGeneration: 1,
        reason: "Gate 10 transfer",
        clientMutationId: "mut-g10-inv-1",
      });
      assert.equal(invReplay.structuredContent?.invitationId, invitationId, "Item 5: idempotent replay returns same invitationId");
      assert.equal(JSON.stringify(invReplay).includes(invitationToken), false, "Item 5: replayed receipt NEVER echoes plaintext invitationToken");

      // Item 5: Connect capped client B via scoped `origin_recovery` profile (9 tools << 55) and accept invitation!
      const cappedClientB = await h.connectMcp({
        authenticatedRole: "client",
        authenticatedPrincipalId: "agent-g10-b",
        authSource: "oauth",
        effectiveMcpProfile: "origin_recovery",
        mcpSessionId: "g10-capped-b",
      });
      const cappedTools = (await cappedClientB.client.listTools()).tools.map((t) => t.name);
      assert.ok(cappedTools.length <= 12, `Item 5: origin_recovery profile is tiny (${cappedTools.length} tools << 55)`);
      assert.equal(
        qualifyCatalogWorkflowProfiles(cappedTools, ["origin_transfer_recovery"]).profiles.origin_transfer_recovery.qualified,
        true,
        "Item 5: capped origin_recovery profile qualifies for origin_transfer_recovery",
      );

      const acceptedB = await cappedClientB.call("accept_origin_transfer_invitation", {
        invitationId,
        invitationToken,
        clientMutationId: "mut-g10-acc-1",
      });
      assert.equal(acceptedB.isError, undefined, `capped accept failed: ${JSON.stringify(acceptedB)}`);
      const originBId = String(acceptedB.structuredContent?.originId);
      const tokenB = String((acceptedB._meta as { hostOriginCredential?: { resumeToken?: string } })?.hostOriginCredential?.resumeToken);

      // Item 4: Park Client A as a live waiter, attempt transfer -> parks with stable transferId & freezes A's writes!
      const waitA = clientA.call("await_review_feedback", { sessionId, originId: originAId, timeoutMs: 2_000 });
      await new Promise((r) => setTimeout(r, 40));
      const parked1 = await reviewer.call("provide_review_feedback", {
        sessionId,
        submissionId: String(sub1.structuredContent?.submissionId),
        diffSha256: String(sub1.structuredContent?.diffSha256),
        reviewEpoch: 1,
        verdict: "changes_requested",
        comments: "Transferring to B",
        handoff: {
          invitationId,
          toOriginId: originBId,
          expectedSourceGeneration: 1,
          expectedDestinationGeneration: 1,
          reason: "Gate 10 transfer",
        },
        clientMutationId: "mut-g10-tr-1",
      });
      assert.equal(parked1.isError, true);
      const parkedText = String(parked1.content?.[0]?.text ?? "");
      const m = parkedText.match(/transferId=(tr_[0-9a-f-]+)/);
      assert.ok(m, `Item 4: parked transfer returns durable transferId (got: ${parkedText})`);
      const stableTransferId = m[1]!;

      // Waiter A wakes with `transferred`, AND Client A's workspace writes are IMMEDIATELY frozen while quiescing!
      const waitARes = await waitA;
      assert.equal(waitARes.structuredContent?.status, "transferred", "Item 4: parked transfer signals live waiter A");
      const frozenWriteA = await clientA.call("write", { workspaceId, path: "g10.txt", content: "late write during quiesce\n" });
      assert.equal(frozenWriteA.isError, true, "Item 4: source origin A writes frozen immediately on quiescing_source intent");

      // Retry transfer now that waiter A exited -> commits with the EXACT SAME stableTransferId!
      const committedTr = await reviewer.call("provide_review_feedback", {
        sessionId,
        submissionId: String(sub1.structuredContent?.submissionId),
        diffSha256: String(sub1.structuredContent?.diffSha256),
        reviewEpoch: 1,
        verdict: "changes_requested",
        comments: "Transferring to B",
        handoff: {
          invitationId,
          toOriginId: originBId,
          expectedSourceGeneration: 1,
          expectedDestinationGeneration: 1,
          reason: "Gate 10 transfer",
        },
        clientMutationId: "mut-g10-tr-2",
      });
      assert.equal(committedTr.isError, undefined, `committed transfer failed: ${JSON.stringify(committedTr)}`);
      assert.equal((committedTr.structuredContent?.handoff as { transferId?: string })?.transferId, stableTransferId, "Item 4: retry commits the EXACT same transferId");

      // Verify committed_transfer_id persisted on origin_transfer_invitations!
      const invDbRow = h.db.sqlite.prepare("select status, committed_transfer_id as tid from origin_transfer_invitations where id = ?").get(invitationId) as { status: string; tid: string };
      assert.equal(invDbRow.status, "committed");
      assert.equal(invDbRow.tid, stableTransferId, "Item 4: committed_transfer_id persisted on invitation");

      // Item 6: Waiter presence alone MUST NOT increment wake_attempts on origin_return_inbox!
      const deliveryIdB = String(committedTr.structuredContent?.originDeliveryId);
      const fakeWaiter = h.liveWaiters.add(sessionId);
      try {
        await runContinuationTick({
          db: h.db, workspaces: h.workspaces, reviewCheckpoints: h.checkpoints, workSessions: h.workSessions,
          agentRegistry: h.agentRegistry, eventStore: h.eventStore, continuationManager: h.continuationManager,
          dispatchOutbox: h.dispatchOutbox, reviewWorkflow: h.reviewWorkflow, reviewRoutes: h.reviewRoutes,
          reviewThreads: h.reviewThreads, knownAgents: [], adapterSecret: "g10", liveWaiters: h.liveWaiters,
        });
      } finally {
        h.liveWaiters.remove(sessionId, fakeWaiter);
      }
      const inboxItemB = createOriginReturnInboxStore(h.db).get(deliveryIdB)!;
      assert.equal(inboxItemB.wakeAttempts, 0, "Item 6: live waiter presence NEVER fabricates a verified wake attempt");

      // Item 5: rebind_client_origin with mode='replace_instance' returns ONLY exchange (NO resumeToken!) & ZERO secrets in receipts!
      const rebindReplace = await reviewer.call("rebind_client_origin", {
        workSessionId: sessionId,
        originId: originBId,
        expectedGeneration: 1,
        mode: "replace_instance",
        reason: "Replace host instance",
        clientMutationId: "mut-g10-rebind-1",
      });
      assert.equal(rebindReplace.isError, undefined);
      const rebindMeta = rebindReplace._meta as { hostOriginCredential?: { resumeToken?: string; exchangeToken?: string }; hostCredentialExchange?: { exchangeToken?: string } };
      assert.equal(rebindMeta?.hostOriginCredential?.resumeToken, undefined, "Item 5: replace_instance MUST NOT emit a duplicate live resumeToken alongside the exchange");
      const exchangeToken = String(rebindMeta?.hostCredentialExchange?.exchangeToken);
      assert.ok(exchangeToken.startsWith("kxch_"));

      // Synthetic canary sweep across EVERY table in SQLite (including client_mutation_receipts!)
      const allSecrets = [tokenA, tokenB, invitationToken, exchangeToken];
      const allTables = (h.db.sqlite.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").all() as Array<{ name: string }>).map((r) => r.name);
      for (const tbl of allTables) {
        const dumped = JSON.stringify(h.db.sqlite.prepare(`select * from "${tbl}"`).all());
        for (const sec of allSecrets) {
          assert.equal(dumped.includes(sec), false, `Item 5 canary: plaintext secret leaked into table ${tbl}!`);
        }
      }

      // Capped client B redeems exchange on origin_recovery profile and claims transfer packet!
      const redeemedB = await cappedClientB.call("redeem_origin_credential", {
        exchangeId: String(rebindReplace.structuredContent?.exchangeId),
        exchangeToken,
        clientMutationId: "mut-g10-redeem-1",
      });
      assert.equal(redeemedB.isError, undefined);
      const freshTokenB = String((redeemedB._meta as { hostOriginCredential?: { resumeToken?: string } })?.hostOriginCredential?.resumeToken);
      const claimB = await cappedClientB.call("claim_review_work", {
        deliveryId: deliveryIdB,
        originId: originBId,
        originResumeToken: freshTokenB,
      });
      assert.equal(claimB.isError, undefined);
      assert.ok(claimB.structuredContent?.contextTransferSha256, "Item 4: B receives exact contextTransferSha256 on claim");

      // Overlapping reviewed sessions ambiguity refusal (Item 4):
      const secondSess = await clientB.call("start_work_session", {
        workspaceId,
        task: "Second overlapping reviewed session on same workspace",
        reviewTarget: "native_reviewer",
      });
      assert.equal(secondSess.isError, undefined);
      const thirdClient = await h.connectMcp({
        authenticatedRole: "client",
        authenticatedPrincipalId: "agent-g10-c",
        authSource: "oauth",
        mcpSessionId: "g10-client-c",
      });
      const wsOpenC = await thirdClient.call("open_workspace", { path: h.wsDir });
      const ambigWrite = await thirdClient.call("write", {
        workspaceId: String(wsOpenC.structuredContent?.workspaceId),
        path: "g10.txt",
        content: "ambiguous writer\n",
      });
      assert.equal(ambigWrite.isError, true, "Item 4: overlapping reviewed sessions refuse unbound workspace writes");
      await Promise.all([cappedClientB.close(), thirdClient.close()]);
    }
  } finally {
    await h.close();
  }
}

async function testGate11SourceAuditP1P2P3() {
  const h = createHarness();
  try {
    const reviewer = await h.connectMcp({
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "rev-g11",
      authSource: "tunnel_reviewer",
      trustedOwnerContextId: "owner-ctx-g11",
      reviewerContextId: "rev-ctx-g11",
      reviewerContextScope: "scoped",
      globalRecoveryCapability: true,
      mcpSessionId: "g11-reviewer",
    });
    const clientA = await h.connectMcp({
      authenticatedRole: "client",
      authenticatedPrincipalId: "agent-g11-a",
      authSource: "oauth",
      mcpSessionId: "g11-client-a",
    });
    const wsOpen = await clientA.call("open_workspace", { path: h.wsDir });
    const workspaceId = String(wsOpen.structuredContent?.workspaceId);

    // ── P1-1: Every single planned route & thread field is enforced strictly ──
    {
      const basePlan = normalizePlannedAdmissionRouteContract({
        reviewTarget: "webui",
        presetId: null,
        presetRevision: null,
        deliveryTransport: "native_cdp",
        webuiProvider: "chatgpt",
        webuiProjectBindingId: "bind_123",
        webuiProjectBindingRevision: 2,
        browserProfileId: "prof_123",
        conversationMode: "persistent_conversation",
        settlementMode: "reviewer_only",
        maxReviewRounds: 4,
        ownerPrincipalId: "rev-g11",
        ownerContextId: "owner-ctx-g11",
        expectedReturnPathPrincipalId: "ret-1",
        expectedConnectorIdentity: "conn-1",
        requiredActivationMode: "native_cdp_verified",
        expectedRouteId: "route_123",
        expectedRouteEpoch: 1,
        reviewThreadId: "thread_123",
      });
      const baseRoute: any = {
        id: "route_123",
        workSessionId: "wsess_base",
        purpose: "review_loop",
        status: "active",
        deliveryTransport: "native_cdp",
        webuiProvider: "chatgpt",
        webuiProjectBindingId: "bind_123",
        webuiProjectBindingRevision: 2,
        browserProfileId: "prof_123",
        mode: "persistent_conversation",
        settlementMode: "reviewer_only",
        maxReviewRounds: 4,
        ownerPrincipalId: "rev-g11",
        ownerContextId: "owner-ctx-g11",
        expectedReturnPathPrincipalId: "ret-1",
        expectedConnectorIdentity: "conn-1",
        requiredActivationMode: "native_cdp_verified",
        routeEpoch: 1,
        revision: 1,
        admittedReviewRounds: 0,
        completedReviewRounds: 0,
      };
      const baseThread: any = {
        id: "thread_123",
        routeId: "route_123",
        routeEpoch: 1,
        status: "active",
        reviewerPrincipalId: "webui-reviewer",
      };
      assert.equal(validateLiveRouteAgainstPlannedContract({ plan: basePlan, liveRoute: baseRoute, liveThread: baseThread }).ok, true, "P1-1: exact matching plan + route + thread passes");

      // Test removing or altering EVERY single field independently!
      const routeMutations: Array<[string, Record<string, unknown>]> = [
        ["missing webuiProvider", { webuiProvider: undefined }],
        ["altered webuiProvider", { webuiProvider: "gemini" }],
        ["missing webuiProjectBindingId", { webuiProjectBindingId: undefined }],
        ["altered webuiProjectBindingId", { webuiProjectBindingId: "bind_other" }],
        ["missing webuiProjectBindingRevision", { webuiProjectBindingRevision: undefined }],
        ["altered webuiProjectBindingRevision", { webuiProjectBindingRevision: 99 }],
        ["missing browserProfileId", { browserProfileId: undefined }],
        ["altered browserProfileId", { browserProfileId: "prof_other" }],
        ["altered mode", { mode: "isolated_review" }],
        ["missing settlementMode", { settlementMode: undefined }],
        ["altered settlementMode", { settlementMode: "delivery_scoped_client" }],
        ["missing maxReviewRounds", { maxReviewRounds: undefined }],
        ["altered maxReviewRounds", { maxReviewRounds: 1 }],
        ["altered ownerPrincipalId", { ownerPrincipalId: "other-owner" }],
        ["missing ownerContextId", { ownerContextId: undefined }],
        ["altered ownerContextId", { ownerContextId: "other-ctx" }],
        ["missing expectedReturnPathPrincipalId", { expectedReturnPathPrincipalId: undefined }],
        ["missing expectedConnectorIdentity", { expectedConnectorIdentity: undefined }],
        ["missing requiredActivationMode", { requiredActivationMode: undefined }],
        ["altered route id", { id: "route_other" }],
        ["altered routeEpoch", { routeEpoch: 2 }],
        ["paused status", { status: "paused" }],
        ["supervisor purpose", { purpose: "supervisor_transport" }],
      ];
      for (const [label, patch] of routeMutations) {
        const res = validateLiveRouteAgainstPlannedContract({
          plan: basePlan,
          liveRoute: { ...baseRoute, ...patch },
          liveThread: baseThread,
        });
        assert.equal(res.ok, false, `P1-1: ${label} MUST fail validation`);
      }

      // Thread requirements: missing thread fails for native_cdp & mcp_app, allowed for manual!
      assert.equal(validateLiveRouteAgainstPlannedContract({ plan: basePlan, liveRoute: baseRoute, liveThread: undefined }).ok, false, "P1-1: missing thread rejected for native_cdp");
      assert.equal(validateLiveRouteAgainstPlannedContract({ plan: basePlan, liveRoute: baseRoute, liveThread: { ...baseThread, reviewerPrincipalId: undefined } }).ok, false, "P1-1: missing thread reviewerPrincipalId rejected");
      assert.equal(validateLiveRouteAgainstPlannedContract({ plan: basePlan, liveRoute: baseRoute, liveThread: { ...baseThread, reviewerPrincipalId: "rev-g11" } }).ok, false, "P1-1: wrong thread reviewerPrincipalId rejected for native_cdp");
      assert.equal(validateLiveRouteAgainstPlannedContract({ plan: basePlan, liveRoute: baseRoute, liveThread: { ...baseThread, id: "thread_other" } }).ok, false, "P1-1: replaced thread ID rejected");
      assert.equal(validateLiveRouteAgainstPlannedContract({ plan: basePlan, liveRoute: baseRoute, liveThread: { ...baseThread, status: "closed" } }).ok, false, "P1-1: closed thread rejected");

      const manualPlan = normalizePlannedAdmissionRouteContract({
        reviewTarget: "native_reviewer",
        deliveryTransport: "manual",
        conversationMode: "persistent_conversation",
        settlementMode: "reviewer_only",
        maxReviewRounds: 3,
        ownerPrincipalId: "rev-g11",
      });
      assert.equal(
        validateLiveRouteAgainstPlannedContract({
          plan: manualPlan,
          liveRoute: {
            ...baseRoute,
            deliveryTransport: "manual",
            webuiProvider: undefined,
            webuiProjectBindingId: undefined,
            webuiProjectBindingRevision: undefined,
            browserProfileId: undefined,
            ownerContextId: undefined,
            expectedReturnPathPrincipalId: undefined,
            expectedConnectorIdentity: undefined,
            requiredActivationMode: undefined,
            maxReviewRounds: 3,
          },
          liveThread: undefined,
        }).ok,
        true,
        "P1-1: manual transport permits threadless route when all explicit fields match",
      );
      const mcpAppPlan = normalizePlannedAdmissionRouteContract({
        reviewTarget: "native_reviewer",
        deliveryTransport: "mcp_app",
        ownerPrincipalId: "rev-g11",
      });
      assert.equal(
        validateLiveRouteAgainstPlannedContract({
          plan: mcpAppPlan,
          liveRoute: { ...baseRoute, deliveryTransport: "mcp_app", webuiProvider: undefined, webuiProjectBindingId: undefined, webuiProjectBindingRevision: undefined, browserProfileId: undefined, ownerContextId: undefined, expectedReturnPathPrincipalId: undefined, expectedConnectorIdentity: undefined, requiredActivationMode: undefined, mode: undefined, settlementMode: undefined, maxReviewRounds: undefined },
          liveThread: undefined,
        }).ok,
        false,
        "P1-1: mcp_app transport MUST reject missing reviewer thread",
      );
    }

    // ── P1-2: Corrupt, incomplete, unsupported, mismatched-owner, and tampered plans NEVER resume ──
    {
      const corruptCases: Array<[string, string]> = [
        ["corrupt JSON", "{not-json"],
        ["missing fields", JSON.stringify({ schemaVersion: 1, reviewTarget: "webui" })],
        ["unsupported transport", JSON.stringify({ ...normalizePlannedAdmissionRouteContract({ reviewTarget: "webui", deliveryTransport: "native_cdp", ownerPrincipalId: "owner-1" }), deliveryTransport: "magic_bus" })],
        ["owner mismatch", JSON.stringify(normalizePlannedAdmissionRouteContract({ reviewTarget: "webui", deliveryTransport: "native_cdp", ownerPrincipalId: "attacker" }))],
        ["tampered digest", JSON.stringify({ ...normalizePlannedAdmissionRouteContract({ reviewTarget: "webui", deliveryTransport: "native_cdp", ownerPrincipalId: "owner-1" }), maxReviewRounds: 99 })],
      ];
      for (const [label, raw] of corruptCases) {
        assert.equal(parseAndValidatePlannedRoute(raw, "owner-1").ok, false, `P1-2: ${label} rejected`);
      }

      // Positive control: a client-owned reservation delegating route ownership
      // through a non-preset plan MUST fail closed at finalization/recovery.
      const unbackedDelegation = normalizePlannedAdmissionRouteContract({
        reviewTarget: "webui",
        deliveryTransport: "native_cdp",
        reservationOwnerPrincipalId: "agent-g11-a",
        ownerPrincipalId: "rev-g11",
      });
      assert.equal(
        validateLiveRouteAgainstPlannedContract({
          plan: unbackedDelegation,
          liveRoute: {
            id: "route_deleg",
            workSessionId: "wsess_deleg",
            purpose: "review_loop",
            status: "active",
            deliveryTransport: "native_cdp",
            ownerPrincipalId: "rev-g11",
            routeEpoch: 1,
            revision: 1,
            admittedReviewRounds: 0,
            completedReviewRounds: 0,
          } as any,
          liveThread: {
            id: "thr_deleg",
            routeId: "route_deleg",
            routeEpoch: 1,
            status: "active",
            reviewerPrincipalId: "webui-reviewer",
          } as any,
        }).ok,
        false,
        "P1-2: cross-owner route without active workspace preset rejected",
      );

      const sess = h.workSessions.create({
        workspaceSessionId: workspaceId,
        submittedBy: "corrupt-res-test",
        initialStatus: "drafting",
        completionPolicy: "reviewer_approval_required",
        workflowMode: "kontrol_enforced",
        requiredReviewTarget: "webui",
      });
      const route = h.reviewRoutes.configure({
        workSessionId: sess.id,
        ownerPrincipalId: "rev-g11",
        ownerContextId: "owner-ctx-g11",
        purpose: "review_loop",
        mode: "persistent_session_thread",
        enabled: true,
        deliveryTransport: "native_cdp",
        webuiProvider: "chatgpt",
        browserProfileId: "prof-g11",
        maxReviewRounds: 3,
      });
      const orig = createMcpOriginStore(h.db).createOrigin({ workspaceSessionId: workspaceId, workSessionId: sess.id, authenticatedPrincipalId: "agent-g11-a" });
      const resStore = createAdmissionReservationStore(h.db);
      const corruptNowMs = Date.now() - 10_000;
      const res = resStore.createReservation({
        workspaceSessionId: workspaceId,
        workSessionId: sess.id,
        originId: orig.origin.id,
        ownerPrincipalId: "rev-g11",
        requestDigest: "d-corrupt",
        // Expired owner lease so startup recovery is legally allowed to claim it (K166-02).
        leaseMs: 1_000,
        nowMs: corruptNowMs,
        plannedRoute: { reviewTarget: "webui", deliveryTransport: "native_cdp", webuiProvider: "chatgpt", browserProfileId: "prof-g11", ownerPrincipalId: "rev-g11", ownerContextId: "owner-ctx-g11" },
      });
      const rc = resStore.transitionReservation({ id: res.id, expectedStage: "reserved", expectedRevision: res.revision, expectedLeaseToken: res.leaseToken!, nextStage: "route_created", updates: { routeId: route.id }, nowMs: corruptNowMs });
      assert.equal(rc.ok, true);
      const act = resStore.transitionReservation({ id: res.id, expectedStage: "route_created", expectedRevision: rc.ok ? rc.reservation.revision : 0, expectedLeaseToken: res.leaseToken!, nextStage: "activated", updates: { routeId: route.id }, nowMs: corruptNowMs });
      assert.equal(act.ok, true);
      // Corrupt persisted JSON directly in SQLite!
      h.db.sqlite.prepare("update work_session_admission_reservations set planned_route_json = '{corrupt' where id = ?").run(res.id);

      const rec = recoverAbandonedAdmissionReservations({ db: h.db, reviewRoutes: h.reviewRoutes, reviewThreads: h.reviewThreads, eventStore: h.eventStore });
      assert.equal(rec.resumed, 0, "P1-2: corrupt activated reservation MUST NEVER resume");
      assert.equal(rec.compensated, 1, "P1-2: corrupt activated reservation compensated instead");
      assert.equal(h.workSessions.get(sess.id)?.status, "failed");
      assert.equal(h.reviewRoutes.getRouteBySession(sess.id)?.status, "closed", "P1-2: provisional route closed");
    }

    // ── P1-3: Cleanup failure rolls back atomically -> cleanup_pending -> retried cleanly ──
    {
      const sess = h.workSessions.create({
        workspaceSessionId: workspaceId,
        submittedBy: "cleanup-fail-test",
        initialStatus: "drafting",
        completionPolicy: "reviewer_approval_required",
        workflowMode: "kontrol_enforced",
        requiredReviewTarget: "webui",
      });
      const route = h.reviewRoutes.configure({
        workSessionId: sess.id,
        ownerPrincipalId: "rev-g11",
        ownerContextId: "owner-ctx-g11",
        purpose: "review_loop",
        mode: "persistent_session_thread",
        enabled: true,
        deliveryTransport: "native_cdp",
        webuiProvider: "chatgpt",
        browserProfileId: "prof-g11-c",
        maxReviewRounds: 3,
      });
      const resStore = createAdmissionReservationStore(h.db);
      const res = resStore.createReservation({
        workspaceSessionId: workspaceId,
        workSessionId: sess.id,
        ownerPrincipalId: "rev-g11",
        requestDigest: "d-cleanup",
        plannedRoute: { reviewTarget: "webui", deliveryTransport: "native_cdp", ownerPrincipalId: "rev-g11" },
      });

      const failedComp = compensateAdmissionReservation({
        db: h.db,
        reservationId: res.id,
        workSessionId: sess.id,
        expectedRevision: res.revision,
        expectedLeaseToken: res.leaseToken!,
        reason: "injected failure",
        eventStore: h.eventStore,
        beforeAuthorityClose: () => { throw new Error("simulated SQLite failure during closeReviewAuthority"); },
      });
      assert.equal(failedComp.kind, "cleanup_pending");
      assert.equal(resStore.get(res.id)?.stage, "cleanup_pending", "P1-3: failed cleanup marks cleanup_pending, NEVER compensated");
      assert.equal(h.workSessions.get(sess.id)?.status, "drafting", "P1-3: drafting transition rolled back on cleanup failure");
      assert.equal(h.reviewRoutes.getRouteBySession(sess.id)?.status, "active", "P1-3: route still visibly active until retry succeeds");

      // Advance past retry backoff so startup recovery retries cleanup_pending cleanly!
      h.db.sqlite.prepare("update work_session_admission_reservations set next_retry_at = ? where id = ?").run(new Date(Date.now() - 10_000).toISOString(), res.id);
      const retried = recoverAbandonedAdmissionReservations({ db: h.db, reviewRoutes: h.reviewRoutes, reviewThreads: h.reviewThreads, eventStore: h.eventStore });
      assert.equal(retried.compensated, 1, "P1-3: startup recovery retries cleanup_pending");
      assert.equal(resStore.get(res.id)?.stage, "compensated");
      assert.equal(h.workSessions.get(sess.id)?.status, "failed");
      assert.equal(h.reviewRoutes.getRouteBySession(sess.id)?.status, "closed", "P1-3: route closed after retry");
      assert.equal(h.reviewRoutes.getRouteBySession(sess.id)?.id, route.id);

      // Idempotence check
      const retriedAgain = recoverAbandonedAdmissionReservations({ db: h.db, reviewRoutes: h.reviewRoutes, reviewThreads: h.reviewThreads, eventStore: h.eventStore });
      assert.equal(retriedAgain.compensated + retriedAgain.resumed + retriedAgain.cleanupPending, 0);
    }

    // ── P1-4: Missing table + unreadable/empty schema ledger FAILS CLOSED ──
    {
      const tmpState = mkdtempSync(join(tmpdir(), "kontrol-schema-unknown-"));
      const badDb = openDatabase(tmpState);
      try {
        badDb.sqlite.exec("drop table continuation_migration_conflicts");
        badDb.sqlite.exec("drop table work_session_admission_reservations");
        badDb.sqlite.exec("drop table origin_transfer_intents");
        badDb.sqlite.exec("drop table kontrol_schema_migrations");
        assert.equal(resolveAppliedSchemaState(badDb, 165).kind, "unknown", "P1-4: missing ledger is unknown");
        assert.equal(shouldTolerateMissingTable(badDb, new Error("no such table: continuation_migration_conflicts"), "continuation_migration_conflicts", 165), false, "P1-4: unknown ledger NEVER tolerates missing table");
        assert.throws(() => isMigrationConflictBlocked(badDb, { sessionId: "x" }), /continuation_migration_conflicts/, "P1-4: conflict guard throws on unknown schema");
        assert.throws(() => closeReviewAuthorityForTerminalSession(badDb, "x"), /terminal_cleanup_schema_unknown/, "P1-4: terminal cleanup throws on unknown schema");

        // Positive control: explicitly known contiguous legacy ledger (< 165) IS tolerated
        // ONLY when no v165/v166 physical tables remain in sqlite_master!
        badDb.sqlite.exec("create table kontrol_schema_migrations (version integer primary key, name text, applied_at text)");
        const insMig = badDb.sqlite.prepare("insert into kontrol_schema_migrations values (?, ?, '2026-12-01T00:00:00Z')");
        for (const m of migrationChain.filter((entry) => entry.version <= 164)) {
          insMig.run(m.version, m.name);
        }
        // Leftover v165 tables (e.g. mcp_client_origins) MUST keep the ledger "unknown" (downgrade fence).
        assert.equal(resolveAppliedSchemaState(badDb, 165).kind, "unknown", "P1-4: v164 ledger with leftover v165 tables fails closed as unknown");
        for (const v165Tbl of ["mcp_client_origins", "origin_return_inbox", "submission_origin_links", "origin_credential_exchanges", "origin_transfer_invitations"]) {
          badDb.sqlite.exec(`drop table if exists ${v165Tbl}`);
        }
        assert.equal(resolveAppliedSchemaState(badDb, 165).kind, "known_legacy");
        assert.equal(isMigrationConflictBlocked(badDb, { sessionId: "x" }), false, "P1-4: known legacy <165 tolerates missing v165 table");
      } finally {
        badDb.close();
        rmSync(tmpState, { recursive: true, force: true });
      }
    }

    // ── P2: linked_replacement_verified rejects unrelated submission + atomic evidence persistence + aborted state ──
    {
      const sess = h.workSessions.create({
        workspaceSessionId: workspaceId,
        submittedBy: "p2-conflict",
        completionPolicy: "reviewer_approval_required",
        workflowMode: "kontrol_enforced",
      });
      const subUnrelatedId = "sub_unrelated_p2";
      h.db.sqlite.prepare(`
        insert into work_session_submissions (
          id, work_session_id, submission_number, diff, diff_sha256, snapshot_kind, snapshot_ref, review_epoch, message, status, created_at
        ) values (?, ?, 1, 'diff', ?, 'git', ?, 1, 'unrelated', 'pending', ?)
      `).run(subUnrelatedId, sess.id, "a".repeat(64), "b".repeat(40), new Date().toISOString());
      const nowIso = new Date().toISOString();
      for (const cid of ["p2_c1", "p2_c2"]) {
        h.db.sqlite.prepare(`
          insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, prompt_text, status, target_kind, migration_conflict_group, created_at)
          values (?, ?, 'fb_p2', ?, 1, 'changes_requested', 'fix', 'pending', 'legacy_unknown', 'dup:fb_p2', ?)
        `).run(cid, sess.id, `ev_${cid}`, nowIso);
        h.db.sqlite.prepare(`
          insert into continuation_migration_conflicts (id, review_id, continuation_id, session_id, original_status, has_outbox_ref, has_dispatch_attempt_ref, conflict_reason, disposition, preserved_row_json, created_at)
          values (?, 'fb_p2', ?, ?, 'pending', 0, 0, 'p2 dup', 'pending_owner_reconciliation', '{}', ?)
        `).run(`cmc_${cid}`, cid, sess.id, nowIso);
      }
      const grp = listMigrationConflictGroups(h.db, { workSessionId: sess.id })[0]!;
      const badLink = reconcileMigrationConflictGroup(h.db, {
        workSessionId: sess.id,
        reviewId: "fb_p2",
        expectedGroupFingerprint: grp.groupFingerprint,
        disposition: "linked_replacement_verified",
        verifiedSubmissionId: subUnrelatedId,
        evidenceRefs: ["ev:1"],
        reason: "try unrelated",
        actorPrincipalId: "rev-g11",
      });
      assert.equal(badLink.ok, false);
      assert.equal(badLink.code, "verified_submission_not_linked", "P2: unrelated submission rejected");

      const okClose = reconcileMigrationConflictGroup(h.db, {
        workSessionId: sess.id,
        reviewId: "fb_p2",
        expectedGroupFingerprint: grp.groupFingerprint,
        disposition: "authorized_closure",
        evidenceRefs: ["audit:p2-evidence"],
        reason: "atomic rationale",
        actorPrincipalId: "rev-g11",
      });
      assert.equal(okClose.ok, true);
      const resolvedRow = listMigrationConflictGroups(h.db, { workSessionId: sess.id, includeResolved: true })[0]!.rows[0]!;
      assert.equal(resolvedRow.dispositionReason, "atomic rationale", "P2: reason persisted atomically in conflict row");
      assert.deepEqual(resolvedRow.evidenceRefs, ["audit:p2-evidence"], "P2: evidenceRefs persisted atomically in conflict row");

      // Aborted transfer emits state='aborted' (never 'blocked')
      h.db.sqlite.prepare(`
        insert into origin_transfer_intents (
          id, work_session_id, source_submission_id, invitation_id, from_origin_id, from_origin_generation,
          to_origin_id, to_origin_generation, state, reason, outstanding_processes_json,
          context_transfer_packet_json, context_transfer_sha256, created_by_principal_id, created_at, updated_at
        ) values ('tr_abort_g11', ?, 'sub_x', 'inv_x', 'orig_a', 1, 'orig_b', 1, 'quiescing_source', 'r', '[]', '{}', ?, 'rev-g11', ?, ?)
      `).run(sess.id, "0".repeat(64), nowIso, nowIso);
      const aborted = await reviewer.call("abort_origin_transfer_intent", {
        workSessionId: sess.id,
        transferId: "tr_abort_g11",
        reason: "Changed mind",
        clientMutationId: "mut-abort-g11",
      });
      assert.equal(aborted.isError, undefined, JSON.stringify(aborted));
      assert.ok(
        h.eventStore.getEventsForSession(sess.id).some((e) => e.type === "session.handoff.state" && (e.payload as { state?: unknown }).state === "aborted"),
        "P2: abort_origin_transfer_intent emits state='aborted'",
      );
    }
  } finally {
    await h.close();
  }
}

await testConvertedReproductionProbe();
console.log("enforced-mcp-review-return: probe regression passed");
await testGate1AdmissionPolicyMatrix();
console.log("enforced-mcp-review-return: Gate 1 (admission parity matrix) passed");
await testGate2TwoRevisionRounds();
console.log("enforced-mcp-review-return: Gate 2 (two revision rounds + reject) passed");
await testGate3IdentityIsolation();
console.log("enforced-mcp-review-return: Gate 3 (identity isolation) passed");
await testGate4RecoveryAndCursorValidation();
console.log("enforced-mcp-review-return: Gate 4 (disconnect/restart recovery + cursors) passed");
await testGate5Enforcement();
console.log("enforced-mcp-review-return: Gate 5 (enforcement gates) passed");
await testGate6Concurrency100Reps();
console.log("enforced-mcp-review-return: Gate 6 (600 deterministic concurrency races) passed");
await testGate7CompatibilityAndOperatorVisibility();
console.log("enforced-mcp-review-return: Gate 7 (non-Git, transfer, rebind, wake, metrics, canary) passed");
await testGate8Schema164UpgradeMigration();
console.log("enforced-mcp-review-return: Gate 8 (schema-164 upgrade & quarantine) passed");
await testGate9CorrectiveReviewHardInvariants();
console.log("enforced-mcp-review-return: Gate 9 (corrective review A-G hard invariants) passed");
await testGate10CorrectiveReview95884e88();
console.log("enforced-mcp-review-return: Gate 10 (95884e88 items 1-6: universal quarantine, admission recovery, transfer intents, receipt canary, origin_recovery profile, truthful wake) passed");
await testGate11SourceAuditP1P2P3();
console.log("enforced-mcp-review-return: Gate 11 (source audit P1-1..4, P2 linked_replacement/evidence/aborted, P3) passed");
console.log("enforced-mcp-review-return.test.ts: ALL GATES PASSED");
