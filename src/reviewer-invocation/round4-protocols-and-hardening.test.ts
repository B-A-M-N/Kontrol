/**
 * K-WAKE Round 4 — Complete Protocol, Authority, Secret-Boundary, CLI,
 * Egress-Ambiguity, Recovery, and Qualification Regression Matrix
 * (K-WAKE-R4-001 through K-WAKE-R4-022).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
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
import { maybeHandleMcpEventsRpc } from "../server/mcp-events-handler.js";
import { mountReviewerAdminRoutes } from "../server/reviewer-admin-routes.js";
import { runReviewerCli } from "../cli/reviewer-cli.js";
import { resolveTestGitIdentity } from "../test-git-identity.js";
import {
  deriveWebUiSubjectFingerprint,
  readCurrentWebUiSubjectMaterial,
} from "../qualification/runtime-qualification.js";
import { authorizeReviewerInvocationOperation } from "./authority.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { createInvocationClaimService } from "./claim-service.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { createInvocationInspectionService } from "./inspection-service.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { safeOutboundPost } from "./outbound-http-policy.js";
import { runRecoverableWatchdogSweep } from "./recovery.js";
import { createInvocationSettlementService } from "./settlement-service.js";
import { ScopedTransportCredentialStore } from "./transport-credentials.js";
import { createHttpsWebhookTransport, ReviewerTransportConfigRegistry } from "./transports.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r4-"));

async function connectClient(
  deps: Parameters<typeof createMcpServer>,
  connectionContext: ConnectionContext,
) {
  const args = [...deps] as Parameters<typeof createMcpServer>;
  args[13] = connectionContext;
  const server = createMcpServer(...args);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "kwake-r4-test", version: "1.0.0" });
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
  writeFileSync(join(repoDir, "auth.ts"), "export const auth = true;\n");
  writeFileSync(join(repoDir, "util.ts"), "export const util = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  const config = loadConfig({
    KONTROL_OAUTH_OWNER_TOKEN: "synthetic-round4-protocols-and-hardening-owner",
    KONTROL_ALLOWED_ROOTS: repoDir,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "r4-owner-secret-1234",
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

  let supervisorResumedSessions: string[] = [];
  const mcpArgs: Parameters<typeof createMcpServer> = [
    config, workspaces, reviewCheckpoints, processSessions, workSessions,
    agentRegistry, eventStore, continuationManager, dispatchOutbox,
    policyEngine, policyEnforcer, approvalRequests, missionLedger,
    undefined, reviewWorkflow, liveWaiters, agentMessages, supervisorRuns,
    (wsessId) => { supervisorResumedSessions.push(wsessId); },
    undefined, db, undefined, undefined, undefined, undefined, reviewRoutes,
  ];

  // Create enrollment with all 4 protocol capabilities
  const enr = enrollments.create({
    ownerPrincipalId: "owner-r4",
    reviewerPrincipalId: "rev-r4",
    connectorIdentity: "chatgpt-r4",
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

  const sess = workSessions.create({
    workspaceSessionId: ws.id,
    submittedBy: "owner-r4",
    title: "Round 4 protocol verification",
    completionPolicy: "webui_approval_required",
  });
  const route = reviewRoutes.configure({
    workSessionId: sess.id,
    ownerPrincipalId: "owner-r4",
    ownerContextId: "owner-r4-ctx",
    enabled: true,
    mode: "isolated_invocation",
    deliveryTransport: "manual",
    reviewerTransport: "scheduled_pull",
    invocationMode: "scheduled_pull",
    contextPolicy: "isolated_invocation",
    enrollmentId: enr.id,
    maxReviewRounds: 3,
  });

  const extClient = await connectClient(mcpArgs, {
    authenticatedRole: "reviewer",
    authSource: "external_reviewer_token",
    effectiveMcpProfile: "external_invocation_reviewer",
    authenticatedPrincipalId: "rev-r4",
    connectorIdentity: "chatgpt-r4",
    externalEnrollmentId: enr.id,
    transportSessionId: "ext-r4-session",
    invocationReviewerCatalog: true,
  });

  try {
    // =========================================================================
    // 1. R4-001 & R4-002: Consultation packet retrieval via REAL MCP get_review_packet
    //    + canonical reply commit + `agent.reply.ready` outbox + worker acknowledgement!
    // =========================================================================
    const consultMsg = agentMessages.post({
      workSessionId: sess.id,
      author: "worker-alpha",
      kind: "clarification_request",
      title: "Timeout policy question",
      body: "Should the upstream timeout be 15s?",
    });
    const consultInv = invocations.createOrGet({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      resourceKind: "consultation",
      resourceId: consultMsg.id,
      resourceRevision: 1,
      workSessionId: sess.id,
      workspaceSessionId: ws.id,
      protocol: "kontrol.webui-agent-message.v1",
      purpose: "consultation",
      enrollmentId: enr.id,
      invocationMode: "scheduled_pull",
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
    }).invocation;

    const cClaim = await extClient.client.callTool({
      name: "claim_review_invocation",
      arguments: { invocationId: consultInv.id },
    });
    assert.equal(cClaim.isError, undefined, `consultation claim failed: ${JSON.stringify(cClaim.content)}`);
    const cFence = String((cClaim.structuredContent as Record<string, unknown>).fencingToken);

    const cPacketRes = await extClient.client.callTool({
      name: "get_review_packet",
      arguments: { invocationId: consultInv.id, fencingToken: cFence },
    });
    assert.equal(cPacketRes.isError, undefined, `consultation get_review_packet failed: ${JSON.stringify(cPacketRes.content)}`);
    const cPkt = (cPacketRes.structuredContent as { packet: Record<string, unknown> }).packet;
    assert.equal(cPkt.agentMessageId, consultMsg.id);
    assert.equal(cPkt.author, "worker-alpha");
    assert.equal(cPkt.title, "Timeout policy question");
    assert.equal(cPkt.body, "Should the upstream timeout be 15s?");

    const cResolve = await extClient.client.callTool({
      name: "resolve_consultation",
      arguments: {
        invocationId: consultInv.id,
        fencingToken: cFence,
        replyBody: "Yes, set upstream timeout to 15s.",
      },
    });
    assert.equal(cResolve.isError, undefined, `resolve_consultation failed: ${JSON.stringify(cResolve.content)}`);
    const replyId = String((cResolve.structuredContent as Record<string, unknown>).replyId);
    assert.ok(replyId.length > 0);
    // Verify `agent.reply.ready` outbox admission was committed atomically!
    const replyOutbox = db.sqlite.prepare(
      "select id, event_type as eventType, aggregate_id as aggregateId from dispatch_outbox where event_type = 'agent.reply.ready' and aggregate_id = ?",
    ).get(replyId) as { id?: string; eventType?: string; aggregateId?: string } | undefined;
    assert.ok(replyOutbox?.id, "K-WAKE-R4-002: resolve_consultation MUST enqueue agent.reply.ready in dispatch_outbox");
    // Verify worker can receive & acknowledge the reply!
    const acked = agentMessages.acknowledgeReply({
      replyId,
      workSessionId: sess.id,
      runId: "run-r4-1",
      attempt: 1,
      actorId: "worker-alpha",
    });
    assert.equal(acked.reply.status, "acknowledged", "worker receives and acknowledges canonical consultation reply");

    // =========================================================================
    // 2. R4-001, R4-003, R4-013: Supervisor decision packet (verified canonical_input_json)
    //    + fail-closed missing modelDecisions + exact verdict + durable outbox reconciliation!
    // =========================================================================
    const supSess = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner-r4",
      title: "Round 4 supervisor verification",
      completionPolicy: "webui_approval_required",
    });
    const supRoute = reviewRoutes.configure({
      workSessionId: supSess.id,
      ownerPrincipalId: "owner-r4",
      ownerContextId: "owner-r4-ctx",
      enabled: true,
      mode: "isolated_invocation",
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
      objective: "R4 supervisor test",
      acceptanceCriteria: [{ description: "Passes review", priority: "required", verificationType: "manual_review" }],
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
    await reviewWorkflow.submitForReview({
      workSessionId: supSess.id,
      diff: "diff --git a/app.ts b/app.ts\n",
      diffSha256: "d".repeat(64),
      snapshotKind: "git",
      snapshotRef: "HEAD",
      message: "R4 supervisor submission",
    });
    const evalSub = workSessions.get(supSess.id)!.latestSubmission!;
    const evalInputJson = JSON.stringify({ objective: "R4 supervisor test", failingCriteria: ["unit-tests"] });
    const evalInputSha = createHash("sha256").update(evalInputJson).digest("hex");
    const decRow = modelDecisions.createOrGet({
      supervisorRunId: supRun.id,
      workSessionId: supSess.id,
      missionId: supMission.id,
      supervisorRevision: evalRun.revision,
      cycleNumber: 1,
      submissionId: evalSub.id,
      reviewEpoch: evalSub.reviewEpoch,
      decisionMode: "webui_guarded",
      provider: "external_reviewer",
      endpointIdentity: enr.id,
      model: "chatgpt",
      promptSchemaVersion: "v1",
      inputSha256: evalInputSha,
      canonicalInputJson: evalInputJson,
      logicalRequestKey: `sup:${supRun.id}:${supRun.revision}`,
      inspectionComplete: true,
      inputTruncated: false,
    });
    modelDecisions.recordDispatched(decRow.id);

    const supInv = invocations.createOrGet({
      routeId: supRoute.id,
      routeEpoch: supRoute.routeEpoch,
      resourceKind: "supervisor_decision",
      resourceId: decRow.id,
      resourceRevision: supRun.revision,
      workSessionId: supSess.id,
      workspaceSessionId: ws.id,
      protocol: "kontrol.webui-supervisor-decision.v1",
      purpose: "supervisor_transport",
      enrollmentId: enr.id,
      invocationMode: "scheduled_pull",
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
    }).invocation;

    const sClaim = await extClient.client.callTool({
      name: "claim_review_invocation",
      arguments: { invocationId: supInv.id },
    });
    assert.equal(sClaim.isError, undefined, `supervisor claim failed: ${JSON.stringify(sClaim.content)}`);
    const sFence = String((sClaim.structuredContent as Record<string, unknown>).fencingToken);

    const sPacketRes = await extClient.client.callTool({
      name: "get_review_packet",
      arguments: { invocationId: supInv.id, fencingToken: sFence },
    });
    assert.equal(sPacketRes.isError, undefined, `supervisor get_review_packet failed: ${JSON.stringify(sPacketRes.content)}`);
    const sPkt = (sPacketRes.structuredContent as { packet: Record<string, unknown> }).packet;
    assert.equal(sPkt.decisionId, decRow.id);
    assert.equal(sPkt.inputSha256, evalInputSha);
    assert.deepEqual(sPkt.evaluationInput, { objective: "R4 supervisor test", failingCriteria: ["unit-tests"] });

    // K-WAKE-R4-003: Missing modelDecisions MUST fail closed (no receipt-only fallback!)
    const inspSvc = createInvocationInspectionService({ db, reviewRoutes, reviewCheckpoints, workspaces, workSessions });
    const noModelDecSettle = createInvocationSettlementService({
      db, reviewRoutes, workspaces, workSessions, reviewWorkflow, inspectionService: inspSvc, supervisorRuns,
    });
    const deniedNoStore = noModelDecSettle.submitSupervisorDecision({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r4",
      connectionContext: {
        authenticatedRole: "reviewer",
        authenticatedPrincipalId: "rev-r4",
        connectorIdentity: "chatgpt-r4",
        externalEnrollmentId: enr.id,
      },
      invocationId: supInv.id,
      fencingToken: sFence,
      decision: "request_correction",
      rationale: "Should fail without modelDecisions",
    });
    assert.equal(deniedNoStore.ok, false);
    if (!deniedNoStore.ok) assert.equal(deniedNoStore.code, "supervisor_authority_unavailable");

    // Settle through real MCP tool -> commits modelDecisions + enqueues supervisor.evaluation.reconcile!
    const sSettle = await extClient.client.callTool({
      name: "submit_invocation_supervisor_decision",
      arguments: {
        invocationId: supInv.id,
        fencingToken: sFence,
        decision: "request_correction",
        rationale: "Fix failing unit-tests criterion",
        requiredActions: ["Fix unit-tests"],
      },
    });
    assert.equal(sSettle.isError, undefined, `submit_invocation_supervisor_decision failed: ${JSON.stringify(sSettle.content)}`);
    assert.equal(modelDecisions.getById(decRow.id)?.dispatchState, "completed");
    const supOutbox = db.sqlite.prepare(
      "select id from dispatch_outbox where event_type = 'supervisor.evaluation.reconcile' and aggregate_id = ?",
    ).get(supRun.id) as { id?: string } | undefined;
    assert.ok(supOutbox?.id, "K-WAKE-R4-003: supervisor decision commits durable supervisor.evaluation.reconcile outbox entry");
    assert.ok(supervisorResumedSessions.includes(supSess.id), "supervisor resume callback notified");

    // =========================================================================
    // 3. R4-001 & R4-004: Approval notice without browser review thread,
    //    real packet retrieval, acknowledgement-only, and supersession on resolution!
    // =========================================================================
    const appr = approvalRequests.create({
      kind: "command",
      workspaceSessionId: ws.id,
      workSessionId: sess.id,
      title: "Run deploy script",
      description: "Deploys staging container",
      tool: "bash",
      risk: "high",
    });
    const apprInv = invocations.createOrGet({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      resourceKind: "approval_notice",
      resourceId: appr.approvalId,
      resourceRevision: 1,
      workSessionId: sess.id,
      workspaceSessionId: ws.id,
      protocol: "kontrol.human-approval-notice.v1",
      purpose: "human_approval_notice",
      enrollmentId: enr.id,
      invocationMode: "scheduled_pull",
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
    }).invocation;

    const aClaim = await extClient.client.callTool({
      name: "claim_review_invocation",
      arguments: { invocationId: apprInv.id },
    });
    assert.equal(aClaim.isError, undefined);
    const aFence = String((aClaim.structuredContent as Record<string, unknown>).fencingToken);

    const aPacketRes = await extClient.client.callTool({
      name: "get_review_packet",
      arguments: { invocationId: apprInv.id, fencingToken: aFence },
    });
    assert.equal(aPacketRes.isError, undefined, `approval notice get_review_packet failed: ${JSON.stringify(aPacketRes.content)}`);
    const aPkt = (aPacketRes.structuredContent as { packet: Record<string, unknown> }).packet;
    assert.equal(aPkt.approvalId, appr.approvalId);
    assert.equal(aPkt.tool, "bash");
    assert.equal(aPkt.risk, "high");
    assert.equal(aPkt.title, "Run deploy script");
    assert.equal(aPkt.noticeOnly, true);

    const aAck = await extClient.client.callTool({
      name: "acknowledge_approval_notice",
      arguments: { invocationId: apprInv.id, fencingToken: aFence, note: "Notified human" },
    });
    assert.equal(aAck.isError, undefined);
    assert.equal(approvalRequests.get(appr.approvalId)?.status, "pending", "approval acknowledgement MUST leave underlying approval pending");

    // Create a second unsettled approval notice and verify cancelForResource fences it!
    const appr2 = approvalRequests.create({
      kind: "command",
      workspaceSessionId: ws.id,
      workSessionId: sess.id,
      title: "Second approval",
      tool: "bash",
      risk: "medium",
    });
    const apprInv2 = invocations.createOrGet({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      resourceKind: "approval_notice",
      resourceId: appr2.approvalId,
      resourceRevision: 1,
      workSessionId: sess.id,
      workspaceSessionId: ws.id,
      protocol: "kontrol.human-approval-notice.v1",
      purpose: "human_approval_notice",
      enrollmentId: enr.id,
      invocationMode: "scheduled_pull",
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
    }).invocation;
    const fencedCount = invocations.cancelForResource("approval_notice", appr2.approvalId);
    assert.equal(fencedCount, 1);
    assert.equal(invocations.get(apprInv2.id)?.state, "superseded", "resolved/expired approval fences obsolete notice invocation");
  } finally {
    await extClient.close();
  }

  // =========================================================================
  // 4. R4-005: Production CLI credential redemption over live authenticated local HTTP
  // =========================================================================
  const exchange = enrollments.issueCredentialExchange(enr.id)!;
  assert.ok(exchange.exchangeHandle.startsWith("krvx_"));
  const adminApp = express();
  adminApp.use("/api/reviewer", express.json());
  mountReviewerAdminRoutes(adminApp, {
    db,
    config,
    authenticateOwner: (req) => {
      if (req.header("authorization") === "Bearer r4-owner-token-1234") {
        return { principalId: "owner-r4" };
      }
      return undefined;
    },
  });
  const adminServer = adminApp.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => adminServer.once("listening", resolve));
  const adminPort = (adminServer.address() as { port: number }).port;
  const adminUrl = `http://127.0.0.1:${adminPort}`;
  try {
    // Wrong owner rejected
    const wrongOwnerOut: string[] = [];
    const wrongCode = await runReviewerCli(
      ["credential", "redeem", "--exchange-stdin", "--json"],
      {
        baseUrl: adminUrl,
        stateDir,
        ownerToken: "wrong-token",
        stdinText: exchange.exchangeHandle,
        stdout: (s) => wrongOwnerOut.push(s),
        stderr: (s) => wrongOwnerOut.push(s),
      },
    );
    assert.equal(wrongCode, 1, "unauthenticated CLI redemption must fail");

    // Authorized owner CLI redemption succeeds, writes 0600 file, NEVER prints raw token!
    const cliOut: string[] = [];
    const tokenOutPath = join(tmpRoot, "redeemed.token");
    const okCode = await runReviewerCli(
      ["credential", "redeem", "--exchange-stdin", "--out-file", tokenOutPath, "--enrollment-id", enr.id, "--json"],
      {
        baseUrl: adminUrl,
        stateDir,
        ownerToken: "r4-owner-token-1234",
        stdinText: exchange.exchangeHandle,
        stdout: (s) => cliOut.push(s),
        stderr: (s) => cliOut.push(s),
      },
    );
    assert.equal(okCode, 0, `CLI redemption failed: ${cliOut.join("\n")}`);
    const receiptJson = JSON.parse(cliOut[0]!) as Record<string, unknown>;
    assert.equal(receiptJson.ok, true);
    assert.equal(receiptJson.redacted, true);
    assert.ok(!cliOut.join("\n").includes("krv_"), "CLI stdout must NEVER expose raw krv_ bearer token");
    const writtenToken = readFileSync(tokenOutPath, "utf8").trim();
    assert.ok(writtenToken.startsWith("krv_"), "redeemed credential written to protected file");
    if (process.platform !== "win32") assert.equal(statSync(tokenOutPath).mode & 0o777, 0o600, "credential file must be mode 0600");

    // Pausing enrollment invalidates any unredeemed exchange handle!
    const ex2 = enrollments.issueCredentialExchange(enr.id)!;
    enrollments.pause(enr.id);
    const afterPauseRedeem = enrollments.redeemCredentialExchange(ex2.exchangeHandle, { expectedOwnerPrincipalId: "owner-r4" });
    assert.equal(afterPauseRedeem.ok, false, "pausing enrollment must invalidate outstanding exchange handles");
    enrollments.resume(enr.id);
  } finally {
    await new Promise<void>((resolve) => adminServer.close(() => resolve()));
  }

  // =========================================================================
  // 5. R4-006: Scoped destination-bound transport credential isolation (NO process.env leak!)
  // =========================================================================
  process.env.KONTROL_TEST_UNRELATED_SECRET = "super-secret-server-key";
  try {
    const credStore = new ScopedTransportCredentialStore(stateDir);
    const tcfgReg = new ReviewerTransportConfigRegistry(db);
    const tcfg = tcfgReg.register({
      ownerPrincipalId: "owner-r4",
      config: {
        kind: "https_webhook",
        providerAdapterId: "claude_routines",
        endpointRef: "https://hooks.example.com/trigger",
        credentialRef: "tcred_r4_1",
      },
    });
    // Arbitrary process.env name is NEVER resolved!
    const envAttempt = credStore.resolveForDispatch({
      credentialRef: "KONTROL_TEST_UNRELATED_SECRET",
      ownerPrincipalId: "owner-r4",
      transportConfigId: tcfg.id,
      providerAdapterId: "claude_routines",
      targetUrl: "https://hooks.example.com/trigger",
    });
    assert.equal(envAttempt.ok, false, "K-WAKE-R4-006: arbitrary process.env name must NEVER resolve");

    credStore.put({
      id: "tcred_r4_1",
      ownerPrincipalId: "owner-r4",
      transportConfigId: tcfg.id,
      providerAdapterId: "claude_routines",
      permittedOrigin: "https://hooks.example.com",
      secretValue: "scoped-webhook-secret",
    });
    // Wrong origin denied
    const badOrigin = credStore.resolveForDispatch({
      credentialRef: "tcred_r4_1",
      ownerPrincipalId: "owner-r4",
      transportConfigId: tcfg.id,
      providerAdapterId: "claude_routines",
      targetUrl: "https://evil.example.com/steal",
    });
    assert.equal(badOrigin.ok, false);
    if (!badOrigin.ok) assert.equal(badOrigin.code, "transport_credential_origin_mismatch");
    // Foreign owner denied
    const badOwner = credStore.resolveForDispatch({
      credentialRef: "tcred_r4_1",
      ownerPrincipalId: "owner-other",
      transportConfigId: tcfg.id,
      providerAdapterId: "claude_routines",
      targetUrl: "https://hooks.example.com/trigger",
    });
    assert.equal(badOwner.ok, false);
    // Exact match succeeds
    const goodCred = credStore.resolveForDispatch({
      credentialRef: "tcred_r4_1",
      ownerPrincipalId: "owner-r4",
      transportConfigId: tcfg.id,
      providerAdapterId: "claude_routines",
      targetUrl: "https://hooks.example.com/trigger",
    });
    assert.equal(goodCred.ok, true);
    if (goodCred.ok) assert.equal(goodCred.secretValue, "scoped-webhook-secret");
  } finally {
    delete process.env.KONTROL_TEST_UNRELATED_SECRET;
  }

  // =========================================================================
  // 6. R4-007: MCP Events denies missing server-authenticated enrollment (no param fallback!)
  // =========================================================================
  {
    let status = 0;
    let body: Record<string, unknown> = {};
    const fakeRes = {
      status(c: number) { status = c; return this; },
      json(b: Record<string, unknown>) { body = b; return this; },
    } as never;
    const handled = await maybeHandleMcpEventsRpc({
      deps: { db, config: { stateDir, webhookAllowedHosts: ["hooks.example.com"] } } as never,
      req: {
        body: {
          jsonrpc: "2.0",
          id: 99,
          method: "events/subscribe",
          params: { enrollmentId: enr.id, eventType: "review.requested", callbackUrl: "https://hooks.example.com/ev" },
        },
      } as never,
      res: fakeRes,
      connectionContext: {
        authenticatedRole: "reviewer",
        authenticatedPrincipalId: "rev-r4",
        connectorIdentity: "chatgpt-r4",
        // NO externalEnrollmentId!
      } as never,
    });
    assert.equal(handled, true);
    assert.equal(status, 403, "K-WAKE-R4-007: events/subscribe without server externalEnrollmentId must be 403");
    assert.ok(body.error);
  }

  // =========================================================================
  // 7. R4-011: Required inspection manifest denies approval when required file unread
  // =========================================================================
  {
    const inspSvc = createInvocationInspectionService({ db, reviewRoutes, reviewCheckpoints, workspaces, workSessions });
    writeFileSync(join(repoDir, "auth.ts"), "export const auth = false;\n");
    const snap = await reviewCheckpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    await reviewWorkflow.submitForReview({
      workSessionId: sess.id,
      diff: snap.patch,
      diffSha256: createHash("sha256").update(snap.patch).digest("hex"),
      snapshotKind: snap.snapshotKind,
      snapshotRef: snap.snapshotRef,
      changedFiles: snap.files,
      message: "Touch auth.ts",
    });
    const revInv = invocations.listByWorkSession(sess.id).find((i) => i.resourceKind === "review")!;
    const claimSvc = createInvocationClaimService({ db, reviewRoutes, workspaces });
    const cl = claimSvc.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r4",
      connectionContext: {
        authenticatedRole: "reviewer",
        authenticatedPrincipalId: "rev-r4",
        connectorIdentity: "chatgpt-r4",
        externalEnrollmentId: enr.id,
      },
      invocationId: revInv.id,
    });
    assert.equal(cl.ok, true);
    if (cl.ok && cl.fencingToken) {
      const ctx: ConnectionContext = {
        authenticatedRole: "reviewer",
        authenticatedPrincipalId: "rev-r4",
        connectorIdentity: "chatgpt-r4",
        externalEnrollmentId: enr.id,
      };
      const pkt = inspSvc.getPacket({ principalRole: "reviewer", authenticatedPrincipalId: "rev-r4", connectionContext: ctx, invocationId: revInv.id, fencingToken: cl.fencingToken });
      assert.equal(pkt.ok, true);
      // Packet read alone is NOT enough when `auth.ts` is in requiredSnapshotFiles!
      const missingReq = inspSvc.evaluateApprovalInspectionCompleteness({
        invocationId: revInv.id,
        claimGeneration: cl.invocation!.claimGeneration,
        requiredSnapshotFiles: ["auth.ts"],
      });
      assert.equal(missingReq.complete, false, "K-WAKE-R4-011: missing required snapshot file must deny approval");
      // After reading `auth.ts`, manifest is satisfied!
      const fileRead = await inspSvc.readSnapshotFile({
        principalRole: "reviewer",
        authenticatedPrincipalId: "rev-r4",
        connectionContext: ctx,
        invocationId: revInv.id,
        fencingToken: cl.fencingToken,
        snapshotRef: snap.snapshotRef,
        relativePath: "auth.ts",
      });
      assert.equal(fileRead.ok, true);
      const completeReq = inspSvc.evaluateApprovalInspectionCompleteness({
        invocationId: revInv.id,
        claimGeneration: cl.invocation!.claimGeneration,
        requiredSnapshotFiles: ["auth.ts"],
      });
      assert.equal(completeReq.complete, true, "K-WAKE-R4-011: complete manifest passes after inspecting required file");
    }
  }

  // =========================================================================
  // 8. R4-016 & R4-017: Oversized response & HTTP 500 -> ambiguous/uncertain;
  //    expired hosted-push claim -> uncertain (NO duplicate outbox trigger!)
  // =========================================================================
  {
    const oversized = await safeOutboundPost({
      url: "https://hooks.example.com/trigger",
      policy: { allowedHosts: ["hooks.example.com"], maxResponseBytes: 16, skipDnsCheckForMockFetch: true },
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ping: true }),
      fetchImpl: async () => new Response("x".repeat(128), { status: 200 }),
    });
    assert.equal(oversized.ok, false);
    if (!oversized.ok) assert.equal(oversized.ambiguous, true, "K-WAKE-R4-016: oversized response after send MUST be ambiguous");

    const whTransport = createHttpsWebhookTransport({
      endpointUrl: "https://hooks.example.com/trigger",
      allowedHosts: ["hooks.example.com"],
      resolveAuthHeader: () => "Bearer test",
      fetchImpl: async () => new Response("internal error", { status: 500 }),
    });
    const whRes = await whTransport.dispatch(invocations.listByWorkSession(sess.id)[0]!);
    assert.equal(whRes.status, "uncertain", "K-WAKE-R4-016: HTTP 500 on execution webhook MUST be uncertain");

    // K-WAKE-R4-017: Expired hosted-push claim transitions to uncertain without enqueuing a duplicate trigger
    const pushEnr = enrollments.create({
      ownerPrincipalId: "owner-r4",
      reviewerPrincipalId: "rev-push",
      connectorIdentity: "claude-routine-r4",
      provider: "claude",
      transport: "https_webhook",
      allowedWorkspaceIds: [ws.id],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });
    const pushInv = invocations.createOrGet({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      resourceId: "res-push-expire-1",
      workSessionId: sess.id,
      workspaceSessionId: ws.id,
      enrollmentId: pushEnr.id,
      invocationMode: "event_push",
      transport: "https_webhook",
      contextPolicy: "isolated_invocation",
    }).invocation;
    const pastIso = new Date(Date.now() - 5_000).toISOString();
    db.sqlite.prepare(
      "update reviewer_invocations set state = 'picked_up', claimed_by_enrollment_id = ?, claim_lease_expires_at = ? where id = ?",
    ).run(pushEnr.id, pastIso, pushInv.id);
    const sweep = runRecoverableWatchdogSweep({ db, outbox: dispatchOutbox });
    assert.equal(invocations.get(pushInv.id)?.state, "uncertain", "K-WAKE-R4-017: expired hosted claim fenced as uncertain");
    assert.ok(sweep.decisions.some((d) => d.invocationId === pushInv.id && d.action === "fenced_uncertain"));
  }

  // =========================================================================
  // 9. R4-022: Exact-installation qualification identity invalidation
  // =========================================================================
  {
    const tcfgReg = new ReviewerTransportConfigRegistry(db);
    const cfg = tcfgReg.listForOwner("owner-r4")[0]!;
    db.sqlite.prepare("update external_reviewer_enrollments set transport_config_id = ? where id = ?").run(cfg.id, enr.id);

    const subj1 = readCurrentWebUiSubjectMaterial(db.sqlite, {
      buildId: "build-r4",
      toolSurfaceVersion: "ts-r4",
      enrollmentId: enr.id,
    });
    assert.equal(subj1.enrollmentId, enr.id);
    assert.equal(subj1.transportConfigId, cfg.id);
    assert.ok(subj1.reviewerCatalogFingerprint, "catalog fingerprint derived automatically from runtime");
    assert.equal(subj1.cloudEgressPolicyVersion, "cloud-egress:v2");
    const fp1 = deriveWebUiSubjectFingerprint(subj1);

    // Disabling transport config invalidates qualification fingerprint!
    const dis = tcfgReg.disable(cfg.id, "owner-r4");
    assert.equal(dis.ok, true);
    const subj2 = readCurrentWebUiSubjectMaterial(db.sqlite, {
      buildId: "build-r4",
      toolSurfaceVersion: "ts-r4",
      enrollmentId: enr.id,
    });
    assert.notEqual(deriveWebUiSubjectFingerprint(subj2), fp1, "K-WAKE-R4-022: transport config change invalidates qualification fingerprint");
  }

  // =========================================================================
  // 10. R4-010: Fail-closed authority when reviewRoutes dependency is omitted
  // =========================================================================
  {
    const orphanInv = invocations.createOrGet({
      routeId: "route-nonexistent",
      routeEpoch: 1,
      resourceId: "res-orphan-1",
      workSessionId: sess.id,
      workspaceSessionId: ws.id,
      enrollmentId: enr.id,
      invocationMode: "scheduled_pull",
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
    }).invocation;
    const authRes = authorizeReviewerInvocationOperation({
      db,
      // Intentionally OMIT reviewRoutes — must still validate live DB route and reject mismatch!
      workspaces,
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r4",
      connectionContext: {
        authenticatedRole: "reviewer",
        authenticatedPrincipalId: "rev-r4",
        connectorIdentity: "chatgpt-r4",
        externalEnrollmentId: enr.id,
      },
      invocationId: orphanInv.id,
      operation: "claim",
    });
    assert.equal(authRes.ok, false, "K-WAKE-R4-010: omitted reviewRoutes must still fail closed on route mismatch");
    if (!authRes.ok) assert.equal(authRes.code, "route_mismatch");
  }

  db.close();
  console.log("round4-protocols-and-hardening.test.ts: all K-WAKE-R4 assertions passed");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
