/**
 * Delta negative-control regression suite covering P0/P1 audit items #8-#29:
 * - Dedicated WebUI tunnel credential delivery & strict auth.json enforcement
 * - Account-identity persistence, reset on re-auth, and fail-closed validation
 * - Live exact-turn Project-policy verification & receipt enforcement
 * - ensureBinding live re-verification, refreshBinding fail-closed checks
 * - ChatGptProjectDriver generic composer fail-closed check
 * - git_show no-path cloud egress guard & nested-template classifier precedence
 * - Active-reference dispatch_state='dispatched' & syncProjectContext fencing
 * - Mandatory instruction read/write & explicit verification_pending code
 * - ReviewRouteStore.createHandoff purpose='supervisor_transport' rejection
 * - kontrol webui enable graduation & tool-surface unknown/incompatible suspension + auto-resume
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import {
  buildWebUiTunnelChildEnv,
  runWebUiEnable,
  runWebUiSetup,
} from "../cli/webui-setup.js";
import {
  materializeTunnelReviewerSecret,
  requireTunnelReviewerWiring,
  withWebUiTunnelAuth,
} from "../service-tunnel-reviewer.js";
import { createReviewerBrowserProfileStore } from "../review-browser/profile-store.js";
import { createWebUiProjectBindingStore } from "./store.js";
import { createWebUiProjectService, type ObservedWebUiProject, type ObservedWebUiProjectPolicy } from "./service.js";
import { computeProjectPolicyReceipt, validateRouteProjectBinding } from "./validation.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewThreadStore } from "../review-thread/thread-store.js";
import { createReviewerJobStore } from "../review-thread/reviewer-job-store.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createReviewerTurnDispatcher } from "../review-browser/turn-dispatcher.js";
import { authorizeWebUiTurn } from "../review-browser/turn-authority.js";
import { createChatGptProjectDriver } from "../review-browser/chatgpt-project-driver.js";
import { isCloudProtectedPath } from "../review-browser/webui-cloud-projection.js";
import { renderManagedProjectContextText } from "./context-policy.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { createEventStore } from "../event-log.js";
import { loadConfig } from "../config.js";
import { createMcpServer } from "../mcp/workspace-server.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { ProcessSessionManager } from "../process-sessions.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createContinuationManager } from "../continuation.js";
import { createPolicyEngine } from "../policy.js";
import { createPolicyEnforcer } from "../policy-enforcement.js";
import { createApprovalRequestManager } from "../approval-requests.js";
import { createMissionLedger } from "../mission-ledger.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createSupervisorRuns } from "../supervisor-runs.js";
import { createWorkspaceStore } from "../workspace-store.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { workspaceProjects, supervisorModelDecisions } from "../db/schema.js";
import type { CdpClient } from "../review-browser/cdp-client.js";
import type { ReviewerBrowserController } from "../review-browser/browser-controller.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-delta-reg-"));

try {
  // =========================================================================
  // #8-#12: Dedicated WebUI tunnel credential delivery & strict auth.json
  // =========================================================================
  {
    const cfgDir = join(root, "tunnel-cfg");
    const stateDir = join(root, "tunnel-state");
    const setupRes = runWebUiSetup(["--profile", "tunnel-prof"], {
      KONTROL_CONFIG_DIR: cfgDir,
      KONTROL_STATE_DIR: stateDir,
      KONTROL_ALLOWED_ROOTS: root,
      KONTROL_AUTH_MODE: "tunnel",
      KONTROL_TUNNEL_REVIEWER_SECRET: "h".repeat(40),
    });

    // #8: buildWebUiTunnelChildEnv delivers ONLY KONTROL_WEBUI_REVIEWER_SECRET
    const childEnv = buildWebUiTunnelChildEnv({
      PATH: process.env.PATH,
      HOME: root,
      KONTROL_CONFIG_DIR: cfgDir,
      CONTROL_PLANE_API_KEY: "cp-key-for-tunnel-client",
      CONTROL_PLANE_ORGANIZATION_ID: "org-test",
      KONTROL_TUNNEL_REVIEWER_SECRET: "human-secret-must-not-leak",
      KONTROL_ACP_REVIEWER_SECRET: "acp-rev-must-not-leak",
      KONTROL_ACP_AGENT_SECRET: "acp-agent-must-not-leak",
      KONTROL_ACP_SHARED_SECRET: "acp-shared-must-not-leak",
      KONTROL_OAUTH_OWNER_TOKEN: "oauth-must-not-leak",
      KONTROL_DIAGNOSTICS_SECRET: "diag-must-not-leak",
    });
    assert.ok((childEnv.KONTROL_WEBUI_REVIEWER_SECRET?.length ?? 0) >= 32);
    assert.equal(childEnv.CONTROL_PLANE_API_KEY, "cp-key-for-tunnel-client");
    assert.equal(childEnv.CONTROL_PLANE_ORGANIZATION_ID, "org-test");
    assert.equal(childEnv.KONTROL_TUNNEL_REVIEWER_SECRET, undefined);
    assert.equal(childEnv.KONTROL_ACP_REVIEWER_SECRET, undefined);
    assert.equal(childEnv.KONTROL_ACP_AGENT_SECRET, undefined);
    assert.equal(childEnv.KONTROL_ACP_SHARED_SECRET, undefined);
    assert.equal(childEnv.KONTROL_OAUTH_OWNER_TOKEN, undefined);
    assert.equal(childEnv.KONTROL_DIAGNOSTICS_SECRET, undefined);

    // #9: buildWebUiTunnelChildEnv fails closed on 0644 and symlinked auth.json
    if (process.platform !== "win32") {
      chmodSync(setupRes.authPath, 0o644);
      assert.throws(() => buildWebUiTunnelChildEnv({ KONTROL_CONFIG_DIR: cfgDir }), /0600|permissive/i);
      chmodSync(setupRes.authPath, 0o600);
    }

    const symCfgDir = join(root, "sym-cfg");
    mkdirSync(symCfgDir, { recursive: true });
    symlinkSync(setupRes.authPath, join(symCfgDir, "auth.json"));
    assert.throws(() => buildWebUiTunnelChildEnv({ KONTROL_CONFIG_DIR: symCfgDir }), /symlink/i);

    // #10: materializeTunnelReviewerSecret & requireTunnelReviewerWiring skip WebUI-only deployments
    const webuiOnlyComponents = [{
      name: "webui-tunnel",
      kind: "tunnel" as const,
      authority: "webui" as const,
      command: ["node", "@ARTIFACT/cli.js", "webui", "tunnel-run", "run"],
      required: true,
    }];
    const envFilePath = join(root, "service.env");
    const matResult = materializeTunnelReviewerSecret(webuiOnlyComponents, {
      KONTROL_CONFIG_DIR: cfgDir,
      KONTROL_AUTH_MODE: "tunnel",
      KONTROL_TUNNEL_REVIEWER_SECRET: "h".repeat(40),
    }, envFilePath);
    assert.equal(matResult, "skipped", "WebUI-only tunnel must NOT materialize broad human tunnel secret");
    assert.doesNotThrow(() => requireTunnelReviewerWiring(webuiOnlyComponents, {
      KONTROL_CONFIG_DIR: cfgDir,
      KONTROL_AUTH_MODE: "tunnel",
    }));

    // #11: withWebUiTunnelAuth rejects env:OTHER_VAR and human header
    assert.throws(
      () => withWebUiTunnelAuth(["tunnel-client", "run", "--mcp.extra-headers", "X-Kontrol-WebUI-Reviewer-Token: env:KONTROL_TUNNEL_REVIEWER_SECRET"]),
      /malformed header/i,
    );
    assert.throws(
      () => withWebUiTunnelAuth(["tunnel-client", "run", "--mcp.extra-headers", "X-Kontrol-Tunnel-Reviewer: env:KONTROL_TUNNEL_REVIEWER_SECRET"]),
      /NEVER carry/i,
    );
    assert.deepEqual(
      withWebUiTunnelAuth(["tunnel-client", "run", "--mcp.extra-headers", "X-Kontrol-WebUI-Reviewer-Token: env:KONTROL_WEBUI_REVIEWER_SECRET"]),
      ["tunnel-client", "run", "--mcp.extra-headers", "X-Kontrol-WebUI-Reviewer-Token: env:KONTROL_WEBUI_REVIEWER_SECRET"],
    );

    // #12: scripts/kontrol-tunnel.sh --authority webui rejects permissive 0644 auth.json
    if (process.platform !== "win32") {
      const dotEnv = join(root, "tunnel.env");
      writeFileSync(dotEnv, "KONTROL_AUTH_MODE=tunnel\n");
      chmodSync(setupRes.authPath, 0o644);
      assert.throws(() => execFileSync("bash", ["scripts/kontrol-tunnel.sh", "--authority", "webui", "--print-effective-args"], {
        cwd: process.cwd(),
        env: { ...process.env, KONTROL_ENV_FILE: dotEnv, KONTROL_CONFIG_DIR: cfgDir, KONTROL_WEBUI_REVIEWER_SECRET: "" },
        stdio: "pipe",
      }), "kontrol-tunnel.sh must reject 0644 auth.json");
      chmodSync(setupRes.authPath, 0o600);
    }

    // #28: kontrol webui enable refuses without --force-offline and requires authority='webui'
    await assert.rejects(async () => await runWebUiEnable({ KONTROL_CONFIG_DIR: cfgDir }), /force-offline/i);
    const enabled = await runWebUiEnable({ KONTROL_CONFIG_DIR: cfgDir }, { forceOffline: true });
    assert.equal(enabled.requiredTunnelComponent, "webui-tunnel");
  }

  // =========================================================================
  // #13-#18, #23-#27, #29: DB-backed lifecycle, account identity, live policy,
  // active references, syncProjectContext fencing, route purpose, tool surface
  // =========================================================================
  {
    const stateDir = join(root, "db-state");
    const rawRepoDir = join(root, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(rawRepoDir, { recursive: true });
    const repoDir = typeof realpathSync.native === "function" ? realpathSync.native(rawRepoDir) : realpathSync(rawRepoDir);
    const db = openDatabase(stateDir);
    const now = new Date().toISOString();
    const projectId = "project_delta001";
    db.db.insert(workspaceProjects).values({
      id: projectId,
      canonicalRoot: repoDir,
      createdAt: now,
      lastUsedAt: now,
    }).run();

    const profiles = createReviewerBrowserProfileStore(db, stateDir);
    const p0 = profiles.create({ id: "prof-delta", ownerPrincipalId: "owner-1" });
    const p1 = profiles.completeAuthentication({ profileId: "prof-delta", expectedGeneration: p0.generation });
    const p2 = profiles.recordAccountIdentity({
      profileId: "prof-delta",
      expectedGeneration: p1.generation,
      expectedAuthRevision: p1.authRevision,
      accountIdentitySha256: "1".repeat(64),
      assurance: "verified",
    });
    assert.equal(p2.accountIdentitySha256, "1".repeat(64));
    assert.equal(p2.accountIdentityAssurance, "verified");

    // #13: completeAuthentication clears old accountIdentitySha256 and resets assurance
    const p3 = profiles.completeAuthentication({ profileId: "prof-delta", expectedGeneration: p2.generation });
    assert.equal(p3.accountIdentitySha256, undefined);
    assert.equal(p3.accountIdentityAssurance, "unverified");
    const p4 = profiles.recordAccountIdentity({
      profileId: "prof-delta",
      expectedGeneration: p3.generation,
      expectedAuthRevision: p3.authRevision,
      accountIdentitySha256: "2".repeat(64),
      assurance: "verified",
    });

    const projectStore = createWebUiProjectBindingStore(db);
    // #14: validateRouteProjectBinding fails closed on unverified account identity and mismatch
    const unverifiedBinding = projectStore.createVerifiedBinding({
      workspaceProjectId: projectId,
      browserProfileId: "prof-delta",
      webuiProjectKey: "g-p-delta001",
      webuiProjectUrl: "https://chatgpt.com/g/g-p-delta001/project",
      contextPolicyVersion: 1,
      contextPolicySha256: "a".repeat(64),
      memoryMode: "project_only",
      sharingStatus: "private",
      verifiedAuthRevision: p4.authRevision,
      accountIdentityAssurance: "unverified",
    });
    const unverifiedCheck = validateRouteProjectBinding({
      database: db,
      bindingId: unverifiedBinding.id,
      expectedBrowserProfileId: "prof-delta",
      expectedWorkspaceProjectId: projectId,
    });
    assert.equal(unverifiedCheck.ok, false);
    if (!unverifiedCheck.ok) assert.equal(unverifiedCheck.code, "webui_account_identity_unverified");

    const mismatchBinding = projectStore.touchVerified(unverifiedBinding.id, {
      verifiedAccountIdentitySha256: "9".repeat(64),
      accountIdentityAssurance: "verified",
    })!;
    const mismatchCheck = validateRouteProjectBinding({
      database: db,
      bindingId: mismatchBinding.id,
      expectedBrowserProfileId: "prof-delta",
      expectedWorkspaceProjectId: projectId,
    });
    assert.equal(mismatchCheck.ok, false);
    if (!mismatchCheck.ok) assert.equal(mismatchCheck.code, "webui_project_account_mismatch");

    const validBinding = projectStore.touchVerified(unverifiedBinding.id, {
      verifiedAccountIdentitySha256: "2".repeat(64),
      accountIdentityAssurance: "verified",
    })!;
    const okCheck = validateRouteProjectBinding({
      database: db,
      bindingId: validBinding.id,
      expectedBrowserProfileId: "prof-delta",
      expectedWorkspaceProjectId: projectId,
    });
    assert.equal(okCheck.ok, true);

    // #17 & #18: ensureBinding live-reverifies active binding & refreshBinding fails closed when instructions undefined or sharing drifts
    let liveVerifyPolicy: ObservedWebUiProjectPolicy = {
      status: "verified_project",
      projectKey: "g-p-delta001",
      canonicalUrl: "https://chatgpt.com/g/g-p-delta001/project",
      sharingStatus: "shared",
      memoryMode: "project_only",
      accountIdentitySha256: "2".repeat(64),
      accountIdentityAssurance: "verified",
      instructionsReadable: true,
      managedContextSha256: validBinding.contextPolicySha256,
    };
    let readableInstructions: string | undefined = undefined;
    const driftService = createWebUiProjectService({
      database: db,
      store: projectStore,
      defaultBrowserProfileId: "prof-delta",
      browserAdapter: {
        async inspectTargetProject() { return liveVerifyPolicy; },
        async verifyProject() { return liveVerifyPolicy; },
        async verifyProjectPolicy() { return liveVerifyPolicy; },
        async readProjectInstructions() { return readableInstructions; },
        async writeProjectInstructions() { /* noop */ },
      },
    });
    const ensureDrifted = await driftService.ensureBinding({ workspaceProjectId: projectId, actingPrincipalId: "owner-1" });
    assert.equal(ensureDrifted.ok, false);
    if (!ensureDrifted.ok) assert.equal(ensureDrifted.code, "shared_project_acknowledgement_required");
    assert.equal(projectStore.getById(validBinding.id)?.status, "stale", "drifted active binding must be marked stale");

    // #18: refreshBinding fails closed with webui_project_context_unverifiable when readProjectInstructions returns undefined
    liveVerifyPolicy = { ...liveVerifyPolicy, sharingStatus: "private" };
    readableInstructions = undefined;
    const refreshUnreadable = await driftService.refreshBinding(validBinding.id, { actingPrincipalId: "owner-1" });
    assert.equal(refreshUnreadable.ok, false);
    if (!refreshUnreadable.ok) assert.equal(refreshUnreadable.code, "webui_project_context_unverifiable");

    // Restore valid binding + real managed instructions for subsequent tests
    const desiredBlock = renderManagedProjectContextText({
      bindingId: validBinding.id,
      safeDisplayName: "repo",
      workspaceProjectId: projectId,
    });
    projectStore.updateContextPolicy(validBinding.id, {
      contextPolicyVersion: desiredBlock.version,
      contextPolicySha256: desiredBlock.sha256,
    });
    const restoredBinding = projectStore.touchVerified(validBinding.id, {
      verifiedAuthRevision: p4.authRevision,
      verifiedAccountIdentitySha256: "2".repeat(64),
      accountIdentityAssurance: "verified",
      sharingStatus: "private",
      memoryMode: "project_only",
    })!;

    // #25: Mandatory instruction read/write on attachExistingProject
    const noInstrService = createWebUiProjectService({
      database: db,
      store: projectStore,
      defaultBrowserProfileId: "prof-delta",
      browserAdapter: {
        async inspectTargetProject(): Promise<ObservedWebUiProject> {
          return {
            status: "verified_project",
            projectKey: "g-p-delta001",
            canonicalUrl: "https://chatgpt.com/g/g-p-delta001/project",
            sharingStatus: "private",
            memoryMode: "project_only",
            accountIdentitySha256: "2".repeat(64),
            accountIdentityAssurance: "verified",
          };
        },
      },
    });
    const noInstrAttach = await noInstrService.attachExistingProject({ workspaceProjectId: projectId, actingPrincipalId: "owner-1" });
    assert.equal(noInstrAttach.ok, false);
    if (!noInstrAttach.ok) assert.equal(noInstrAttach.code, "browser_adapter_instructions_unavailable");

    // #26: ensureBinding returns explicit webui_project_verification_pending when binding is verification_pending
    const pendingCheck = await noInstrService.ensureBinding({ workspaceProjectId: projectId, actingPrincipalId: "owner-1" });
    assert.equal(pendingCheck.ok, false);
    if (!pendingCheck.ok) assert.equal(pendingCheck.code, "webui_project_verification_pending");

    // Reactivate binding for route / turn tests
    const activeBinding = projectStore.touchVerified(restoredBinding.id, {
      verifiedAuthRevision: p4.authRevision,
      verifiedAccountIdentitySha256: "2".repeat(64),
      accountIdentityAssurance: "verified",
      sharingStatus: "private",
      memoryMode: "project_only",
    })!;

    // Set up work session + routes + threads
    const deltaCfg = loadConfig({ KONTROL_ALLOWED_ROOTS: repoDir, KONTROL_STATE_DIR: stateDir, KONTROL_AUTH_MODE: "tunnel", KONTROL_POLICY_MODE: "allow" });
    const workspaces = new WorkspaceRegistry(deltaCfg, createWorkspaceStore(db));
    const ws = await workspaces.openWorkspace(repoDir);
    const workSessions = createWorkSessionManager(db);
    const session = workSessions.create({
      workspaceSessionId: ws.workspace.id,
      submittedBy: "owner-1",
      title: "Delta test",
      workflowMode: "kontrol_enforced",
    });
    const routeStore = createReviewRouteStore(db);
    const supervisorRoute = routeStore.configure({
      workSessionId: session.id,
      ownerPrincipalId: "owner-1",
      ownerContextId: "ctx-1",
      enabled: true,
      mode: "isolated_review",
      purpose: "supervisor_transport",
      maxReviewRounds: 3,
      deliveryTransport: "native_cdp",
      browserProfileId: "prof-delta",
      webuiProjectBindingId: activeBinding.id,
      webuiProjectBindingRevision: activeBinding.revision,
    });

    // #27: createHandoff rejects purpose === "supervisor_transport" BEFORE incrementing admittedReviewRounds
    assert.throws(() => routeStore.createHandoff({
      routeId: supervisorRoute.id,
      workSessionId: session.id,
      submissionId: "sub-1",
      reviewEpoch: 1,
      snapshotKind: "filesystem",
      snapshotRef: `fs:${"0".repeat(64)}`,
      diffSha256: "d".repeat(64),
      roundNumber: 1,
    }), /purpose "supervisor_transport"/i);
    assert.equal(routeStore.getRouteBySession(session.id)?.admittedReviewRounds, 0);

    // #23 & #24: active-reference check catches dispatch_state='dispatched' & syncProjectContext refuses remote write
    const missionLedger = createMissionLedger(db);
    const mission = missionLedger.createMission({
      workSessionId: session.id,
      workspaceSessionId: ws.workspace.id,
      objective: "Delta test mission",
      acceptanceCriteria: [{ description: "Passes", verificationType: "manual_review" }],
      baselineKind: "filesystem",
      baselineRef: `fs:${"0".repeat(64)}`,
    });
    const supRuns = createSupervisorRuns(db);
    const supRun = supRuns.create({
      workSessionId: session.id,
      workspaceSessionId: ws.workspace.id,
      missionId: mission.id,
      decisionMode: "webui_guarded",
    });
    db.db.insert(supervisorModelDecisions).values({
      id: "smd_delta_dispatched",
      supervisorRunId: supRun.id,
      workSessionId: session.id,
      missionId: mission.id,
      supervisorRevision: 1,
      cycleNumber: 1,
      submissionId: "sub-1",
      reviewEpoch: 1,
      decisionMode: "webui_guarded",
      provider: "webui",
      endpointIdentity: "chatgpt-webui",
      model: "webui-active",
      promptSchemaVersion: "v1",
      inputSha256: "e".repeat(64),
      logicalRequestKey: "req-delta-1",
      dispatchState: "dispatched",
      createdAt: now,
      updatedAt: now,
    }).run();
    // Pause route so only the dispatched decision keeps the binding referenced
    routeStore.setStatus({ workSessionId: session.id, status: "paused" });
    const refReason = projectStore.getActiveReferenceReason(activeBinding.id);
    assert.ok(refReason && refReason.includes("smd_delta_dispatched"), `expected dispatched decision reference, got ${refReason}`);
    assert.equal(projectStore.detach(activeBinding.id).detached, false);

    let remoteWriteCalled = false;
    const fencedSyncService = createWebUiProjectService({
      database: db,
      store: projectStore,
      defaultBrowserProfileId: "prof-delta",
      browserAdapter: {
        async inspectTargetProject() { return liveVerifyPolicy; },
        async readProjectInstructions() { return desiredBlock.block; },
        async writeProjectInstructions() { remoteWriteCalled = true; },
      },
    });
    const syncBlocked = await fencedSyncService.syncProjectContext({ bindingId: activeBinding.id, actingPrincipalId: "owner-1" });
    assert.equal(syncBlocked.ok, false);
    if (!syncBlocked.ok) assert.equal(syncBlocked.code, "webui_project_in_use");
    assert.equal(remoteWriteCalled, false, "syncProjectContext must NEVER write remotely while binding has active references");

    // Re-activate route for #15, #16, #29 dispatcher & turn-authority tests
    routeStore.setStatus({ workSessionId: session.id, status: "active" });
    const outbox = createDispatchOutbox(db);
    const threads = createReviewThreadStore(db);
    const jobs = createReviewerJobStore(db);
    const thread = threads.ensureAutomatedTransportBinding({
      routeId: supervisorRoute.id,
      reviewerPrincipalId: "webui-reviewer",
      browserProfileId: "prof-delta",
    });
    const msg = threads.queueSupervisorDecision({
      threadId: thread.id,
      decisionId: "smd_delta_dispatched",
      payload: {
        version: 1,
        decisionId: "smd_delta_dispatched",
        inputSha256: "e".repeat(64),
        supervisorRevision: 1,
        submissionId: "sub-1",
        reviewEpoch: 1,
      },
    })!;

    // #16: authorizeWebUiTurn rejects Project-bound attempt missing projectPolicyReceiptSha256
    const claimForAuth = jobs.claim({ messageId: msg.id, profileId: "prof-delta", browserGeneration: p4.generation })!;
    assert.ok(claimForAuth);
    jobs.transition({ attemptId: claimForAuth.attemptId, leaseToken: claimForAuth.leaseToken, profileId: "prof-delta", browserGeneration: p4.generation, nextStatus: "browser_ready" });
    jobs.transition({ attemptId: claimForAuth.attemptId, leaseToken: claimForAuth.leaseToken, profileId: "prof-delta", browserGeneration: p4.generation, nextStatus: "dispatching" });
    jobs.transition({ attemptId: claimForAuth.attemptId, leaseToken: claimForAuth.leaseToken, profileId: "prof-delta", browserGeneration: p4.generation, nextStatus: "prompt_accepted" });
    const missingReceipt = authorizeWebUiTurn({
      database: db,
      attemptId: claimForAuth.attemptId,
      authenticatedPrincipalId: "webui-reviewer",
      expectedProtocol: "kontrol.webui-supervisor-decision.v1",
      workSessionId: session.id,
      resourceId: "smd_delta_dispatched",
    });
    assert.equal(missingReceipt.ok, false);
    if (!missingReceipt.ok) assert.equal(missingReceipt.code, "project_policy_receipt_missing");

    // Stamping receipt makes authorizeWebUiTurn pass!
    jobs.recordProjectPolicyReceipt!({
      attemptId: claimForAuth.attemptId,
      leaseToken: claimForAuth.leaseToken,
      profileId: "prof-delta",
      browserGeneration: p4.generation,
      receiptSha256: computeProjectPolicyReceipt({
        projectKey: activeBinding.webuiProjectKey!,
        bindingId: activeBinding.id,
        bindingRevision: activeBinding.revision,
        contextPolicyVersion: activeBinding.contextPolicyVersion,
        contextPolicySha256: activeBinding.contextPolicySha256,
        profileId: "prof-delta",
        browserGeneration: p4.generation,
        profileAuthRevision: p4.authRevision,
        accountIdentitySha256: "2".repeat(64),
        conversationPolicy: "fresh",
      }),
    });
    const withReceipt = authorizeWebUiTurn({
      database: db,
      attemptId: claimForAuth.attemptId,
      authenticatedPrincipalId: "webui-reviewer",
      expectedProtocol: "kontrol.webui-supervisor-decision.v1",
      workSessionId: session.id,
      resourceId: "smd_delta_dispatched",
    });
    assert.equal(withReceipt.ok, true);

    // #15 & #29: Dispatcher with requireQualifiedToolSurface suspends on 'unknown',
    // resumes via resumeSuspendedByReason, then blocks on live verifyWebUiProjectPolicy drift BEFORE createFreshTurnTarget!
    jobs.settleForSupervisorDecision({ decisionId: "smd_delta_dispatched" });
    const msg2 = threads.queueSupervisorDecision({
      threadId: thread.id,
      decisionId: "smd_delta_2",
      payload: {
        version: 1,
        decisionId: "smd_delta_2",
        inputSha256: "f".repeat(64),
        supervisorRevision: 2,
        submissionId: "sub-2",
        reviewEpoch: 2,
      },
    })!;
    outbox.enqueue({
      eventType: "reviewer.browser_turn.ready",
      aggregateId: msg2.id,
      aggregateRevision: msg2.revision,
      payload: {
        messageId: msg2.id,
        threadId: thread.id,
        profileId: "prof-delta",
        routeEpoch: thread.routeEpoch,
        revision: msg2.revision,
        conversationPolicy: "fresh",
      },
    });
    let toolSurfaceState: "unknown" | "qualified" = "unknown";
    let freshTargetCreated = false;
    let verifyPolicyCalls = 0;
    const mockBrowser = {
      profiles,
      async ensureProfileReady() { return profiles.get("prof-delta")!; },
      async verifyWebUiProjectPolicy(): Promise<ObservedWebUiProjectPolicy> {
        verifyPolicyCalls += 1;
        return {
          status: "verified_project",
          projectKey: activeBinding.webuiProjectKey!,
          canonicalUrl: activeBinding.webuiProjectUrl!,
          sharingStatus: "shared", // drifted!
          memoryMode: "project_only",
          accountIdentitySha256: "2".repeat(64),
          accountIdentityAssurance: "verified",
          instructionsReadable: true,
          managedContextSha256: activeBinding.contextPolicySha256,
        };
      },
      async createFreshTurnTarget() {
        freshTargetCreated = true;
        throw new Error("must not create fresh target when live policy verification failed");
      },
    } as unknown as ReviewerBrowserController;

    const dispatcher = createReviewerTurnDispatcher({
      outbox,
      jobs,
      browser: mockBrowser,
      checkToolSurfaceAssurance: () => toolSurfaceState,
      requireQualifiedToolSurface: true,
    });
    dispatcher.start();
    await dispatcher.drainOnce();
    const suspendedRow = db.sqlite.prepare("select status, last_error from dispatch_outbox where aggregate_id = ?").get(msg2.id) as { status: string; last_error: string } | undefined;
    assert.equal(suspendedRow?.status, "suspended");
    assert.equal(suspendedRow?.last_error, "webui_tool_surface_unavailable");
    assert.equal(verifyPolicyCalls, 0);

    // Now qualify tool surface and resume suspended turns -> live verifyWebUiProjectPolicy runs and blocks before createFreshTurnTarget!
    toolSurfaceState = "qualified";
    const resumed = outbox.resumeSuspendedByReason("reviewer.browser_turn.ready", "webui_tool_surface_unavailable");
    assert.equal(resumed, 1);
    await dispatcher.drainOnce();
    assert.equal(verifyPolicyCalls, 1, "live verifyWebUiProjectPolicy must run before createFreshTurnTarget");
    assert.equal(freshTargetCreated, false, "must NOT create fresh target when live policy drifted");
    await dispatcher.stopAndDrain();
    db.close();
  }

  // =========================================================================
  // #19: ChatGptProjectDriver generic composer without Project DOM -> identity_ambiguous
  // =========================================================================
  {
    const mockCdp = {
      async send(method: string) {
        if (method === "Runtime.evaluate") {
          return {
            result: {
              value: {
                url: "https://chatgpt.com/g/g-p-fakeproj01/project",
                title: "ChatGPT",
                loginWall: false,
                hasProjectSurface: false, // generic composer only, NO project controls
                memoryMode: "unknown",
                sharingStatus: "unknown",
                safeAccountId: "",
              },
            },
          };
        }
        return {};
      },
    } as unknown as CdpClient;
    const driver = createChatGptProjectDriver(mockCdp, "sess-1");
    const observed = await driver.inspectCurrentProject();
    assert.equal(observed.status, "identity_ambiguous", "generic composer without Project DOM controls must NOT verify as project");
  }

  // =========================================================================
  // #20: git_show without path on webuiAutomation=true omits --stat
  // =========================================================================
  {
    const gitRepo = join(root, "git-show-repo");
    const gitState = join(root, "git-show-state");
    mkdirSync(gitRepo, { recursive: true });
    mkdirSync(gitState, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: gitRepo });
    writeFileSync(join(gitRepo, "app.ts"), "export const x = 1;\n");
    writeFileSync(join(gitRepo, ".env"), "SECRET=supersecretvalue123456\n");
    mkdirSync(join(gitRepo, "secrets"), { recursive: true });
    writeFileSync(join(gitRepo, "secrets", "server.pem"), "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n");
    execFileSync("git", ["add", "."], { cwd: gitRepo });
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "initial commit"], { cwd: gitRepo });

    const db = openDatabase(gitState);
    const gitCfg = loadConfig({ KONTROL_ALLOWED_ROOTS: root, KONTROL_STATE_DIR: gitState, KONTROL_AUTH_MODE: "tunnel", KONTROL_POLICY_MODE: "allow" });
    const workspaces = new WorkspaceRegistry(gitCfg, createWorkspaceStore(db));
    const ws = await workspaces.openWorkspace(gitRepo);
    const workSessions = createWorkSessionManager(db);
    const wsSession = workSessions.create({
      workspaceSessionId: ws.workspace.id,
      submittedBy: "owner-1",
      title: "git_show test",
    });
    const profiles = createReviewerBrowserProfileStore(db, gitState);
    const prof = profiles.create({ id: "prof-git", ownerPrincipalId: "owner-1" });
    const profAuthed = profiles.completeAuthentication({ profileId: "prof-git", expectedGeneration: prof.generation });
    const routeStore = createReviewRouteStore(db);
    const route = routeStore.configure({
      workSessionId: wsSession.id,
      ownerPrincipalId: "owner-1",
      ownerContextId: "ctx-git",
      enabled: true,
      mode: "isolated_review",
      maxReviewRounds: 3,
      deliveryTransport: "native_cdp",
      browserProfileId: "prof-git",
    });
    const threads = createReviewThreadStore(db);
    const thread = threads.ensureAutomatedTransportBinding({
      routeId: route.id,
      reviewerPrincipalId: "webui-reviewer",
      browserProfileId: "prof-git",
    });
    const jobs = createReviewerJobStore(db);
    const msg = threads.queueSupervisorDecision({
      threadId: thread.id,
      decisionId: "dec-git-1",
      payload: { version: 1, decisionId: "dec-git-1", inputSha256: "a".repeat(64), supervisorRevision: 1, submissionId: "s1", reviewEpoch: 1 },
    })!;
    const claim = jobs.claim({ messageId: msg.id, profileId: "prof-git", browserGeneration: profAuthed.generation })!;
    jobs.transition({ attemptId: claim.attemptId, leaseToken: claim.leaseToken, profileId: "prof-git", browserGeneration: profAuthed.generation, nextStatus: "browser_ready" });
    jobs.transition({ attemptId: claim.attemptId, leaseToken: claim.leaseToken, profileId: "prof-git", browserGeneration: profAuthed.generation, nextStatus: "dispatching" });
    jobs.transition({ attemptId: claim.attemptId, leaseToken: claim.leaseToken, profileId: "prof-git", browserGeneration: profAuthed.generation, nextStatus: "prompt_accepted" });

    const cfg = loadConfig({ KONTROL_ALLOWED_ROOTS: root, KONTROL_STATE_DIR: gitState, KONTROL_AUTH_MODE: "tunnel", KONTROL_POLICY_MODE: "allow" });
    const eventStore = createEventStore(db);
    const policyEngine = createPolicyEngine(cfg.policy);
    const approvalRequests = createApprovalRequestManager(db);
    const policyEnforcer = createPolicyEnforcer(policyEngine, eventStore);
    const checkpoints = createReviewCheckpointManager();
    const continuationManager = createContinuationManager(db);
    const agentRegistry = createAgentRegistryManager(db);
    const gitMissionLedger = createMissionLedger(db);
    const reviewWorkflow = createReviewWorkflowService({
      workSessions,
      reviewCheckpoints: checkpoints,
      eventStore,
      continuationManager,
      missionLedger: gitMissionLedger,
      agentRegistry,
      db,
    });
    const server = createMcpServer(
      cfg, workspaces, checkpoints, new ProcessSessionManager(),
      workSessions, agentRegistry, eventStore, continuationManager,
      undefined, policyEngine, policyEnforcer, approvalRequests, gitMissionLedger,
      { authenticatedRole: "reviewer", authenticatedPrincipalId: "webui-reviewer", authSource: "webui_reviewer_token", webuiAutomation: true },
      reviewWorkflow, new Map() as any, undefined, createSupervisorRuns(db),
      undefined, undefined, db, undefined, undefined, undefined, undefined, routeStore,
      undefined, undefined, undefined, undefined, threads, jobs,
    );
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "git-show-webui", version: "1.0.0" });
    await Promise.all([server.connect(serverT), client.connect(clientT)]);
    const res = await client.callTool({
      name: "git_show",
      arguments: { workspaceId: ws.workspace.id, deliveryId: claim.attemptId, revision: "HEAD" },
    });
    const text = (res.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
    assert.ok(text.includes("initial commit"), "commit metadata should still be visible");
    assert.ok(!text.includes(".env"), `git_show without path must NOT leak .env in --stat: ${text}`);
    assert.ok(!text.includes("server.pem"), `git_show without path must NOT leak server.pem in --stat: ${text}`);
    await client.close();
    await server.close();
    db.close();
  }

  // =========================================================================
  // #21 & #22: Nested-template classifier precedence & zero process.env reads
  // =========================================================================
  {
    for (const protectedPath of [
      ".aws/.env.example",
      ".kontrol/.env.sample",
      ".ssh/.env.template",
      ".git/config",
      ".config/gh/hosts.yml",
      ".config/glab-cli/config.yml",
      ".terraform.d/credentials.tfrc.json",
      ".docker/config.json",
    ]) {
      assert.equal(isCloudProtectedPath(protectedPath), true, `${protectedPath} MUST be protected`);
    }
    assert.equal(isCloudProtectedPath("docs/.env.example"), false, "docs/.env.example remains allowed");
    assert.equal(isCloudProtectedPath("docs/.env.example", ["docs/.env.*"]), true, "explicit operator extraProtectedPaths overrides template exemption");
    const projSrc = readFileSync(join(process.cwd(), "src", "review-browser", "webui-cloud-projection.ts"), "utf8");
    assert.ok(!projSrc.includes("process.env"), "webui-cloud-projection.ts must not read process.env directly");
  }

  console.log("webui-projects/delta-regressions.test.ts: all assertions passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
