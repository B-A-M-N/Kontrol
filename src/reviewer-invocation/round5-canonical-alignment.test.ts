/**
 * K-WAKE Round 5 — Canonical Authority Alignment & Production Composition
 * Regression Matrix (K-WAKE-R5-001 through K-WAKE-R5-017).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { openDatabase } from "../db/client.js";
import { loadConfig } from "../config.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { ProcessSessionManager } from "../process-sessions.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createEventStore } from "../event-log.js";
import { createContinuationManager } from "../continuation.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createPolicyEngine } from "../policy.js";
import { createPolicyEnforcer } from "../policy-enforcement.js";
import { createApprovalRequestManager } from "../approval-requests.js";
import { createMissionLedger } from "../mission-ledger.js";
import { createAgentMessageManager } from "../agent-messages.js";
import { createSupervisorRuns } from "../supervisor-runs.js";
import { createSupervisorModelDecisionStore } from "../supervisor-model/decision-store.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createMcpServer } from "../mcp/workspace-server.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import { createServer } from "../server.js";
import { runReviewerCli } from "../cli/reviewer-cli.js";
import { resolveTestGitIdentity } from "../test-git-identity.js";
import { createWebUiSupervisorCoordinator } from "../supervisor/webui-coordinator.js";
import {
  deriveWebUiSubjectFingerprint,
  readCurrentWebUiSubjectMaterial,
  resolveExternalReviewerQualificationSubject,
} from "../qualification/runtime-qualification.js";
import { computeCanonicalExternalReviewerCatalogFingerprint } from "./catalog-descriptor.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { createInvocationInspectionService } from "./inspection-service.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createInvocationSettlementService } from "./settlement-service.js";
import { ScopedTransportCredentialStore } from "./transport-credentials.js";
import { ReviewerTransportConfigRegistry } from "./transports.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r5-"));

async function connectClient(
  deps: Parameters<typeof createMcpServer>,
  connectionContext: ConnectionContext,
) {
  const args = [...deps] as Parameters<typeof createMcpServer>;
  args[13] = connectionContext;
  const server = createMcpServer(...args);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "kwake-r5-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

try {
  const repoDir = join(tmpRoot, "repo");
  const stateDir = join(tmpRoot, "state");
  const gitId = resolveTestGitIdentity();
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["config", "user.email", gitId.email], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", gitId.name], { cwd: repoDir });
  writeFileSync(join(repoDir, "auth.ts"), "export const ok = true;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  const config = loadConfig({
    KONTROL_ALLOWED_ROOTS: repoDir,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "r5-reviewer-secret-not-owner",
    KONTROL_OAUTH_OWNER_TOKEN: "r5-canonical-owner-token-9999",
  });
  const db = openDatabase(stateDir);
  const workspaces = new WorkspaceRegistry(config, new SqliteWorkspaceStore(db));
  const reviewCheckpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(stateDir, "snapshots") });
  const processSessions = new ProcessSessionManager();
  const workSessions = createWorkSessionManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const eventStore = createEventStore(db);
  const continuationManager = createContinuationManager(db);
  const dispatchOutbox = createDispatchOutbox(db);
  const policyEngine = createPolicyEngine(config.policy);
  const approvalRequests = createApprovalRequestManager(db);
  const policyEnforcer = createPolicyEnforcer(policyEngine, eventStore);
  const missionLedger = createMissionLedger(db);
  const agentMessages = createAgentMessageManager(db);
  const supervisorRuns = createSupervisorRuns(db);
  const modelDecisions = createSupervisorModelDecisionStore(db);
  const reviewRoutes = createReviewRouteStore(db);
  const reviewWorkflow = createReviewWorkflowService({
    workSessions, eventStore, continuationManager, agentRegistry, db,
    workspaces, reviewCheckpoints, missionLedger, supervisorRuns, dispatchOutbox, reviewRoutes,
  });

  const ws = (await workspaces.openWorkspace(repoDir)).workspace;
  await reviewCheckpoints.initializeWorkspace({ workspaceId: ws.id, root: ws.root });
  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const invocations = new ReviewerInvocationStore(db);
  const liveWaiters = { add: () => "w1", remove: () => false, has: () => false };

  const enr = enrollments.create({
    ownerPrincipalId: "owner",
    reviewerPrincipalId: "rev-r5",
    connectorIdentity: "chatgpt-r5",
    provider: "chatgpt",
    transport: "scheduled_pull",
    allowedWorkspaceIds: [ws.id],
    capabilities: [
      "claim_review",
      "inspect_snapshot",
      "submit_verdict",
      "resolve_consultation",
      "submit_supervisor_decision",
      "acknowledge_approval_notice",
    ],
  });

  const mcpArgs: Parameters<typeof createMcpServer> = [
    config, workspaces, reviewCheckpoints, processSessions, workSessions,
    agentRegistry, eventStore, continuationManager, dispatchOutbox,
    policyEngine, policyEnforcer, approvalRequests, missionLedger,
    undefined, reviewWorkflow, liveWaiters, agentMessages, supervisorRuns,
    undefined, undefined, db, undefined, undefined, undefined, undefined, reviewRoutes,
  ];
  const extClient = await connectClient(mcpArgs, {
    authenticatedRole: "reviewer",
    authSource: "external_reviewer_token",
    effectiveMcpProfile: "external_invocation_reviewer",
    authenticatedPrincipalId: "rev-r5",
    connectorIdentity: "chatgpt-r5",
    externalEnrollmentId: enr.id,
    transportSessionId: "ext-r5-session",
    invocationReviewerCatalog: true,
  });

  try {
    // =========================================================================
    // 1. R5-001, R5-002 & R5-003: Actual PRODUCTION `webui-coordinator.ts` admission
    //    -> MCP get_review_packet (no hash mismatch!) -> canonical inputDeliveredSha256
    //    -> canonical `parseCloudSupervisorDecision` settlement!
    // =========================================================================
    const supSess = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner",
      title: "R5 real coordinator supervisor test",
      completionPolicy: "webui_approval_required",
    });
    const supRoute = reviewRoutes.configure({
      workSessionId: supSess.id,
      ownerPrincipalId: "owner",
      ownerContextId: "owner-ctx",
      enabled: true,
      mode: "isolated_invocation",
      purpose: "supervisor_transport",
      deliveryTransport: "manual",
      reviewerTransport: "scheduled_pull",
      invocationMode: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      enrollmentId: enr.id,
      maxReviewRounds: 3,
    });
    const supMission = missionLedger.createMission({
      workSessionId: supSess.id,
      workspaceSessionId: ws.id,
      objective: "Verify real coordinator packet hash & canonical decision schema",
      acceptanceCriteria: [{ description: "Passes review", priority: "required", verificationType: "manual_review" }],
    });
    writeFileSync(join(repoDir, "auth.ts"), "export const ok = false;\n");
    const snap1 = await reviewCheckpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    await reviewWorkflow.submitForReview({
      workSessionId: supSess.id,
      diff: snap1.patch,
      diffSha256: createHash("sha256").update(snap1.patch).digest("hex"),
      snapshotKind: snap1.snapshotKind,
      snapshotRef: snap1.snapshotRef,
      changedFiles: snap1.files,
      message: "Initial submission for supervisor evaluation",
    });
    const supRun = supervisorRuns.create({
      missionId: supMission.id,
      workSessionId: supSess.id,
      workspaceSessionId: ws.id,
      decisionMode: "webui_guarded",
    });
    supervisorRuns.transition({
      id: supRun.id,
      expectedStatus: supRun.status,
      expectedRevision: supRun.revision,
      nextStatus: "evaluation_pending",
    });

    // Call the ACTUAL production coordinator!
    const coordinator = createWebUiSupervisorCoordinator({
      db,
      workSessions,
      missionLedger,
      supervisorRuns,
      decisionStore: modelDecisions,
      reviewRoutes,
      dispatchOutbox,
    });
    const evalRes = await coordinator.evaluate(supSess.id);
    assert.equal(evalRes.pendingSettlement, true, "production coordinator admits external supervisor invocation without browser thread");

    const supInv = invocations.listByWorkSession(supSess.id).find((i) => i.resourceKind === "supervisor_decision")!;
    assert.ok(supInv, "supervisor invocation created by production coordinator");
    assert.ok(supInv.packetSha256, "supervisor invocation persisted immutable packetSha256 at admission");

    const sClaim = await extClient.client.callTool({
      name: "claim_review_invocation",
      arguments: { invocationId: supInv.id },
    });
    assert.equal(sClaim.isError, undefined, `supervisor claim failed: ${JSON.stringify(sClaim.content)}`);
    const sFence = String((sClaim.structuredContent as Record<string, unknown>).fencingToken);

    // K-WAKE-R5-003: Attempting approval_pending BEFORE get_review_packet MUST fail (input not delivered)!
    const prematureSupApprove = await extClient.client.callTool({
      name: "submit_invocation_supervisor_decision",
      arguments: {
        invocationId: supInv.id,
        fencingToken: sFence,
        decision: "approve",
        rationale: "Premature approval without packet delivery",
      },
    });
    assert.equal(prematureSupApprove.isError, true, "K-WAKE-R5-003: supervisor approval before get_review_packet MUST be denied");

    // K-WAKE-R5-001: get_review_packet succeeds with ZERO packet_integrity_failed!
    const sPktRes = await extClient.client.callTool({
      name: "get_review_packet",
      arguments: { invocationId: supInv.id, fencingToken: sFence },
    });
    assert.equal(sPktRes.isError, undefined, `K-WAKE-R5-001: get_review_packet MUST succeed on coordinator-admitted invocation: ${JSON.stringify(sPktRes.content)}`);
    const decAfterPkt = modelDecisions.getById(supInv.resourceId!)!;
    assert.equal(decAfterPkt.inputDeliveredSha256, decAfterPkt.inputSha256, "K-WAKE-R5-003: get_review_packet records canonical inputDeliveredSha256");

    // K-WAKE-R5-002: Submit correction decision -> parsed via canonical parseCloudSupervisorDecision!
    const sCommit = await extClient.client.callTool({
      name: "submit_invocation_supervisor_decision",
      arguments: {
        invocationId: supInv.id,
        fencingToken: sFence,
        decision: "request_correction",
        rationale: "Restore ok=true in auth.ts",
        requiredActions: ["Restore ok=true in auth.ts"],
      },
    });
    assert.equal(sCommit.isError, undefined, `supervisor decision commit failed: ${JSON.stringify(sCommit.content)}`);
    const decCommitted = modelDecisions.getById(supInv.resourceId!)!;
    assert.equal(decCommitted.dispatchState, "completed");
    assert.equal(decCommitted.normalizedDecision?.decision, "correction_pending", "K-WAKE-R5-002: canonical decision value MUST be correction_pending");
    assert.deepEqual(decCommitted.normalizedDecision?.workOrder?.requiredActions, ["Restore ok=true in auth.ts"]);
    // Verify coordinator.evaluate() NOW consumes the committed canonical decision!
    const nextEval = await coordinator.evaluate(supSess.id);
    assert.equal(nextEval.pendingSettlement, undefined, "K-WAKE-R5-004: production coordinator consumes committed canonical external decision");
    assert.equal(nextEval.decision, "correction_pending");

    // =========================================================================
    // 2. R5-007 & R5-008: Production submit_review_verdict enforces requiredSnapshotFiles
    //    manifest in BOTH preflight AND commit transaction!
    // =========================================================================
    const revSess = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner",
      title: "R5 inspection manifest test",
      completionPolicy: "webui_approval_required",
    });
    reviewRoutes.configure({
      workSessionId: revSess.id,
      ownerPrincipalId: "owner",
      ownerContextId: "owner-ctx",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "scheduled_pull",
      invocationMode: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      enrollmentId: enr.id,
      maxReviewRounds: 3,
    });
    await reviewWorkflow.submitForReview({
      workSessionId: revSess.id,
      diff: snap1.patch,
      diffSha256: createHash("sha256").update(snap1.patch).digest("hex"),
      snapshotKind: snap1.snapshotKind,
      snapshotRef: snap1.snapshotRef,
      changedFiles: snap1.files,
      message: "Changed auth.ts",
    });
    const revInv = invocations.listByWorkSession(revSess.id).find((i) => i.resourceKind === "review")!;
    const rClaim = await extClient.client.callTool({
      name: "claim_review_invocation",
      arguments: { invocationId: revInv.id },
    });
    assert.equal(rClaim.isError, undefined);
    const rFence = String((rClaim.structuredContent as Record<string, unknown>).fencingToken);
    const rPktSha = String((rClaim.structuredContent as Record<string, unknown>).packetSha256);

    const rPkt = await extClient.client.callTool({
      name: "get_review_packet",
      arguments: { invocationId: revInv.id, fencingToken: rFence },
    });
    assert.equal(rPkt.isError, undefined);

    // K-WAKE-R5-007: Approving WITHOUT inspecting changed `auth.ts` MUST FAIL!
    const deniedManifest = await extClient.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        invocationId: revInv.id,
        fencingToken: rFence,
        packetSha256: rPktSha,
        verdict: "approve",
        comments: "Approved without reading auth.ts",
      },
    });
    assert.equal(deniedManifest.isError, true, "K-WAKE-R5-007: approval without inspecting changed auth.ts MUST be denied");

    // Inspect `auth.ts` -> now approval succeeds and passes commit-time manifest revalidation!
    const rFile = await extClient.client.callTool({
      name: "read_review_snapshot",
      arguments: {
        invocationId: revInv.id,
        fencingToken: rFence,
        snapshotRef: snap1.snapshotRef,
        relativePath: "auth.ts",
      },
    });
    assert.equal(rFile.isError, undefined);

    const okManifest = await extClient.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        invocationId: revInv.id,
        fencingToken: rFence,
        packetSha256: rPktSha,
        verdict: "approve",
        comments: "Inspected auth.ts and verified",
      },
    });
    assert.equal(okManifest.isError, undefined, `K-WAKE-R5-007: approval after inspecting required file should succeed: ${JSON.stringify(okManifest.content)}`);
  } finally {
    await extClient.close();
  }

  // =========================================================================
  // 3. R5-005 & R5-006: Full-server `createServer` owner-auth matrix + real CLI!
  // =========================================================================
  {
    const srvStateDir = join(tmpRoot, "srv-state");
    const baseCfg = loadConfig({
      KONTROL_ALLOWED_ROOTS: repoDir,
      KONTROL_STATE_DIR: srvStateDir,
      KONTROL_AUTH_MODE: "tunnel",
      KONTROL_PUBLIC_BASE_URL: "https://kontrol.example.test",
      KONTROL_PORT: "0",
      KONTROL_HOST: "127.0.0.1",
      KONTROL_ALLOWED_HOSTS: "127.0.0.1,localhost",
      KONTROL_TUNNEL_REVIEWER_SECRET: "tunnel-rev-secret-not-owner",
      KONTROL_OAUTH_OWNER_TOKEN: "true-owner-token-r5-secret",
      KONTROL_ACP_AGENT_SECRET: "a".repeat(64),
      KONTROL_ACP_REVIEWER_SECRET: "b".repeat(64),
      KONTROL_ACP_ADAPTER_SECRET: "c".repeat(64),
    });
    const fullCfg = {
      ...baseCfg,
      publicMcp: {
        enabled: true as const,
        bindHost: "127.0.0.1",
        port: 0,
        edgeOAuthSurfaceMaxPerMinute: 60,
        edgeMcpMaxPerMinute: 240,
        edgeAuthorizeMaxAttemptsPerWindow: 20,
      },
    };
    const srv = await createServer(fullCfg);
    const ownerHttp = srv.app.listen(0, "127.0.0.1");
    const publicHttp = srv.publicApp!.listen(0, "127.0.0.1");
    await Promise.all([
      new Promise<void>((resolve) => ownerHttp.once("listening", resolve)),
      new Promise<void>((resolve) => publicHttp.once("listening", resolve)),
    ]);
    const ownerPort = (ownerHttp.address() as { port: number }).port;
    const publicPort = (publicHttp.address() as { port: number }).port;
    const ownerBaseUrl = `http://127.0.0.1:${ownerPort}`;
    const publicBaseUrl = `http://127.0.0.1:${publicPort}`;

    try {
      const srvDb = openDatabase(srvStateDir);
      const srvEnrs = new ExternalReviewerEnrollmentStore(srvDb);
      const ownerEnr = srvEnrs.create({
        ownerPrincipalId: "owner",
        reviewerPrincipalId: "rev-cli",
        connectorIdentity: "chatgpt-cli",
        provider: "chatgpt",
        transport: "scheduled_pull",
        allowedWorkspaceIds: ["ws_1"],
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
      });
      const otherOwnerEnr = srvEnrs.create({
        ownerPrincipalId: "other-owner",
        reviewerPrincipalId: "rev-other",
        connectorIdentity: "chatgpt-other",
        provider: "chatgpt",
        transport: "scheduled_pull",
        allowedWorkspaceIds: ["ws_1"],
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
      });
      const ownerEx = srvEnrs.issueCredentialExchange(ownerEnr.id)!;
      const otherEx = srvEnrs.issueCredentialExchange(otherOwnerEnr.id)!;

      // Reviewer secret MUST BE DENIED (401)!
      const revSecretRes = await fetch(`${ownerBaseUrl}/api/reviewer/credentials/redeem`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-kontrol-reviewer-secret": "tunnel-rev-secret-not-owner",
          "x-kontrol-principal-id": "owner",
        },
        body: JSON.stringify({ exchangeHandle: ownerEx.exchangeHandle }),
      });
      assert.equal(revSecretRes.status, 401, "K-WAKE-R5-005: tunnelReviewerSecret MUST NOT grant owner admin access");

      // External `krv_` bearer token MUST BE DENIED (401)!
      const extTokenRes = await fetch(`${ownerBaseUrl}/api/reviewer/credentials/redeem`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer krv_00000000000000000000000000000000",
        },
        body: JSON.stringify({ exchangeHandle: ownerEx.exchangeHandle }),
      });
      assert.equal(extTokenRes.status, 401, "K-WAKE-R5-005: external krv_ token MUST NOT grant owner admin access");

      // Public listener MUST NOT mount admin route!
      const pubRes = await fetch(`${publicBaseUrl}/api/reviewer/credentials/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer true-owner-token-r5-secret" },
        body: JSON.stringify({ exchangeHandle: ownerEx.exchangeHandle }),
      });
      assert.ok(pubRes.status === 401 || pubRes.status === 404, "K-WAKE-R5-005: public listener must not expose admin route");

      // Valid owner token with spoofed `x-kontrol-principal-id: other-owner`
      // header: the unsigned header MUST be ignored — authorization derives
      // solely from the owner token (K20-OBS-2: the static owner token is the
      // machine owner with global-recovery authority, so it may redeem ANY
      // enrollment's exchange handle; the spoofed header neither grants nor
      // changes that). The negative cases above already pin that reviewer
      // secrets, krv_ tokens, and unauthenticated calls get 401.
      const spoofedHeaderRes = await fetch(`${ownerBaseUrl}/api/reviewer/credentials/redeem`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer true-owner-token-r5-secret",
          "x-kontrol-principal-id": "other-owner",
        },
        body: JSON.stringify({ exchangeHandle: otherEx.exchangeHandle }),
      });
      assert.equal(spoofedHeaderRes.status, 200, "K-WAKE-R5-005/K20-OBS-2: unsigned x-kontrol-principal-id header MUST be ignored — authorization derives from the owner token alone (global-recovery authority may redeem any enrollment)");

      // Real CLI with true owner token succeeds against REAL createServer!
      const cliOut: string[] = [];
      const tokenPath = join(tmpRoot, "r5-cli.token");
      const code = await runReviewerCli(
        ["credential", "redeem", "--exchange-stdin", "--out-file", tokenPath, "--enrollment-id", ownerEnr.id, "--json"],
        {
          baseUrl: ownerBaseUrl,
          stateDir: srvStateDir,
          ownerToken: "true-owner-token-r5-secret",
          stdinText: ownerEx.exchangeHandle,
          stdout: (s) => cliOut.push(s),
          stderr: (s) => cliOut.push(s),
        },
      );
      assert.equal(code, 0, `K-WAKE-R5-006: CLI redemption against real createServer failed: ${cliOut.join("\n")}`);
      assert.ok(readFileSync(tokenPath, "utf8").trim().startsWith("krv_"));
      if (process.platform !== "win32") assert.equal(statSync(tokenPath).mode & 0o777, 0o600);
      srvDb.close();
    } finally {
      await new Promise<void>((resolve) => ownerHttp.close(() => resolve()));
      await new Promise<void>((resolve) => publicHttp.close(() => resolve()));
      await srv.close();
    }
  }

  // =========================================================================
  // 4. R5-009, R5-012, R5-013, R5-014, R5-016 & R5-017:
  //    Mandatory consultation outbox, atomic credential rebind rejection,
  //    fail-closed broker, canonical catalog & transport-cred qualification!
  // =========================================================================
  {
    const inspSvc = createInvocationInspectionService({ db, reviewRoutes, reviewCheckpoints, workspaces, workSessions });
    const noOutboxSettle = createInvocationSettlementService({
      db, reviewRoutes, workspaces, workSessions, reviewWorkflow, inspectionService: inspSvc, agentMessages,
      // Intentionally omit dispatchOutbox!
    });
    const noOutboxRes = noOutboxSettle.resolveConsultation({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r5",
      connectionContext: { authenticatedRole: "reviewer", authenticatedPrincipalId: "rev-r5", connectorIdentity: "chatgpt-r5", externalEnrollmentId: enr.id },
      invocationId: "inv_missing",
      fencingToken: "fence_missing",
      replyBody: "Yes",
    });
    assert.equal(noOutboxRes.ok, false);
    if (!noOutboxRes.ok) assert.equal(noOutboxRes.code, "consultation_authority_unavailable");

    // K-WAKE-R5-012: Silent credential rebinding MUST throw!
    const credStore = new ScopedTransportCredentialStore(stateDir);
    const tcfgReg = new ReviewerTransportConfigRegistry(db);
    const cfg1 = tcfgReg.register({
      ownerPrincipalId: "owner",
      config: { kind: "https_webhook", providerAdapterId: "claude_routines", endpointRef: "https://hooks.example.com/a", credentialRef: "tcred_r5_bind" },
    });
    const ref1 = credStore.put({
      id: "tcred_r5_bind",
      ownerPrincipalId: "owner",
      transportConfigId: cfg1.id,
      providerAdapterId: "claude_routines",
      permittedOrigin: "https://hooks.example.com",
      secretValue: "secret-v1",
    });
    assert.equal(ref1.generation, 1);
    assert.throws(() => credStore.put({
      id: "tcred_r5_bind",
      ownerPrincipalId: "owner",
      transportConfigId: "tcfg_other",
      providerAdapterId: "claude_routines",
      permittedOrigin: "https://hooks.example.com",
      secretValue: "secret-rebind",
    }), /transport_credential_rebind_forbidden/, "K-WAKE-R5-012: silent credential rebind MUST be rejected");

    // K-WAKE-R5-013, R5-016 & R5-017: Scoped credential rotation invalidates qualification fingerprint!
    db.sqlite.prepare("update external_reviewer_enrollments set transport_config_id = ? where id = ?").run(cfg1.id, enr.id);
    const qual1 = resolveExternalReviewerQualificationSubject(db.sqlite, {
      buildId: "build-r5",
      toolSurfaceVersion: "ts-r5",
      enrollmentId: enr.id,
      stateDir,
    });
    assert.equal(qual1.ok, true);
    if (qual1.ok) {
      assert.equal(qual1.subject.reviewerCatalogFingerprint, computeCanonicalExternalReviewerCatalogFingerprint());
      assert.equal(qual1.subject.transportCredentialGeneration, 1);
    }
    // Rotate scoped webhook secret -> generation 2 -> fingerprint MUST change!
    credStore.put({
      id: "tcred_r5_bind",
      ownerPrincipalId: "owner",
      transportConfigId: cfg1.id,
      providerAdapterId: "claude_routines",
      permittedOrigin: "https://hooks.example.com",
      secretValue: "secret-v2",
    });
    const qual2 = resolveExternalReviewerQualificationSubject(db.sqlite, {
      buildId: "build-r5",
      toolSurfaceVersion: "ts-r5",
      enrollmentId: enr.id,
      stateDir,
    });
    assert.equal(qual2.ok, true);
    if (qual1.ok && qual2.ok) {
      assert.equal(qual2.subject.transportCredentialGeneration, 2);
      assert.notEqual(qual2.fingerprint, qual1.fingerprint, "K-WAKE-R5-013: scoped webhook secret rotation MUST invalidate qualification fingerprint");
    }
    // Unknown enrollment fails closed!
    const badQual = resolveExternalReviewerQualificationSubject(db.sqlite, {
      buildId: "build-r5",
      toolSurfaceVersion: "ts-r5",
      enrollmentId: "enr_nonexistent",
      stateDir,
    });
    assert.equal(badQual.ok, false, "K-WAKE-R5-017: unknown enrollment MUST fail closed");

    // K-WAKE-R5-014: Push invocation without enrollmentId fails closed at broker dispatch!
    const unassignedPush = invocations.createOrGet({
      routeId: "route-unassigned",
      routeEpoch: 1,
      resourceId: "res-unassigned-push",
      workSessionId: workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner", title: "Unassigned" }).id,
      workspaceSessionId: ws.id,
      invocationMode: "event_push",
      transport: "https_webhook",
      contextPolicy: "isolated_invocation",
    }).invocation;
    const broker = createReviewerInvocationBroker({ db, invocations, dispatchOutbox });
    const blockedPush = await broker.dispatch(unassignedPush.id);
    assert.equal(blockedPush.outcome.status, "blocked_auth", "K-WAKE-R5-014: unassigned push invocation MUST block before dispatch");
  }

  db.close();
  console.log("round5-canonical-alignment.test.ts: all K-WAKE-R5 assertions passed");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
