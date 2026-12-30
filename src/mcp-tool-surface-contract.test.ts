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
import {
  ALL_WORKFLOW_PROFILES,
  compareCatalogActionManifest,
  evaluateRoleCatalogCapabilities,
  evaluateToolCatalogAcknowledgement,
  fingerprintToolCatalog,
  qualifyCatalogWorkflowProfiles,
  REQUIRED_ACP_WORKFLOW_ACTIONS,
  REQUIRED_REVIEWER_WORKFLOW_ACTIONS,
  REQUIRED_WORKER_WORKFLOW_ACTIONS,
  TOOL_CATALOG_ACK_CAPABILITY,
  TOOL_CATALOG_ACK_METHOD,
  ToolCatalogAcceptedNotificationSchema,
  WORKFLOW_PROFILE_REQUIRED_ACTIONS,
} from "./mcp/tool-catalog-handshake.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { loadConfig } from "./config.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { WorkspaceRegistry } from "./workspaces.js";
import { openDatabase } from "./db/client.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { createAgentRegistryManager } from "./acp-registry.js";
import { createEventStore } from "./event-log.js";
import { createContinuationManager } from "./continuation.js";
import { createReviewWorkflowService } from "./review-workflow.js";
import { createMissionLedger } from "./mission-ledger.js";
import { defaultLiveWaiters } from "./bridge/shared.js";
import { resolveTestGitIdentity } from "./test-git-identity.js";
import { registerBridgeToolsFront } from "./bridge/register.js";

// Real ACP + policy + workspace catalog qualification: reconstructs the actual
// tools/list order from createMcpServer (front bridge slice + policy tools +
// workspace tools + back slice), evaluates full vs capped (55-tool) surfaces
// against explicit workflow profiles without filtering out missing actions,
// and verifies general worker capability boundaries.
{
  const realRoot = mkdtempSync(join(tmpdir(), "kontrol-real-catalog-contract-"));
  const realWs = join(realRoot, "workspace");
  const realState = join(realRoot, "state");
  mkdirSync(realWs, { recursive: true });
  mkdirSync(realState, { recursive: true });
  const realCfg = loadConfig({
    KONTROL_CONFIG_DIR: join(realRoot, "cfg"),
    KONTROL_ALLOWED_ROOTS: realWs,
    KONTROL_STATE_DIR: realState,
    KONTROL_WORKTREE_ROOT: join(realRoot, "worktrees"),
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_TUNNEL_REVIEWER_SECRET: "r".repeat(40),
    KONTROL_ACP_ENABLED: "true",
    KONTROL_POLICY_MODE: "ask",
    KONTROL_WIDGETS: "changes",
    KONTROL_TOOL_MODE: "full",
    KONTROL_LOG_LEVEL: "error",
  });
  const realDb = openDatabase(realState);
  const realWorkspaces = new WorkspaceRegistry(realCfg);
  const realCheckpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(realRoot, "snaps") });
  const realProcesses = new ProcessSessionManager({ childEnvironmentAllowlist: [] });
  const realSessions = createWorkSessionManager(realDb);
  const realAgents = createAgentRegistryManager(realDb);
  const realEvents = createEventStore(realDb);
  const realContinuations = createContinuationManager(realDb);
  const realLedger = createMissionLedger(realDb);
  const realWorkflow = createReviewWorkflowService({
    workSessions: realSessions,
    agentRegistry: realAgents,
    continuationManager: realContinuations,
    eventStore: realEvents,
    db: realDb,
    workspaces: realWorkspaces,
    reviewCheckpoints: realCheckpoints,
    missionLedger: realLedger,
  });

  type HandshakeObs = Parameters<NonNullable<Parameters<typeof createMcpServer>[26]>>[1];
  let reviewerHandshake: HandshakeObs | undefined;
  const getReviewerHandshake = (): HandshakeObs | undefined => reviewerHandshake;
  let reviewerDiscovery: Parameters<NonNullable<Parameters<typeof createMcpServer>[35]>>[1] | undefined;
  const reviewerCtx: import("./mcp/connection-context.js").ConnectionContext = {
    authenticatedRole: "reviewer",
    authenticatedPrincipalId: "contract-reviewer",
    authSource: "tunnel_reviewer",
    mcpSessionId: "contract-reviewer-session",
  };
  const reviewerServer = createMcpServer(
    realCfg, realWorkspaces, realCheckpoints, realProcesses,
    realSessions, realAgents, realEvents, realContinuations,
    undefined, {} as never, undefined, undefined, realLedger,
    reviewerCtx, realWorkflow, defaultLiveWaiters,
    undefined, undefined, undefined, undefined, realDb,
    undefined, undefined, undefined, undefined, undefined,
    (_sid, res) => { reviewerHandshake = res; },
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    (_sid, disc) => { reviewerDiscovery = disc; },
  );
  const reviewerClient = new Client({ name: "contract-reviewer", version: "1.0.0" }, {
    capabilities: { extensions: { [TOOL_CATALOG_ACK_CAPABILITY]: { contractVersion: 1 } } },
  });
  const [revCt, revSt] = InMemoryTransport.createLinkedPair();

  const workerCtx: import("./mcp/connection-context.js").ConnectionContext = {
    authenticatedRole: "worker",
    authenticatedPrincipalId: "worker-work-session:wsess_fixture",
    authSource: "worker_token",
    effectiveMcpProfile: "worker",
    workSessionId: "wsess_fixture",
    workspaceSessionId: "ws_fixture",
    mcpSessionId: "contract-worker-session",
  };
  const workerServer = createMcpServer(
    realCfg, realWorkspaces, realCheckpoints, realProcesses,
    realSessions, realAgents, realEvents, realContinuations,
    undefined, {} as never, undefined, undefined, realLedger,
    workerCtx, realWorkflow, defaultLiveWaiters,
    undefined, undefined, undefined, undefined, realDb,
  );
  const workerClient = new Client({ name: "contract-worker", version: "1.0.0" });
  const [wrkCt, wrkSt] = InMemoryTransport.createLinkedPair();

  await Promise.all([
    reviewerServer.connect(revSt),
    reviewerClient.connect(revCt),
    workerServer.connect(wrkSt),
    workerClient.connect(wrkCt),
  ]);
  try {
    const fullListed = await reviewerClient.listTools();
    const fullNames = fullListed.tools.map((t) => t.name);
    const cappedTools = fullListed.tools.slice(0, 55);
    const cappedNames = cappedTools.map((t) => t.name);

    // 1. Actual 55-tool window: front bridge + policy tools + open_workspace
    // must keep the complete ordinary_coding_review and direct_audit profiles
    // inside the first 55 tools of the real server catalog.
    for (const profile of ["ordinary_coding_review", "direct_audit"] as const) {
      for (const action of WORKFLOW_PROFILE_REQUIRED_ACTIONS[profile]) {
        const at = fullNames.indexOf(action);
        assert.ok(at >= 0, `full catalog must register ${action} for ${profile}`);
        assert.ok(at < 55, `${profile} required action ${action} must fit inside the real first 55 tools (found at ${at + 1})`);
      }
    }
    const cappedQualification = qualifyCatalogWorkflowProfiles(cappedNames);
    assert.equal(cappedQualification.profiles.ordinary_coding_review.qualified, true,
      `capped 55-tool host must qualify for ordinary_coding_review (missing: ${cappedQualification.profiles.ordinary_coding_review.missingActions.join(", ")})`);
    assert.equal(cappedQualification.profiles.direct_audit.qualified, true,
      `capped 55-tool host must qualify for direct_audit (missing: ${cappedQualification.profiles.direct_audit.missingActions.join(", ")})`);
    assert.equal(cappedQualification.profiles.supervised_mission_control.qualified, false,
      "capped 55-tool host must NOT qualify for supervised_mission_control because mission controls live on the full back surface");

    // 2. Full-surface catalog must satisfy ALL unfiltered required-action lists
    // and ALL workflow profiles without filtering out missing actions.
    const fullAcpCompare = compareCatalogActionManifest(fullListed.tools, fullListed.tools, REQUIRED_ACP_WORKFLOW_ACTIONS);
    assert.equal(fullAcpCompare.hostActionsAvailable, true,
      `full catalog missing REQUIRED_ACP_WORKFLOW_ACTIONS: ${fullAcpCompare.missingRequiredActions.join(", ")}`);
    const fullReviewerCompare = compareCatalogActionManifest(fullListed.tools, fullListed.tools, REQUIRED_REVIEWER_WORKFLOW_ACTIONS);
    assert.equal(fullReviewerCompare.hostActionsAvailable, true,
      `full catalog missing REQUIRED_REVIEWER_WORKFLOW_ACTIONS: ${fullReviewerCompare.missingRequiredActions.join(", ")}`);
    const fullQualification = qualifyCatalogWorkflowProfiles(fullNames);
    for (const profile of ALL_WORKFLOW_PROFILES) {
      assert.equal(fullQualification.profiles[profile].qualified, true,
        `full catalog must qualify for ${profile} (missing: ${fullQualification.profiles[profile].missingActions.join(", ")})`);
    }
    assert.ok(reviewerDiscovery?.advertisedWorkflowProfiles?.includes("supervised_mission_control"),
      "tools/list discovery must record server-advertised profiles including supervised_mission_control");
    assert.equal(reviewerCtx.hostConfirmedCatalog, undefined,
      "observing tools/list must NEVER create a host-confirmed catalog before acknowledgement");
    assert.deepEqual(reviewerDiscovery?.missingRoleActions, [],
      "full reviewer catalog must have zero missing role-specific actions");

    // 3. Negative tests: removing ANY required action from supervised_mission_control,
    // REQUIRED_REVIEWER_WORKFLOW_ACTIONS, or REQUIRED_WORKER_WORKFLOW_ACTIONS must fail.
    for (const required of WORKFLOW_PROFILE_REQUIRED_ACTIONS.supervised_mission_control) {
      const degraded = fullNames.filter((name) => name !== required);
      const check = qualifyCatalogWorkflowProfiles(degraded, ["supervised_mission_control"]).profiles.supervised_mission_control;
      assert.equal(check.qualified, false, `removing ${required} must fail supervised_mission_control qualification`);
      assert.deepEqual(check.missingActions, [required]);
    }
    for (const required of REQUIRED_REVIEWER_WORKFLOW_ACTIONS) {
      const degraded = fullListed.tools.filter((tool) => tool.name !== required);
      const cmp = compareCatalogActionManifest(fullListed.tools, degraded, REQUIRED_REVIEWER_WORKFLOW_ACTIONS);
      assert.equal(cmp.hostActionsAvailable, false, `removing ${required} must fail REQUIRED_REVIEWER_WORKFLOW_ACTIONS`);
      assert.deepEqual(cmp.missingRequiredActions, [required]);
    }
    for (const required of REQUIRED_WORKER_WORKFLOW_ACTIONS) {
      const degraded = fullListed.tools.filter((tool) => tool.name !== required);
      const cmp = compareCatalogActionManifest(fullListed.tools, degraded, REQUIRED_WORKER_WORKFLOW_ACTIONS);
      assert.equal(cmp.hostActionsAvailable, false, `removing ${required} must fail REQUIRED_WORKER_WORKFLOW_ACTIONS`);
      assert.deepEqual(cmp.missingRequiredActions, [required]);
    }

    // 4. Mission admission matrix (all 12 catalog/handshake scenarios):
    const openedReal = await reviewerClient.callTool({ name: "open_workspace", arguments: { path: realWs, mode: "checkout" } });
    const realWorkspaceId = (openedReal.structuredContent as { workspaceId: string }).workspaceId;
    const countSessions = () => (realDb.sqlite.prepare("select count(*) as c from work_sessions").get() as { c: number }).c;
    const countMissions = () => (realDb.sqlite.prepare("select count(*) as c from mission_contracts").get() as { c: number }).c;
    const missionArgs = {
      task: "Attempt mission admission",
      workspaceId: realWorkspaceId,
      missionContract: {
        objective: "Verify fail-closed mission admission",
        acceptanceCriteria: [{ id: "c1", description: "check", verificationType: "manual_review" }],
      },
    };
    const beginMissionArgs = {
      workspaceSessionId: realWorkspaceId,
      objective: "Verify fail-closed begin_supervised_work admission",
      acceptanceCriteria: [{ id: "c1", description: "check", verificationType: "manual_review" }],
    };

    // Scenario 1: Full catalog observed, NO acknowledgement -> MUST fail closed (no sessions/missions created).
    const sessionsAtStart = countSessions();
    const missionsAtStart = countMissions();
    const unackedSubmit = await reviewerClient.callTool({ name: "submit_to_coding_agent", arguments: missionArgs });
    assert.equal(unackedSubmit.isError, true, "unacknowledged catalog must block submit_to_coding_agent({ missionContract })");
    assert.equal((unackedSubmit.structuredContent as { error?: string } | undefined)?.error, "mission_surface_unacknowledged");
    const unackedBegin = await reviewerClient.callTool({ name: "begin_supervised_work", arguments: beginMissionArgs });
    assert.equal(unackedBegin.isError, true, "unacknowledged catalog must block begin_supervised_work");
    assert.match(JSON.stringify(unackedBegin.content), /mission_surface_unacknowledged/);
    assert.equal(countSessions(), sessionsAtStart, "denied unacknowledged mission must create zero sessions");
    assert.equal(countMissions(), missionsAtStart, "denied unacknowledged mission must create zero missions");

    // Scenario 2: Correct full catalog acknowledgement -> qualifies supervised_mission_control.
    const fullFp = fingerprintToolCatalog({ tools: fullListed.tools })!;
    await reviewerClient.notification({
      method: TOOL_CATALOG_ACK_METHOD,
      params: {
        contractVersion: 1,
        serverVersion: reviewerClient.getServerVersion()!.version,
        hostCatalogSha256: fullFp.sha256,
        hostToolCount: fullFp.toolCount,
      },
    } as never);
    assert.equal(reviewerHandshake?.status, "accepted");
    assert.equal(reviewerHandshake?.hostConfirmedStatus, "confirmed_full");
    assert.ok(reviewerHandshake?.qualifiedWorkflowProfiles?.includes("supervised_mission_control"));
    // Verify mission admission passes the surface gate (reaches agent preflight, not mission_surface_*).
    const ackedBegin = await reviewerClient.callTool({ name: "begin_supervised_work", arguments: beginMissionArgs });
    assert.doesNotMatch(JSON.stringify(ackedBegin.content), /mission_surface_/, "acknowledged full surface must pass mission admission gate");

    // Scenario 3 & 10: Previously accepted full catalog followed by incorrect hash with matching toolCount ->
    // MUST wipe out prior confirmation and block mission admission.
    await reviewerClient.notification({
      method: TOOL_CATALOG_ACK_METHOD,
      params: {
        contractVersion: 1,
        serverVersion: reviewerClient.getServerVersion()!.version,
        hostCatalogSha256: "f".repeat(64),
        hostToolCount: fullFp.toolCount,
      },
    } as never);
    assert.equal(reviewerHandshake?.status, "rejected");
    assert.equal(reviewerHandshake?.reason, "host_catalog_fingerprint_mismatch");
    assert.deepEqual(reviewerHandshake?.qualifiedWorkflowProfiles, []);
    const afterBadHash = await reviewerClient.callTool({ name: "submit_to_coding_agent", arguments: missionArgs });
    assert.equal(afterBadHash.isError, true, "rejected handshake must wipe prior mission qualification");
    assert.equal((afterBadHash.structuredContent as { error?: string } | undefined)?.error, "mission_surface_incomplete");

    // Scenario 4: Incorrect server version -> rejected and blocked.
    await reviewerClient.notification({
      method: TOOL_CATALOG_ACK_METHOD,
      params: {
        contractVersion: 1,
        serverVersion: "0.0.0-stale",
        hostCatalogSha256: fullFp.sha256,
        hostToolCount: fullFp.toolCount,
      },
    } as never);
    assert.equal(reviewerHandshake?.status, "rejected");
    assert.equal(reviewerHandshake?.reason, "server_version_mismatch");
    const afterBadVersion = await reviewerClient.callTool({ name: "submit_to_coding_agent", arguments: missionArgs });
    assert.equal(afterBadVersion.isError, true);

    // Scenario 6: Exact cryptographically verified capped 55-tool prefix ->
    // qualifies ordinary_coding_review and direct_audit, but blocks supervised_mission_control.
    const cappedFp = fingerprintToolCatalog({ tools: cappedTools })!;
    await reviewerClient.notification({
      method: TOOL_CATALOG_ACK_METHOD,
      params: {
        contractVersion: 1,
        serverVersion: reviewerClient.getServerVersion()!.version,
        hostCatalogSha256: cappedFp.sha256,
        hostToolCount: cappedFp.toolCount,
      },
    } as never);
    assert.equal(getReviewerHandshake()?.status, "rejected");
    assert.equal(getReviewerHandshake()?.reason, "host_catalog_tool_count_mismatch");
    assert.equal(getReviewerHandshake()?.hostConfirmedStatus, "confirmed_capped_prefix");
    assert.ok(getReviewerHandshake()?.qualifiedWorkflowProfiles?.includes("ordinary_coding_review"));
    assert.ok(getReviewerHandshake()?.qualifiedWorkflowProfiles?.includes("direct_audit"));
    assert.equal(getReviewerHandshake()?.qualifiedWorkflowProfiles?.includes("supervised_mission_control"), false,
      "capped handshake must not qualify supervised_mission_control");

    const blockedMission = await reviewerClient.callTool({ name: "submit_to_coding_agent", arguments: missionArgs });
    assert.equal(blockedMission.isError, true, "capped connection must reject submit_to_coding_agent with missionContract");
    assert.equal((blockedMission.structuredContent as { error?: string } | undefined)?.error, "mission_surface_incomplete");
    // Ordinary delegated coding (without missionContract) remains available on the capped surface!
    const ordinaryOnCapped = await reviewerClient.callTool({
      name: "submit_to_coding_agent",
      arguments: { task: "Ordinary bounded coding without mission", workspaceId: realWorkspaceId, dispatchIntent: "optional_assist" },
    });
    assert.notEqual((ordinaryOnCapped.structuredContent as { error?: string } | undefined)?.error, "mission_surface_incomplete",
      "ordinary delegated coding must remain available on capped surfaces");

    // Scenario 7: Incorrect capped subset (same count 55, wrong subset/ordering -> wrong hash) -> ZERO profiles qualified!
    const wrongSubset55 = [...fullListed.tools.slice(0, 54), fullListed.tools[60]!];
    const wrongSubsetFp = fingerprintToolCatalog({ tools: wrongSubset55 })!;
    await reviewerClient.notification({
      method: TOOL_CATALOG_ACK_METHOD,
      params: {
        contractVersion: 1,
        serverVersion: reviewerClient.getServerVersion()!.version,
        hostCatalogSha256: wrongSubsetFp.sha256,
        hostToolCount: 55,
      },
    } as never);
    assert.equal(reviewerHandshake?.status, "rejected");
    assert.equal(reviewerHandshake?.reason, "host_catalog_fingerprint_mismatch");
    assert.equal(reviewerHandshake?.hostConfirmedStatus, "rejected");
    assert.deepEqual(reviewerHandshake?.qualifiedWorkflowProfiles, [],
      "unverified/reordered capped subset must qualify zero workflow profiles");

    // Scenario 11: Concurrent/repeated handshakes (accepted followed immediately by rejected).
    await Promise.all([
      reviewerClient.notification({
        method: TOOL_CATALOG_ACK_METHOD,
        params: {
          contractVersion: 1,
          serverVersion: reviewerClient.getServerVersion()!.version,
          hostCatalogSha256: fullFp.sha256,
          hostToolCount: fullFp.toolCount,
        },
      } as never),
      reviewerClient.notification({
        method: TOOL_CATALOG_ACK_METHOD,
        params: {
          contractVersion: 1,
          serverVersion: reviewerClient.getServerVersion()!.version,
          hostCatalogSha256: "e".repeat(64),
          hostToolCount: fullFp.toolCount,
        },
      } as never),
    ]);
    assert.equal(reviewerHandshake?.status, "rejected");
    const afterConcurrentReject = await reviewerClient.callTool({ name: "submit_to_coding_agent", arguments: missionArgs });
    assert.equal(afterConcurrentReject.isError, true, "trailing rejected handshake must keep mission admission blocked");

    // Scenario 5: Client WITHOUT TOOL_CATALOG_ACK_CAPABILITY -> rejected & blocked.
    {
      let noCapHandshake: HandshakeObs | undefined = undefined;
      const getNoCapHandshake = (): HandshakeObs | undefined => noCapHandshake;
      const noCapServer = createMcpServer(
        realCfg, realWorkspaces, realCheckpoints, realProcesses,
        realSessions, realAgents, realEvents, realContinuations,
        undefined, {} as never, undefined, undefined, realLedger,
        { authenticatedRole: "reviewer", authenticatedPrincipalId: "nocap-rev", authSource: "tunnel_reviewer", mcpSessionId: "nocap-s" },
        realWorkflow, defaultLiveWaiters,
        undefined, undefined, undefined, undefined, realDb,
        undefined, undefined, undefined, undefined, undefined,
        (_sid, res) => { noCapHandshake = res; },
      );
      const noCapClient = new Client({ name: "nocap-client", version: "1.0.0" });
      const [ncCt, ncSt] = InMemoryTransport.createLinkedPair();
      await Promise.all([noCapServer.connect(ncSt), noCapClient.connect(ncCt)]);
      try {
        const listed = await noCapClient.listTools();
        const fp = fingerprintToolCatalog({ tools: listed.tools })!;
        await noCapClient.notification({
          method: TOOL_CATALOG_ACK_METHOD,
          params: { contractVersion: 1, serverVersion: noCapClient.getServerVersion()!.version, hostCatalogSha256: fp.sha256, hostToolCount: fp.toolCount },
        } as never);
        assert.equal(getNoCapHandshake()?.status, "rejected");
        assert.equal(getNoCapHandshake()?.reason, "client_capability_missing");
        const denied = await noCapClient.callTool({ name: "submit_to_coding_agent", arguments: missionArgs });
        assert.equal(denied.isError, true, "client missing ack capability must be denied mission admission");
      } finally {
        await Promise.all([noCapClient.close(), noCapServer.close()]);
      }
    }

    // Scenario 9: Reconnect reusing the same ConnectionContext object after a prior accepted ack ->
    // new connection generation MUST clear stale confirmation and block mission admission.
    {
      await reviewerClient.notification({
        method: TOOL_CATALOG_ACK_METHOD,
        params: { contractVersion: 1, serverVersion: reviewerClient.getServerVersion()!.version, hostCatalogSha256: fullFp.sha256, hostToolCount: fullFp.toolCount },
      } as never);
      const readCtx = (): import("./mcp/connection-context.js").ConnectionContext => reviewerCtx;
      assert.equal(readCtx().hostConfirmedCatalog?.status, "confirmed_full");
      const reconnectedServer = createMcpServer(
        realCfg, realWorkspaces, realCheckpoints, realProcesses,
        realSessions, realAgents, realEvents, realContinuations,
        undefined, {} as never, undefined, undefined, realLedger,
        reviewerCtx, // intentionally reuse same context object to test reconnect reset!
        realWorkflow, defaultLiveWaiters,
        undefined, undefined, undefined, undefined, realDb,
      );
      const reconnectedClient = new Client({ name: "reconnected-reviewer", version: "1.0.0" }, {
        capabilities: { extensions: { [TOOL_CATALOG_ACK_CAPABILITY]: { contractVersion: 1 } } },
      });
      const [rcCt, rcSt] = InMemoryTransport.createLinkedPair();
      await Promise.all([reconnectedServer.connect(rcSt), reconnectedClient.connect(rcCt)]);
      try {
        await reconnectedClient.listTools();
        const staleAttempt = await reconnectedClient.callTool({ name: "submit_to_coding_agent", arguments: missionArgs });
        assert.equal(staleAttempt.isError, true, "reconnected session without current-generation ack must be rejected");
        assert.equal((staleAttempt.structuredContent as { error?: string } | undefined)?.error, "mission_surface_unacknowledged");
      } finally {
        await Promise.all([reconnectedClient.close(), reconnectedServer.close()]);
      }
    }

    assert.equal(countSessions(), sessionsAtStart, "no denied mission admission scenario may create a work session");
    assert.equal(countMissions(), missionsAtStart, "no denied mission admission scenario may create a mission contract");

    // 5. General worker capability profile in BOTH full/minimal and codex tool modes:
    // exposes worker_execution tools (including mode-appropriate mutation/execution tools),
    // hides reviewer/mission/session-creation/admin tools, and rejects stale direct calls.
    const workerListed = await workerClient.listTools();
    const workerNames = workerListed.tools.map((t) => t.name);
    const workerQual = qualifyCatalogWorkflowProfiles(workerNames, ["worker_execution"]);
    assert.equal(workerQual.profiles.worker_execution.qualified, true,
      `general worker catalog (full mode) must qualify worker_execution (missing: ${workerQual.profiles.worker_execution.missingActions.join(", ")})`);
    const workerCompare = compareCatalogActionManifest(workerListed.tools, workerListed.tools, REQUIRED_WORKER_WORKFLOW_ACTIONS);
    assert.equal(workerCompare.hostActionsAvailable, true);
    // Removing ALL file-mutation alternatives must fail worker_execution qualification.
    const noMutationWorker = qualifyCatalogWorkflowProfiles(
      workerNames.filter((n) => n !== "write" && n !== "edit" && n !== "apply_patch"),
      ["worker_execution"],
    );
    assert.equal(noMutationWorker.profiles.worker_execution.qualified, false,
      "worker catalog lacking file mutation tools must fail worker_execution qualification");
    // Verify codex mode worker ALSO qualifies worker_execution using apply_patch + exec_command!
    {
      const codexCfg = loadConfig({
        KONTROL_CONFIG_DIR: join(realRoot, "cfg-codex"),
        KONTROL_ALLOWED_ROOTS: realWs,
        KONTROL_STATE_DIR: realState,
        KONTROL_WORKTREE_ROOT: join(realRoot, "worktrees"),
        KONTROL_AUTH_MODE: "tunnel",
        KONTROL_TUNNEL_REVIEWER_SECRET: "r".repeat(40),
        KONTROL_ACP_ENABLED: "true",
        KONTROL_POLICY_MODE: "ask",
        KONTROL_WIDGETS: "changes",
        KONTROL_TOOL_MODE: "codex",
        KONTROL_LOG_LEVEL: "error",
      });
      const codexWorkerServer = createMcpServer(
        codexCfg, realWorkspaces, realCheckpoints, realProcesses,
        realSessions, realAgents, realEvents, realContinuations,
        undefined, {} as never, undefined, undefined, realLedger,
        { ...workerCtx, mcpSessionId: "contract-worker-codex" },
        realWorkflow, defaultLiveWaiters,
        undefined, undefined, undefined, undefined, realDb,
      );
      const codexWorkerClient = new Client({ name: "contract-worker-codex", version: "1.0.0" });
      const [cwCt, cwSt] = InMemoryTransport.createLinkedPair();
      await Promise.all([codexWorkerServer.connect(cwSt), codexWorkerClient.connect(cwCt)]);
      try {
        const cwListed = await codexWorkerClient.listTools();
        const cwNames = cwListed.tools.map((t) => t.name);
        const cwQual = qualifyCatalogWorkflowProfiles(cwNames, ["worker_execution"]);
        assert.equal(cwQual.profiles.worker_execution.qualified, true,
          `codex-mode worker must qualify worker_execution via apply_patch/exec_command (missing: ${cwQual.profiles.worker_execution.missingActions.join(", ")})`);
        assert.equal(cwNames.includes("apply_patch"), true);
        assert.equal(cwNames.includes("write"), false);
      } finally {
        await Promise.all([codexWorkerClient.close(), codexWorkerServer.close()]);
      }
    }
    for (const forbiddenForWorker of [
      "start_work_session",
      "acknowledge_acp_run_output",
      "submit_to_coding_agent",
      "provide_review_feedback",
      "provide_policy_approval",
      "begin_supervised_work",
      "inspect_supervised_work",
      "run_mission_verification",
      "continue_supervised_work",
      "approve_supervised_work",
      "get_work_session_snapshot",
      "enqueue_peer_job",
    ]) {
      assert.equal(workerNames.includes(forbiddenForWorker), false,
        `general worker tools/list must omit ${forbiddenForWorker}`);
      const staleCall = await workerClient.callTool({ name: forbiddenForWorker, arguments: {} });
      assert.equal(staleCall.isError, true,
        `general worker direct call to hidden tool ${forbiddenForWorker} must fail closed`);
    }

    // Also verify evaluateToolCatalogAcknowledgement enforces requiredProfiles directly.
    const incompleteProfileAck = evaluateToolCatalogAcknowledgement({
      expected: cappedFp,
      received: { serverVersion: "1.0.4", hostCatalogSha256: cappedFp.sha256, hostToolCount: cappedFp.toolCount },
      authoritativeServerVersion: "1.0.4",
      clientSupportsExtension: true,
      observedToolNames: cappedNames,
      requiredProfiles: ["supervised_mission_control"],
    });
    assert.equal(incompleteProfileAck.status, "rejected");
    assert.equal(incompleteProfileAck.reason, "workflow_profile_incomplete");

    // Keep explicit front-slice probe for registration budget visibility.
    const registered: string[] = [];
    registerBridgeToolsFront({ registerTool: (name: string) => { registered.push(name); } } as never, {} as never);
    assert.ok(registered.length + 1 <= 55, `front slice (${registered.length}) + open_workspace must fit in 55`);
    console.log(`mcp-tool-surface-contract.test.ts: real catalog (${fullNames.length} full, ${workerNames.length} worker, front slice ${registered.length}) — passed`);
  } finally {
    await Promise.all([reviewerClient.close(), reviewerServer.close(), workerClient.close(), workerServer.close()]);
    await realCheckpoints.drain();
    realSessions.close();
    realDb.close();
    rmSync(realRoot, { recursive: true, force: true });
  }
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

// Re-review P2 #3, P2 #4, P3 #7:
// - Role-level worker diagnostics MUST preserve any_of alternative requirements
//   (never disagreeing with qualifyCatalogWorkflowProfiles).
// - Capped prefix ack MUST be reported as acknowledgementCoverage="capped_prefix_confirmed"
//   and partialQualified=true (distinct from invalid/forged acks).
// - captureId must validate format, propagate onto HostConfirmedCatalog, and
//   fail closed on expectedCaptureId mismatch.
{
  const baseWorkerTools = [...REQUIRED_WORKER_WORKFLOW_ACTIONS];

  // Minimal/full mode satisfies any_of via edit, write, bash.
  const fullModeWorker = [...baseWorkerTools, "edit", "write", "bash"];
  const fullDiag = evaluateRoleCatalogCapabilities("worker", fullModeWorker);
  assert.equal(fullDiag.qualified, true, `minimal/full worker must pass role diagnostics: ${fullDiag.missingCapabilities.join(", ")}`);
  assert.deepEqual(fullDiag.missingCapabilities, []);
  assert.equal(qualifyCatalogWorkflowProfiles(fullModeWorker).profiles.worker_execution.qualified, true);

  // Codex mode satisfies any_of via apply_patch, exec_command.
  const codexModeWorker = [...baseWorkerTools, "apply_patch", "exec_command"];
  const codexDiag = evaluateRoleCatalogCapabilities("worker", codexModeWorker);
  assert.equal(codexDiag.qualified, true, `codex-mode worker must pass role diagnostics: ${codexDiag.missingCapabilities.join(", ")}`);
  assert.deepEqual(codexDiag.missingCapabilities, []);
  assert.equal(qualifyCatalogWorkflowProfiles(codexModeWorker).profiles.worker_execution.qualified, true);

  // Removing ALL file-mutation alternatives (edit, write, apply_patch) must fail
  // BOTH qualifyCatalogWorkflowProfiles AND role diagnostics with readable group labels.
  const noMutationWorker = [...baseWorkerTools, "bash"];
  const noMutationDiag = evaluateRoleCatalogCapabilities("worker", noMutationWorker);
  assert.equal(noMutationDiag.qualified, false, "worker without edit/write/apply_patch must fail role diagnostics");
  assert.ok(noMutationDiag.missingCapabilities.includes("file_edit_or_patch: missing (edit | apply_patch)"));
  assert.ok(noMutationDiag.missingCapabilities.includes("file_write_or_patch: missing (write | apply_patch)"));
  assert.equal(qualifyCatalogWorkflowProfiles(noMutationWorker).profiles.worker_execution.qualified, false);

  // Independently removing ALL command-execution alternatives (bash, exec_command)
  // must fail BOTH qualifyCatalogWorkflowProfiles AND role diagnostics.
  const noExecWorker = [...baseWorkerTools, "edit", "write"];
  const noExecDiag = evaluateRoleCatalogCapabilities("worker", noExecWorker);
  assert.equal(noExecDiag.qualified, false, "worker without bash/exec_command must fail role diagnostics");
  assert.ok(noExecDiag.missingCapabilities.includes("command_execution: missing (bash | exec_command)"));
  assert.equal(qualifyCatalogWorkflowProfiles(noExecWorker).profiles.worker_execution.qualified, false);

  // Coverage semantics & captureId validation
  const sampleDescriptors = [
    ...WORKFLOW_PROFILE_REQUIRED_ACTIONS.ordinary_coding_review,
    ...WORKFLOW_PROFILE_REQUIRED_ACTIONS.direct_audit,
    ...WORKFLOW_PROFILE_REQUIRED_ACTIONS.supervised_mission_control,
  ]
    .filter((v, idx, arr) => arr.indexOf(v) === idx)
    .map((name) => ({ name, inputSchema: { type: "object" } }));
  const fullFp = fingerprintToolCatalog({ tools: sampleDescriptors })!;
  const advertised = {
    serverVersion: "1.0.4+test",
    connectionGeneration: "gen-cov-1",
    mcpSessionId: "sess-cov-1",
    fingerprint: fullFp,
    toolNames: sampleDescriptors.map((d) => d.name),
    toolDescriptors: sampleDescriptors,
    observedAt: new Date().toISOString(),
    advertisedProfiles: qualifyCatalogWorkflowProfiles(sampleDescriptors.map((d) => d.name)),
  };

  const fullAck = evaluateToolCatalogAcknowledgement({
    advertised,
    received: {
      serverVersion: "1.0.4+test",
      captureId: "cap_valid-1:ok",
      hostCatalogSha256: fullFp.sha256,
      hostToolCount: fullFp.toolCount,
    },
    authoritativeServerVersion: "1.0.4+test",
    clientSupportsExtension: true,
    expectedCaptureId: "cap_valid-1:ok",
  });
  assert.equal(fullAck.status, "accepted");
  assert.equal(fullAck.acknowledgementCoverage, "full_confirmed");
  assert.equal(fullAck.partialQualified, false);
  assert.equal(fullAck.hostConfirmedCatalog?.captureId, "cap_valid-1:ok");

  // Mismatched expectedCaptureId fails closed
  const badCaptureAck = evaluateToolCatalogAcknowledgement({
    advertised,
    received: {
      serverVersion: "1.0.4+test",
      captureId: "cap_other",
      hostCatalogSha256: fullFp.sha256,
      hostToolCount: fullFp.toolCount,
    },
    authoritativeServerVersion: "1.0.4+test",
    clientSupportsExtension: true,
    expectedCaptureId: "cap_expected",
  });
  assert.equal(badCaptureAck.status, "rejected");
  assert.equal(badCaptureAck.reason, "capture_id_mismatch");
  assert.equal(badCaptureAck.acknowledgementCoverage, "invalid_or_stale");
  assert.equal(badCaptureAck.partialQualified, false);

  // Malformed captureId rejected by schema
  const badSchema = ToolCatalogAcceptedNotificationSchema.safeParse({
    method: TOOL_CATALOG_ACK_METHOD,
    params: {
      contractVersion: 1,
      serverVersion: "1.0.4+test",
      captureId: "bad capture id with spaces",
      hostCatalogSha256: fullFp.sha256,
      hostToolCount: fullFp.toolCount,
    },
  });
  assert.equal(badSchema.success, false, "malformed captureId with spaces must fail schema validation");

  // Valid cryptographic capped prefix (ordinary + direct_audit, omitting mission controls)
  const ordinaryCount = Array.from(new Set([
    ...WORKFLOW_PROFILE_REQUIRED_ACTIONS.ordinary_coding_review,
    ...WORKFLOW_PROFILE_REQUIRED_ACTIONS.direct_audit,
  ])).length;
  const prefixFp = fingerprintToolCatalog({ tools: sampleDescriptors.slice(0, ordinaryCount) })!;
  const cappedAck = evaluateToolCatalogAcknowledgement({
    advertised,
    received: {
      serverVersion: "1.0.4+test",
      captureId: "cap_capped-1",
      hostCatalogSha256: prefixFp.sha256,
      hostToolCount: prefixFp.toolCount,
    },
    authoritativeServerVersion: "1.0.4+test",
    clientSupportsExtension: true,
  });
  assert.equal(cappedAck.status, "rejected");
  assert.equal(cappedAck.reason, "host_catalog_tool_count_mismatch");
  assert.equal(cappedAck.acknowledgementCoverage, "capped_prefix_confirmed");
  assert.equal(cappedAck.partialQualified, true);
  assert.equal(cappedAck.hostConfirmedCatalog?.status, "confirmed_capped_prefix");
  assert.equal(cappedAck.hostConfirmedCatalog?.captureId, "cap_capped-1");
  assert.ok(cappedAck.workflowQualification?.qualifiedProfiles.includes("ordinary_coding_review"));
  assert.ok(cappedAck.workflowQualification?.qualifiedProfiles.includes("direct_audit"));
  assert.ok(!cappedAck.workflowQualification?.qualifiedProfiles.includes("supervised_mission_control"));

  // Forged hash with capped count -> invalid_or_stale (NOT capped_prefix_confirmed!)
  const forgedAck = evaluateToolCatalogAcknowledgement({
    advertised,
    received: {
      serverVersion: "1.0.4+test",
      hostCatalogSha256: "f".repeat(64),
      hostToolCount: prefixFp.toolCount,
    },
    authoritativeServerVersion: "1.0.4+test",
    clientSupportsExtension: true,
  });
  assert.equal(forgedAck.status, "rejected");
  assert.equal(forgedAck.reason, "host_catalog_fingerprint_mismatch");
  assert.equal(forgedAck.acknowledgementCoverage, "invalid_or_stale");
  assert.equal(forgedAck.partialQualified, false);
}
