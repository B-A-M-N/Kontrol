/**
 * K-WAKE Round 6 — Final Authority & Production Integration Closure Matrix
 * (R6-001 through R6-015).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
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
import { SqliteOAuthStore } from "../oauth-store.js";
import { resolveTestGitIdentity } from "../test-git-identity.js";
import { createWebUiSupervisorCoordinator } from "../supervisor/webui-coordinator.js";
import {
  readCurrentWebUiSubjectMaterial,
  resolveExternalReviewerQualificationSubject,
} from "../qualification/runtime-qualification.js";
import { resolveWebUiSubjectMaterialForContext } from "../qualification/subject-resolver.js";
import { computeCanonicalExternalReviewerCatalogFingerprint } from "./catalog-descriptor.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { createInvocationClaimService } from "./claim-service.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { deriveRequiredInspectionFiles } from "./inspection-manifest.js";
import { createInvocationInspectionService } from "./inspection-service.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createInvocationSettlementService } from "./settlement-service.js";
import { ReviewerTransportConfigRegistry } from "./transports.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r6-"));

async function connectClient(
  deps: Parameters<typeof createMcpServer>,
  connectionContext: ConnectionContext,
) {
  const args = [...deps] as Parameters<typeof createMcpServer>;
  args[13] = connectionContext;
  const server = createMcpServer(...args);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "kwake-r6-test", version: "1.0.0" });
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
  writeFileSync(join(repoDir, "keep.ts"), "export const keep = 1;\n");
  writeFileSync(join(repoDir, "obsolete.ts"), "export const obsolete = true;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  // =========================================================================
  // 1. R6-001: OAuth access tokens MUST NOT be promoted to owner admin unless
  //    they explicitly carry `kontrol:owner` AND zero restricted scopes!
  // =========================================================================
  {
    const srvStateDir = join(tmpRoot, "r6-oauth-state");
    const cfg = loadConfig({
      KONTROL_ALLOWED_ROOTS: repoDir,
      KONTROL_STATE_DIR: srvStateDir,
      KONTROL_AUTH_MODE: "oauth",
      KONTROL_PUBLIC_BASE_URL: "https://kontrol.r6.test",
      KONTROL_PORT: "0",
      KONTROL_HOST: "127.0.0.1",
      KONTROL_ALLOWED_HOSTS: "127.0.0.1,localhost",
      KONTROL_OAUTH_OWNER_TOKEN: "r6-exact-owner-token-secret",
      // K-WAKE-MI-004: the scope-ceiling policy verifies tokens against the
      // server's admissible scopes; this fixture exercises kontrol:owner
      // authority, so declare the full set the server accepts.
      KONTROL_OAUTH_SCOPES: "kontrol,kontrol:owner,kontrol:review",
      KONTROL_ACP_AGENT_SECRET: "a".repeat(64),
      KONTROL_ACP_REVIEWER_SECRET: "b".repeat(64),
      KONTROL_ACP_ADAPTER_SECRET: "c".repeat(64),
    });
    const srv = await createServer(cfg);
    const http = srv.app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => http.once("listening", resolve));
    const baseUrl = `http://127.0.0.1:${(http.address() as { port: number }).port}`;

    try {
      const srvDb = openDatabase(srvStateDir);
      const srvEnrs = new ExternalReviewerEnrollmentStore(srvDb);
      const enr = srvEnrs.create({
        ownerPrincipalId: "owner",
        reviewerPrincipalId: "rev-r6",
        connectorIdentity: "chatgpt-r6",
        provider: "chatgpt",
        transport: "scheduled_pull",
        allowedWorkspaceIds: ["ws_r6"],
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
      });
      const ex1 = srvEnrs.issueCredentialExchange(enr.id)!;

      const oauthStore = new SqliteOAuthStore(srvStateDir);
      const registeredClient = await oauthStore.registerClient({
        client_name: "R6 OAuth Test Client",
        redirect_uris: ["http://127.0.0.1/callback"],
        // K-WAKE-MI-004: a token's scopes must be within its client's durable
        // scope ceiling. This fixture mints owner/reviewer authority tokens
        // directly, so the client declares the full ceiling they use.
        scope: "kontrol kontrol:owner kontrol:review",
      }, ["127.0.0.1"]);
      const futureExp = Math.floor(Date.now() / 1000) + 3600;
      const mint = (raw: string, scopes: string[]) => {
        oauthStore.saveAccessToken(createHash("sha256").update(raw).digest("base64url"), {
          clientId: registeredClient.client_id,
          scopes,
          expiresAt: futureExp,
        });
      };
      mint("tok_ordinary_kontrol", ["kontrol"]);
      mint("tok_reviewer_scoped", ["kontrol:review"]);
      mint("tok_mixed_owner_reviewer", ["kontrol:owner", "kontrol:review"]);
      mint("tok_explicit_owner", ["kontrol:owner"]);
      oauthStore.close();

      // Ordinary `kontrol` OAuth token -> 401
      const rOrdinary = await fetch(`${baseUrl}/api/reviewer/credentials/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok_ordinary_kontrol" },
        body: JSON.stringify({ exchangeHandle: ex1.exchangeHandle }),
      });
      assert.equal(rOrdinary.status, 401, "R6-001: ordinary OAuth token MUST NOT be promoted to owner admin");

      // Reviewer-scoped OAuth token -> 401
      const rRevScope = await fetch(`${baseUrl}/api/reviewer/credentials/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok_reviewer_scoped" },
        body: JSON.stringify({ exchangeHandle: ex1.exchangeHandle }),
      });
      assert.equal(rRevScope.status, 401, "R6-001: reviewer-scoped OAuth token MUST NOT access owner admin routes");

      // Mixed `kontrol:owner` + `kontrol:review` -> 401
      const rMixed = await fetch(`${baseUrl}/api/reviewer/credentials/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok_mixed_owner_reviewer" },
        body: JSON.stringify({ exchangeHandle: ex1.exchangeHandle }),
      });
      assert.equal(rMixed.status, 401, "R6-001: mixed owner+reviewer scoped OAuth token MUST be rejected");

      // Explicit `kontrol:owner`-only OAuth token -> 200
      const rOwner = await fetch(`${baseUrl}/api/reviewer/credentials/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok_explicit_owner" },
        body: JSON.stringify({ exchangeHandle: ex1.exchangeHandle }),
      });
      assert.equal(rOwner.status, 200, "R6-001: explicit kontrol:owner OAuth token succeeds");
      srvDb.close();
    } finally {
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await srv.close();
    }
  }

  // =========================================================================
  // Core domain setup for R6-002..R6-015
  // =========================================================================
  const config = loadConfig({
    KONTROL_ALLOWED_ROOTS: repoDir,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "r6-rev-secret",
    KONTROL_OAUTH_OWNER_TOKEN: "r6-owner-token-fixture",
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
    reviewerPrincipalId: "rev-r6",
    connectorIdentity: "chatgpt-r6",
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

  const inspSvc = createInvocationInspectionService({
    db, reviewRoutes, reviewCheckpoints, workspaces, workSessions,
  });
  const claimSvc = createInvocationClaimService({ db, reviewRoutes });
  const settleSvc = createInvocationSettlementService({
    db, reviewRoutes, workspaces, workSessions, reviewWorkflow,
    inspectionService: inspSvc, agentMessages, supervisorRuns, modelDecisions, dispatchOutbox, eventStore,
  });
  const revCtx: ConnectionContext = {
    authenticatedRole: "reviewer",
    authSource: "external_reviewer_token",
    effectiveMcpProfile: "external_invocation_reviewer",
    authenticatedPrincipalId: "rev-r6",
    connectorIdentity: "chatgpt-r6",
    externalEnrollmentId: enr.id,
    transportSessionId: "ext-r6-session",
    invocationReviewerCatalog: true,
  };

  // =========================================================================
  // 2. R6-002, R6-003, R6-004, R6-005 & R6-011: Supervisor claim-bound input
  //    delivery, redaction omission, mandatory latestSubmission, full-payload
  //    requestFingerprint, and mandatory dispatchOutbox!
  // =========================================================================
  {
    const supSess = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner",
      title: "R6 supervisor hardening",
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
      objective: "R6 supervisor invariants",
      acceptanceCriteria: [{ description: "Clean", priority: "required", verificationType: "manual_review" }],
    });
    const supRun = supervisorRuns.create({
      missionId: supMission.id,
      workSessionId: supSess.id,
      workspaceSessionId: ws.id,
      decisionMode: "webui_guarded",
    });
    const evalRun = supervisorRuns.transition({
      id: supRun.id,
      expectedStatus: supRun.status,
      expectedRevision: supRun.revision,
      nextStatus: "evaluation_pending",
    })!;

    // R6-003: Evaluation input containing secret triggers redaction -> omitted, NO inputDeliveredSha256!
    const secretPayload = JSON.stringify({
      objective: "Leaked key sk-proj-abcdefghijklmnopqrstuvwxyz1234567890",
      apiKey: "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD",
    });
    const secretSha = createHash("sha256").update(secretPayload).digest("hex");
    const secretDec = modelDecisions.createOrGet({
      supervisorRunId: supRun.id,
      workSessionId: supSess.id,
      missionId: supMission.id,
      supervisorRevision: evalRun.revision,
      cycleNumber: 1,
      submissionId: "sub_none_yet",
      reviewEpoch: 1,
      decisionMode: "webui_guarded",
      provider: "external_reviewer",
      endpointIdentity: enr.id,
      model: "chatgpt",
      promptSchemaVersion: "v1",
      inputSha256: secretSha,
      canonicalInputJson: secretPayload,
      logicalRequestKey: `sup:${supRun.id}:secret`,
      inspectionComplete: true,
      inputTruncated: false,
    });
    modelDecisions.recordDispatched(secretDec.id);
    const secretInv = invocations.createOrGet({
      routeId: supRoute.id,
      routeEpoch: supRoute.routeEpoch,
      resourceKind: "supervisor_decision",
      resourceId: secretDec.id,
      resourceRevision: evalRun.revision,
      workSessionId: supSess.id,
      workspaceSessionId: ws.id,
      protocol: "kontrol.webui-supervisor-decision.v1",
      purpose: "supervisor_transport",
      enrollmentId: enr.id,
      invocationMode: "scheduled_pull",
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
    }).invocation;
    const sc1 = claimSvc.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: secretInv.id,
    });
    assert.equal(sc1.ok, true);
    const sp1 = inspSvc.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: secretInv.id,
      fencingToken: sc1.ok ? sc1.fencingToken! : "",
    });
    assert.equal(sp1.ok, true);
    assert.equal(modelDecisions.getById(secretDec.id)?.inputDeliveredSha256, undefined, "R6-003: redacted supervisor packet MUST NOT record inputDeliveredSha256");

    // R6-004: Without `session.latestSubmission`, settlement MUST fail closed with `decision_stale`!
    const noSubRes = settleSvc.submitSupervisorDecision({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: secretInv.id,
      fencingToken: sc1.ok ? sc1.fencingToken! : "",
      decision: "request_correction",
      rationale: "No latest submission yet",
      requiredActions: ["Submit code"],
    });
    assert.equal(noSubRes.ok, false);
    if (!noSubRes.ok) assert.equal(noSubRes.code, "decision_stale", "R6-004: missing latestSubmission MUST fail closed");

    // R6-011: Missing dispatchOutbox MUST fail closed with `supervisor_authority_unavailable`!
    const noOutboxSettle = createInvocationSettlementService({
      db, reviewRoutes, workspaces, workSessions, reviewWorkflow,
      inspectionService: inspSvc, supervisorRuns, modelDecisions,
    });
    const noOutboxRes = noOutboxSettle.submitSupervisorDecision({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: secretInv.id,
      fencingToken: sc1.ok ? sc1.fencingToken! : "",
      decision: "request_correction",
      rationale: "No outbox",
    });
    assert.equal(noOutboxRes.ok, false);
    if (!noOutboxRes.ok) assert.equal(noOutboxRes.code, "supervisor_authority_unavailable", "R6-011: missing dispatchOutbox MUST fail closed");

    // Now record a real submission and test R6-002 (claim-bound delivery) & R6-005 (full canonical fingerprint)
    await reviewWorkflow.submitForReview({
      workSessionId: supSess.id,
      diff: "diff --git a/keep.ts b/keep.ts\n",
      diffSha256: "e".repeat(64),
      snapshotKind: "git",
      snapshotRef: "HEAD",
      message: "Real submission for R6-002/R6-005",
    });
    const sub1 = workSessions.get(supSess.id)!.latestSubmission!;
    const cleanPayload = JSON.stringify({ objective: "Clean input without secrets" });
    const cleanSha = createHash("sha256").update(cleanPayload).digest("hex");
    const cleanDec = modelDecisions.createOrGet({
      supervisorRunId: supRun.id,
      workSessionId: supSess.id,
      missionId: supMission.id,
      supervisorRevision: evalRun.revision,
      cycleNumber: 2,
      submissionId: sub1.id,
      reviewEpoch: sub1.reviewEpoch,
      decisionMode: "webui_guarded",
      provider: "external_reviewer",
      endpointIdentity: enr.id,
      model: "chatgpt",
      promptSchemaVersion: "v1",
      inputSha256: cleanSha,
      canonicalInputJson: cleanPayload,
      logicalRequestKey: `sup:${supRun.id}:clean`,
      inspectionComplete: true,
      inputTruncated: false,
    });
    modelDecisions.recordDispatched(cleanDec.id);
    const cleanInv = invocations.createOrGet({
      routeId: supRoute.id,
      routeEpoch: supRoute.routeEpoch,
      resourceKind: "supervisor_decision",
      resourceId: cleanDec.id,
      resourceRevision: evalRun.revision,
      workSessionId: supSess.id,
      workspaceSessionId: ws.id,
      protocol: "kontrol.webui-supervisor-decision.v1",
      purpose: "supervisor_transport",
      enrollmentId: enr.id,
      invocationMode: "scheduled_pull",
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
    }).invocation;

    // Claim 1 delivers input, then lease expires and Claim 2 takes over WITHOUT fetching packet
    const c1 = claimSvc.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: cleanInv.id,
      leaseMs: 50,
    });
    assert.equal(c1.ok, true);
    const p1 = inspSvc.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: cleanInv.id,
      fencingToken: c1.ok ? c1.fencingToken! : "",
    });
    assert.equal(p1.ok, true);
    assert.equal(modelDecisions.getById(cleanDec.id)?.inputDeliveredSha256, cleanSha);

    // Expire Claim 1 lease and reclaim as Claim 2
    db.sqlite.prepare("update reviewer_invocations set claim_lease_expires_at = '2000-01-01T00:00:00.000Z' where id = ?").run(cleanInv.id);
    const c2 = claimSvc.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: cleanInv.id,
    });
    assert.equal(c2.ok, true);
    const fence2 = c2.ok ? c2.fencingToken! : "";

    // R6-002: Claim 2 CANNOT approve using Claim 1's input delivery!
    const staleApprove = settleSvc.submitSupervisorDecision({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: cleanInv.id,
      fencingToken: fence2,
      decision: "approve",
      rationale: "Reusing claim 1 delivery",
    });
    assert.equal(staleApprove.ok, false);
    if (!staleApprove.ok) assert.equal(staleApprove.code, "supervisor_input_not_delivered_for_claim", "R6-002: approval MUST bind input delivery to current claim generation");

    // R6-005: Conflicting replay with same decision & rationale but different requiredActions MUST fail with settlement_conflict!
    const okCorr = settleSvc.submitSupervisorDecision({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: cleanInv.id,
      fencingToken: fence2,
      decision: "request_correction",
      rationale: "Needs fix",
      requiredActions: ["Fix A"],
    });
    assert.equal(okCorr.ok, true);
    const conflictCorr = settleSvc.submitSupervisorDecision({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: cleanInv.id,
      fencingToken: fence2,
      decision: "request_correction",
      rationale: "Needs fix",
      requiredActions: ["Fix B"],
    });
    assert.equal(conflictCorr.ok, false);
    if (!conflictCorr.ok) assert.equal(conflictCorr.code, "settlement_conflict", "R6-005: differing requiredActions on replay MUST conflict");
  }

  // =========================================================================
  // 3. R6-006 & R6-007: External consultation admission via MCP `post_agent_message`
  //    works WITHOUT browser threads AND persists immutable `packetSha256`!
  // =========================================================================
  {
    const cSess = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner",
      title: "R6 external consultation without browser thread",
      completionPolicy: "webui_approval_required",
    });
    reviewRoutes.configure({
      workSessionId: cSess.id,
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
    const mcpArgs: Parameters<typeof createMcpServer> = [
      config, workspaces, reviewCheckpoints, processSessions, workSessions,
      agentRegistry, eventStore, continuationManager, dispatchOutbox,
      policyEngine, policyEnforcer, approvalRequests, missionLedger,
      undefined, reviewWorkflow, liveWaiters, agentMessages, supervisorRuns,
      undefined, undefined, db, undefined, undefined, undefined, undefined, reviewRoutes,
    ];
    const workerClient = await connectClient(mcpArgs, {
      authenticatedRole: "worker",
      authSource: "worker_token",
      authenticatedPrincipalId: "worker-1",
      workSessionId: cSess.id,
    });
    try {
      const posted = await workerClient.client.callTool({
        name: "post_agent_message",
        arguments: {
          sessionId: cSess.id,
          kind: "clarification_request",
          title: "Need design confirmation",
          body: "Should we drop legacy fallback?",
        },
      });
      assert.equal(posted.isError, undefined, `R6-007: post_agent_message failed without browser thread: ${JSON.stringify(posted.content)}`);
      const cInv = invocations.listByWorkSession(cSess.id).find((i) => i.resourceKind === "consultation");
      assert.ok(cInv, "R6-007: external consultation invocation admitted without browser reviewThreads");
      assert.ok(cInv?.packetSha256 && cInv.packetSha256.length === 64, "R6-006: consultation invocation persists immutable packetSha256 at admission");
    } finally {
      await workerClient.close();
    }
  }

  // =========================================================================
  // 4. R6-008 & R6-009: Deleted-file review manifest does NOT require reading
  //    deleted file from post-snapshot!
  // =========================================================================
  {
    const req = deriveRequiredInspectionFiles({
      changedFiles: [
        { path: "keep.ts", status: "modified" },
        { path: "obsolete.ts", status: "deleted" },
      ],
    });
    assert.deepEqual(req, ["keep.ts"], "R6-008: deleted files must not require post-snapshot file reads");

    // End-to-end deletion-only review approval!
    unlinkSync(join(repoDir, "obsolete.ts"));
    const delSnap = await reviewCheckpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const delSess = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner",
      title: "R6 deletion-only review",
      completionPolicy: "webui_approval_required",
    });
    reviewRoutes.configure({
      workSessionId: delSess.id,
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
      workSessionId: delSess.id,
      diff: delSnap.patch,
      diffSha256: createHash("sha256").update(delSnap.patch).digest("hex"),
      snapshotKind: delSnap.snapshotKind,
      snapshotRef: delSnap.snapshotRef,
      changedFiles: delSnap.files,
      message: "Removed obsolete.ts",
    });
    const delInv = invocations.listByWorkSession(delSess.id).find((i) => i.resourceKind === "review")!;
    const dc = claimSvc.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: delInv.id,
    });
    assert.equal(dc.ok, true);
    const dp = inspSvc.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: delInv.id,
      fencingToken: dc.ok ? dc.fencingToken! : "",
    });
    assert.equal(dp.ok, true);
    // K-WAKE-R7-003: Premature approval of deletion-only review WITHOUT inspecting
    // the full authorized deletion diff via `get_review_submission` MUST BE DENIED!
    const prematureDelVerdict = await settleSvc.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: delInv.id,
      fencingToken: dc.ok ? dc.fencingToken! : "",
      packetSha256: delInv.packetSha256!,
      verdict: "approve",
      comments: "Claimed verified without retrieving deletion diff",
    });
    assert.equal(prematureDelVerdict.ok, false, "R7-003: deletion approval without diff inspection MUST be denied");

    // Now retrieve the exact authorized deletion diff -> records canonical `submission_diff` receipt!
    const delSub = workSessions.get(delSess.id)!.latestSubmission!;
    const delDiffRead = inspSvc.readSubmissionDiff({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: delInv.id,
      fencingToken: dc.ok ? dc.fencingToken! : "",
      workSessionId: delSess.id,
      submissionId: delSub.id,
      reviewEpoch: delSub.reviewEpoch,
      diffSha256: delSub.diffSha256,
    });
    assert.equal(delDiffRead.ok, true, "R7-003: authorized deletion diff read succeeds");

    const dVerdict = await settleSvc.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r6",
      connectionContext: revCtx,
      invocationId: delInv.id,
      fencingToken: dc.ok ? dc.fencingToken! : "",
      packetSha256: delInv.packetSha256!,
      verdict: "approve",
      comments: "Verified deletion diff of obsolete.ts",
    });
    assert.equal(dVerdict.ok, true, `R6-008 & R7-003: deletion-only review approves after authorized diff receipt: ${JSON.stringify(dVerdict)}`);
  }

  // =========================================================================
  // 5. R6-010, R6-012, R6-013, R6-014 & R6-015: Fail-closed push dispatch,
  //    qualification subject-resolver wiring & mandatory transport identity,
  //    authoritative catalog fingerprint, and email_relay deliveryProfileId="global"!
  // =========================================================================
  {
    const tcfgReg = new ReviewerTransportConfigRegistry(db);

    // R6-015: Non-global email_relay deliveryProfileId MUST be rejected!
    assert.throws(() => tcfgReg.register({
      ownerPrincipalId: "owner",
      config: {
        kind: "email_relay",
        recipientRef: "review@example.com",
        deliveryProfileId: "custom-profile",
      },
    }), /unsupported_delivery_profile/, "R6-015: email_relay must only allow deliveryProfileId='global'");

    // R6-010: Push dispatch with missing routeRow fails closed as blocked_auth!
    const whNoTcfgEnr = enrollments.create({
      ownerPrincipalId: "owner",
      reviewerPrincipalId: "rev-wh",
      connectorIdentity: "wh-no-tcfg",
      provider: "claude",
      transport: "https_webhook",
      allowedWorkspaceIds: [ws.id],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });
    const orphanPush = invocations.createOrGet({
      routeId: "route-missing-r6",
      routeEpoch: 1,
      resourceId: "res-orphan-r6",
      workSessionId: workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner", title: "Orphan push" }).id,
      workspaceSessionId: ws.id,
      enrollmentId: whNoTcfgEnr.id,
      invocationMode: "event_push",
      transport: "https_webhook",
      contextPolicy: "isolated_invocation",
    }).invocation;
    const broker = createReviewerInvocationBroker({ db, invocations, dispatchOutbox });
    const blockedOrphan = await broker.dispatch(orphanPush.id);
    assert.equal(blockedOrphan.outcome.status, "blocked_auth", "R6-010: missing routeRow MUST block push dispatch");

    // R6-013: https_webhook enrollment without transportConfigId fails qualification resolution!
    const badWhQual = resolveExternalReviewerQualificationSubject(db.sqlite, {
      buildId: "build-r6",
      toolSurfaceVersion: "ts-r6",
      enrollmentId: whNoTcfgEnr.id,
      stateDir,
    });
    assert.equal(badWhQual.ok, false, "R6-013: https_webhook without transportConfigId MUST fail qualification subject resolution");

    // R6-012: Production subject-resolver delegates to fail-closed external resolver!
    assert.throws(() => resolveWebUiSubjectMaterialForContext({
      db,
      buildId: "build-r6",
      toolSurfaceVersion: "ts-r6",
      context: {
        qualificationId: "qual-r6",
        workspaceSessionId: ws.id,
        provider: "claude",
        conversationMode: "isolated_invocation",
        source: "explicit",
      } as unknown as Parameters<typeof resolveWebUiSubjectMaterialForContext>[0]["context"],
      enrollmentId: whNoTcfgEnr.id,
    }), /qualification_subject_unresolved/, "R6-012: subject-resolver MUST fail closed for unresolved external enrollment");

    // R6-014: Caller-provided reviewerCatalogFingerprint MUST NOT override canonical fingerprint!
    const mat = readCurrentWebUiSubjectMaterial(db.sqlite, {
      buildId: "build-r6",
      toolSurfaceVersion: "ts-r6",
      enrollmentId: enr.id,
      reviewerCatalogFingerprint: "0".repeat(64),
    });
    assert.equal(
      mat.reviewerCatalogFingerprint,
      computeCanonicalExternalReviewerCatalogFingerprint(),
      "R6-014: caller-supplied reviewerCatalogFingerprint MUST NOT override runtime catalog fingerprint",
    );
  }

  db.close();
  console.log("round6-authority-closure.test.ts: all K-WAKE-R6 assertions passed");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
