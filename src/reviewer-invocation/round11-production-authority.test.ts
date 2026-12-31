/**
 * K-WAKE Round 11 — Production Runtime Authority, Deployment Window Binding,
 * Exact Subscription Subject, Positive Worker Readiness, and Real HTTP MCP
 * Observation Admission Regression Suite (K-WAKE-R11-001 through K-WAKE-R11-011).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRegistryManager } from "../acp-registry.js";
import { importQualificationReceipt } from "../cli/qualification/receipt-import.js";
import { loadConfig } from "../config.js";
import { createContinuationManager } from "../continuation.js";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore } from "../event-log.js";
import { readMcpToolSurface } from "../mcp/tool-names.js";
import { SqliteOAuthClientsStore, SqliteOAuthStore } from "../oauth-store.js";
import { ExternalExecutionObservationStore } from "../qualification/external-execution-observations.js";
import { evaluateOperationalQualification } from "../qualification/operational-status.js";
import { normalizeQualificationContext } from "../qualification/qualification-context.js";
import {
  QualificationEvidenceError,
  RuntimeQualificationReceiptStore,
  resolveRuntimeQualificationAuthority,
  verifyExternalReviewerRoundTripEvidenceInDb,
} from "../qualification/runtime-receipts.js";
import { resolveQualificationSubject } from "../qualification/subject-resolver.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { canonicalizeExecutionIdentity } from "../review-thread/worker-execution-identity.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createServer } from "../server.js";
import { resolveTestGitIdentity } from "../test-git-identity.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { createInvocationClaimService } from "./claim-service.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import {
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
} from "./event-subscriptions.js";
import {
  buildReviewInspectionManifest,
  evaluateCanonicalInspectionEvidence,
} from "./inspection-manifest.js";
import { createInvocationInspectionService } from "./inspection-service.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createInvocationSettlementService } from "./settlement-service.js";
import { createMcpEventsTransport } from "./transports/mcp-events.js";

const rawTmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r11-"));
const tmpRoot = typeof realpathSync.native === "function" ? realpathSync.native(rawTmpRoot) : realpathSync(rawTmpRoot);

function initGitRepo(dir: string): void {
  const gitId = resolveTestGitIdentity();
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", gitId.email], { cwd: dir });
  execFileSync("git", ["config", "user.name", gitId.name], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# R11 repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

function writeActiveDeploymentWindow(
  stateDir: string,
  input: {
    deploymentId: string;
    candidateBuildId: string;
    candidateContentSha256: string;
    openedAt?: string;
    expiresAt?: string;
    status?: "active" | "accepted" | "closed";
  },
): void {
  writeFileSync(
    join(stateDir, "qualification-window.json"),
    JSON.stringify({
      version: 1,
      deploymentId: input.deploymentId,
      candidateBuildId: input.candidateBuildId,
      candidateContentSha256: input.candidateContentSha256,
      requiredQualificationKinds: ["external_reviewer_round_trip"],
      authorization: { operatorConfirmed: true, confirmationId: "op-confirm-r11" },
      openedAt: input.openedAt ?? new Date(Date.now() - 30_000).toISOString(),
      expiresAt: input.expiresAt ?? new Date(Date.now() + 600_000).toISOString(),
      failureDisposition: "rollback",
      status: input.status ?? "active",
    }),
    "utf8",
  );
}

async function parseMcpResponse(res: Response): Promise<Record<string, unknown>> {
  const ct = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (ct.includes("text/event-stream")) {
    const dataLines = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    const last = dataLines.at(-1) ?? "{}";
    return JSON.parse(last) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

async function mcpHttpCall(
  url: string,
  token: string | undefined,
  sessionId: string | undefined,
  body: Record<string, unknown>,
  clientInstanceId = "r11-client",
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; sessionId?: string; json?: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-kontrol-client-instance": clientInstanceId,
    ...(extraHeaders ?? {}),
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const nextSession = res.headers.get("mcp-session-id") ?? sessionId;
  if (res.status === 401 || res.status === 403) {
    return { status: res.status, sessionId: nextSession };
  }
  return { status: res.status, sessionId: nextSession, json: await parseMcpResponse(res) };
}

try {
  const repoDir = join(tmpRoot, "repo");
  const stateDir = join(tmpRoot, "state");
  initGitRepo(repoDir);
  mkdirSync(stateDir, { recursive: true });

  const ownerSecret = "r11-owner-reviewer-secret";
  const expectedBuildId = "build-r11-prod";
  const candidateDigestA = "a".repeat(64);
  const candidateDigestB = "b".repeat(64);
  const actualToolSurfaceVersion = readMcpToolSurface().version;

  // =========================================================================
  // 1. R11-001 & R11-009: Real `createServer()` production composition +
  //    real authenticated HTTP MCP observation admission!
  // =========================================================================
  const prodConfig = loadConfig({
    KONTROL_ALLOWED_ROOTS: tmpRoot,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_AUTH_MODE: "oauth",
    KONTROL_PUBLIC_MCP_ENABLED: "1",
    KONTROL_PUBLIC_BASE_URL: "https://r11.example.test",
    KONTROL_TUNNEL_REVIEWER_SECRET: ownerSecret,
    KONTROL_OAUTH_OWNER_TOKEN: "r11-oauth-owner-token",
    // K-WAKE-MI-004: scope-ceiling verification requires the server's
    // admissible scopes to include what this fixture mints.
    KONTROL_OAUTH_SCOPES: "kontrol,kontrol:admin",
    KONTROL_ACP_AGENT_SECRET: "r11-acp-agent-secret-0123456789abcdef",
    KONTROL_ACP_REVIEWER_SECRET: "r11-acp-reviewer-secret-0123456789abcdef",
    KONTROL_ACP_ADAPTER_SECRET: "r11-acp-adapter-secret-0123456789abcdef",
    KONTROL_EXPECTED_BUILD_ID: expectedBuildId,
    KONTROL_PORT: "0",
    KONTROL_PUBLIC_PORT: "0",
    KONTROL_PEER_PORT: "0",
  });

  const prodArtifactDir = join(tmpRoot, "prod-artifact-r11");
  mkdirSync(prodArtifactDir, { recursive: true });
  writeFileSync(
    join(prodArtifactDir, "build-meta.json"),
    JSON.stringify({
      version: "1.0.4",
      buildId: expectedBuildId,
      contentSha256: candidateDigestA,
      gitSha: "1".repeat(40),
      gitDirty: 0,
      schemaVersion: 153,
    }),
    "utf8",
  );
  const serverHandle = createServer(prodConfig, {
    expectedBuildId: expectedBuildId as never,
    artifactPath: prodArtifactDir as never,
  });
  const httpServer = await new Promise<import("node:http").Server>((resolve) => {
    const s = (serverHandle.publicApp ?? serverHandle.app).listen(0, "127.0.0.1", () => resolve(s));
  });
  const ownerHttpServer = await new Promise<import("node:http").Server>((resolve) => {
    const s = serverHandle.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = (httpServer.address() as AddressInfo).port;
  const ownerPort = (ownerHttpServer.address() as AddressInfo).port;
  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  const ownerMcpUrl = `http://127.0.0.1:${ownerPort}/mcp`;

  try {
    // Verify `createServer()` populated complete runtimeQualificationAuthority!
    const srvAuth = serverHandle.qualificationReceipts.getAuthority();
    assert.ok(srvAuth, "R11-001: createServer() MUST populate runtimeQualificationAuthority");
    assert.equal(srvAuth.stateDir, stateDir);
    assert.equal(srvAuth.executionMode, "deployment_qualification");
    const srvId = srvAuth.getRuntimeIdentity?.();
    assert.equal(srvId?.buildId, expectedBuildId, "R11-001: createServer() authority MUST expose effectiveBuildId");
    assert.equal(
      srvId?.candidateContentSha256,
      candidateDigestA,
      "R12-001: createServer() authority MUST expose packaged artifact candidateContentSha256",
    );
    assert.equal(
      srvId?.toolSurfaceVersion,
      actualToolSurfaceVersion,
      "R11-001: createServer() authority MUST expose live toolSurfaceVersion",
    );

    // Prepare workspace, enrollment, worker, deployment window, and two-round flow
    const db = openDatabase(stateDir);
    try {
      const workspaces = new WorkspaceRegistry(prodConfig, new SqliteWorkspaceStore(db));
      const ws = (await workspaces.openWorkspace(repoDir)).workspace;
      const checkpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(stateDir, "snapshots") });
      await checkpoints.initializeWorkspace({ workspaceId: ws.id, root: ws.root });
      const eventStore = createEventStore(db);
      const workSessions = createWorkSessionManager(db);
      const continuations = createContinuationManager(db);
      const agents = createAgentRegistryManager(db);
      const outbox = createDispatchOutbox(db);
      const reviewRoutes = createReviewRouteStore(db);
      const enrollments = new ExternalReviewerEnrollmentStore(db);
      const invocations = new ReviewerInvocationStore(db);
      const obsStore = new ExternalExecutionObservationStore(db);

      const reviewWorkflow = createReviewWorkflowService({
        workSessions,
        eventStore,
        continuationManager: continuations,
        agentRegistry: agents,
        db,
        workspaces,
        reviewCheckpoints: checkpoints,
        dispatchOutbox: outbox,
        reviewRoutes,
      });
      const claims = createInvocationClaimService({ db, reviewRoutes, workspaces });
      const inspections = createInvocationInspectionService({
        db,
        reviewRoutes,
        reviewCheckpoints: checkpoints,
        workspaces,
        workSessions,
      });
      const settlements = createInvocationSettlementService({
        db,
        reviewRoutes,
        workspaces,
        workSessions,
        reviewWorkflow,
        inspectionService: inspections,
        dispatchOutbox: outbox,
        eventStore,
      });

      const enr = enrollments.create({
        ownerPrincipalId: "owner-r11",
        reviewerPrincipalId: "rev-r11",
        connectorIdentity: "chatgpt-r11",
        provider: "chatgpt",
        allowedWorkspaceIds: [ws.id],
        transport: "scheduled_pull",
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
      });
      const exch = enrollments.issueCredentialExchange(enr.id);
      assert.ok(exch?.exchangeHandle);
      const redeemed = enrollments.redeemCredentialExchange(exch.exchangeHandle);
      assert.equal(redeemed.ok, true);
      if (!redeemed.ok) throw new Error("redeem failed");
      const externalReviewerToken = redeemed.credentialToken;

      // R11-007: Positive worker capability evidence!
      // (a) Empty capabilities [] -> NOT compatible!
      agents.register({
        name: "empty-caps-worker",
        url: "http://127.0.0.1:44001",
        role: "agent",
        capabilities: [],
        ttlSeconds: 300,
      });
      // (b) Unrelated capability -> NOT compatible!
      agents.register({
        name: "unrelated-caps-worker",
        url: "http://127.0.0.1:44002",
        role: "agent",
        capabilities: ["metrics_ping"],
        ttlSeconds: 300,
      });
      const statusEmpty = evaluateOperationalQualification({
        db,
        buildIdentity: expectedBuildId,
        toolSurfaceVersion: actualToolSurfaceVersion,
        requiredKinds: ["external_reviewer_round_trip"],
        ...({ stateDir, enrollmentId: enr.id } as Record<string, unknown>),
      });
      const itemEmpty = statusEmpty.items.find((i) => i.kind === "external_reviewer_round_trip")!;
      assert.equal(itemEmpty.availableToExecute, false, "R11-007: worker with empty/unrelated capabilities MUST NOT be compatible");
      assert.equal(itemEmpty.externalReadiness?.compatibleWorkerAvailable, false);
      assert.equal(itemEmpty.externalReadiness?.continuationSupported, false);

      // (c) Positive coding + continuation capability -> compatible & continuationSupported!
      const workerAgent = agents.register({
        name: "codex-r11-worker",
        url: "http://127.0.0.1:44003",
        role: "agent",
        capabilities: ["code_edit", "continuation"],
        ttlSeconds: 300,
      });
      const statusPositive = evaluateOperationalQualification({
        db,
        buildIdentity: expectedBuildId,
        toolSurfaceVersion: actualToolSurfaceVersion,
        requiredKinds: ["external_reviewer_round_trip"],
        ...({ stateDir, enrollmentId: enr.id } as Record<string, unknown>),
      });
      const itemPos = statusPositive.items.find((i) => i.kind === "external_reviewer_round_trip")!;
      assert.equal(itemPos.availableToExecute, true, "R11-007: worker with positive code_edit capability MUST be compatible");
      assert.equal(itemPos.externalReadiness?.compatibleWorkerAvailable, true);
      assert.equal(itemPos.externalReadiness?.continuationSupported, true);

      // Open active authorized deployment window
      const depWinId = `dep_r11_${randomUUID()}`;
      const winOpenedAt = new Date(Date.now() - 30_000).toISOString();
      writeActiveDeploymentWindow(stateDir, {
        deploymentId: depWinId,
        candidateBuildId: expectedBuildId,
        candidateContentSha256: candidateDigestA,
        openedAt: winOpenedAt,
      });

      // Run complete two-round workflow
      const reviewerConn = {
        authenticatedRole: "reviewer" as const,
        authenticatedPrincipalId: "rev-r11",
        connectorIdentity: "chatgpt-r11",
        externalEnrollmentId: enr.id,
        invocationReviewerCatalog: true,
      };
      const session = workSessions.create({
        workspaceSessionId: ws.id,
        submittedBy: "owner-r11",
        title: "R11 production authority",
      });
      const route = reviewRoutes.configure({
        workSessionId: session.id,
        ownerPrincipalId: "owner-r11",
        ownerContextId: "owner-ctx-r11",
        enabled: true,
        mode: "isolated_invocation",
        deliveryTransport: "manual",
        reviewerTransport: "scheduled_pull",
        invocationMode: "scheduled_pull",
        contextPolicy: "isolated_invocation",
        enrollmentId: enr.id,
        maxReviewRounds: 4,
      });
      const runId = `run_r11_${randomUUID()}`;
      const execCanon = canonicalizeExecutionIdentity({ agentId: workerAgent.id, model: "codex-r11" })!;
      const t0 = new Date().toISOString();
      db.sqlite.prepare(`
        insert into acp_runs (run_id, agent_name, agent_id, workspace_session_id, work_session_id, status, created_at)
        values (?, ?, ?, ?, ?, 'running', ?)
      `).run(runId, workerAgent.name, workerAgent.id, ws.id, session.id, t0);
      db.sqlite.prepare(`
        insert into acp_run_dispatch_attempts
          (dispatch_idempotency_key, run_id, agent_id, attempt_number, status, execution_identity_json, execution_identity_sha256, execution_identity_source, created_at, updated_at)
        values (?, ?, ?, 1, 'accepted', ?, ?, 'peer_acceptance', ?, ?)
      `).run(`idem_${runId}_1`, runId, workerAgent.id, execCanon.identityJson, execCanon.identitySha256, t0, t0);

      mkdirSync(join(repoDir, "src"), { recursive: true });
      writeFileSync(join(repoDir, "src", "r11.ts"), "export const r = 1;\n", "utf8");
      const snap1 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
      const sub1 = await reviewWorkflow.submitForReview({
        workSessionId: session.id,
        diff: snap1.patch,
        diffSha256: createHash("sha256").update(snap1.patch).digest("hex"),
        snapshotKind: snap1.snapshotKind,
        snapshotRef: snap1.snapshotRef,
        changedFiles: snap1.files,
        message: "R11 round 1",
        producer: { runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256 },
      });
      const claim1 = claims.claim({ principalRole: "reviewer", authenticatedPrincipalId: "rev-r11", connectionContext: reviewerConn });
      assert.equal(claim1.ok, true);
      if (!claim1.ok || claim1.status !== "claimed" || !claim1.invocation || !claim1.fencingToken) throw new Error("claim1");
      const pkt1 = inspections.getPacket({
        principalRole: "reviewer",
        authenticatedPrincipalId: "rev-r11",
        connectionContext: reviewerConn,
        invocationId: claim1.invocation.id,
        fencingToken: claim1.fencingToken,
      });
      assert.equal(pkt1.ok, true);
      if (!pkt1.ok) throw new Error("pkt1");
      const s1 = await settlements.submitReviewVerdict({
        principalRole: "reviewer",
        authenticatedPrincipalId: "rev-r11",
        connectionContext: reviewerConn,
        invocationId: claim1.invocation.id,
        fencingToken: claim1.fencingToken,
        packetSha256: pkt1.canonicalPacketSha256,
        verdict: "changes_requested",
        comments: "Set r = 2",
        requiredActions: ["Set r = 2"],
      });
      assert.equal(s1.ok, true);

      const cont = continuations.claim("worker-r11", { sessionId: session.id });
      assert.ok(cont);
      assert.equal(
        continuations.markDelivered({ id: cont.id, expectedStatus: "claimed", claimOwner: "worker-r11", targetRunId: runId }),
        true,
      );

      writeFileSync(join(repoDir, "src", "r11.ts"), "export const r = 2;\n", "utf8");
      const snap2 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
      const sub2 = await reviewWorkflow.submitForReview({
        workSessionId: session.id,
        diff: snap2.patch,
        diffSha256: createHash("sha256").update(snap2.patch).digest("hex"),
        snapshotKind: snap2.snapshotKind,
        snapshotRef: snap2.snapshotRef,
        changedFiles: snap2.files,
        message: "R11 round 2",
        producer: { runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256 },
        continuationBinding: { continuationId: cont.id, feedbackId: cont.reviewId, workSessionId: session.id, producerRunId: runId, expectedStatus: "dispatched" },
      });
      const claim2 = claims.claim({ principalRole: "reviewer", authenticatedPrincipalId: "rev-r11", connectionContext: reviewerConn });
      assert.equal(claim2.ok, true);
      if (!claim2.ok || claim2.status !== "claimed" || !claim2.invocation || !claim2.fencingToken || !claim2.snapshotRef) throw new Error("claim2");
      const pkt2 = inspections.getPacket({
        principalRole: "reviewer",
        authenticatedPrincipalId: "rev-r11",
        connectionContext: reviewerConn,
        invocationId: claim2.invocation.id,
        fencingToken: claim2.fencingToken,
      });
      assert.equal(pkt2.ok, true);
      if (!pkt2.ok) throw new Error("pkt2");
      const f2 = await inspections.readSnapshotFile({
        principalRole: "reviewer",
        authenticatedPrincipalId: "rev-r11",
        connectionContext: reviewerConn,
        invocationId: claim2.invocation.id,
        fencingToken: claim2.fencingToken,
        snapshotRef: claim2.snapshotRef,
        relativePath: "src/r11.ts",
      });
      assert.equal(f2.ok, true);
      const s2 = await settlements.submitReviewVerdict({
        principalRole: "reviewer",
        authenticatedPrincipalId: "rev-r11",
        connectionContext: reviewerConn,
        invocationId: claim2.invocation.id,
        fencingToken: claim2.fencingToken,
        packetSha256: pkt2.canonicalPacketSha256,
        verdict: "approve",
        comments: "Approved",
      });
      assert.equal(s2.ok, true);

      const inv1Live = invocations.get(claim1.invocation.id)!;
      const inv2Live = invocations.get(claim2.invocation.id)!;

      // R11-009: Real HTTP MCP transport verification!
      // (a) Unauthenticated client -> 401!
      const unauthRes = await mcpHttpCall(mcpUrl, undefined, undefined, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "unauth-r11", version: "1.0" },
        },
      });
      assert.equal(unauthRes.status, 401, "R11-009: unauthenticated HTTP MCP client MUST be denied with 401");

      // (b) Scoped external reviewer token -> record_external_execution_observation is HIDDEN in tools/list AND DENIED on tools/call!
      const revInit = await mcpHttpCall(mcpUrl, externalReviewerToken, undefined, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "ext-rev-r11", version: "1.0" },
        },
      });
      assert.equal(revInit.status, 200);
      assert.ok(revInit.sessionId);
      const revList = await mcpHttpCall(mcpUrl, externalReviewerToken, revInit.sessionId, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      });
      const revTools = ((revList.json?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
      assert.equal(
        revTools.includes("record_external_execution_observation"),
        false,
        "R11-009: scoped external reviewer MUST NOT see record_external_execution_observation in tools/list",
      );
      const revCall = await mcpHttpCall(mcpUrl, externalReviewerToken, revInit.sessionId, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "record_external_execution_observation",
          arguments: {
            qualificationWindowId: depWinId,
            invocationId: inv1Live.id,
            observedExecutionStartedAt: inv1Live.pickedUpAt!,
          },
        },
      });
      const revCallResult = revCall.json?.result as { isError?: boolean } | undefined;
      assert.ok(
        revCall.json?.error || revCallResult?.isError === true,
        "R11-009: scoped external reviewer direct tools/call to record_external_execution_observation MUST be denied",
      );

      // (c) Authorized owner/operator over real HTTP OAuth MCP -> VISIBLE in tools/list AND SUCCEEDS (deriving canonical claim timestamp)!
      const ownerOAuthToken = "r11-real-oauth-owner-access-token";
      const oauthStore = new SqliteOAuthStore(stateDir);
      try {
        const oauthClients = new SqliteOAuthClientsStore(oauthStore, ["localhost", "127.0.0.1"]);
        const oauthClient = oauthClients.registerClient({
          redirect_uris: ["http://127.0.0.1/callback"],
          client_name: "r11-operator-client",
          // K-WAKE-MI-004: token scopes must be within the client's durable
          // scope ceiling; this fixture mints operator tokens directly.
          scope: "kontrol kontrol:admin",
        });
        oauthStore.saveTokenPair({
          accessTokenHash: createHash("sha256").update(ownerOAuthToken).digest("base64url"),
          accessToken: {
            clientId: oauthClient.client_id,
            scopes: ["kontrol", "kontrol:admin"],
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
            resource: "https://r11.example.test/mcp",
          },
          refreshTokenHash: createHash("sha256").update("r11-real-oauth-refresh-token").digest("base64url"),
          refreshToken: {
            clientId: oauthClient.client_id,
            scopes: ["kontrol", "kontrol:admin"],
            expiresAt: Math.floor(Date.now() / 1000) + 86400,
            resource: "https://r11.example.test/mcp",
          },
        });
      } finally {
        oauthStore.close();
      }
      const opInit = await mcpHttpCall(mcpUrl, ownerOAuthToken, undefined, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "owner-op-r11", version: "1.0" },
        },
      }, "r11-owner-client");
      assert.equal(opInit.status, 200);
      assert.ok(opInit.sessionId);
      const opList = await mcpHttpCall(mcpUrl, ownerOAuthToken, opInit.sessionId, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }, "r11-owner-client");
      const opTools = ((opList.json?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
      assert.equal(
        opTools.includes("record_external_execution_observation"),
        true,
        "R11-009: authorized owner/operator MUST see record_external_execution_observation in tools/list",
      );

      // R11-005: Omit observedInvocationClaimedAt -> server derives canonical pickedUpAt!
      const opCall1 = await mcpHttpCall(mcpUrl, ownerOAuthToken, opInit.sessionId, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "record_external_execution_observation",
          arguments: {
            qualificationWindowId: depWinId,
            invocationId: inv1Live.id,
            observedExecutionStartedAt: inv1Live.pickedUpAt!,
            supportingEvidenceRef: "http-op://r11/round1",
          },
        },
      }, "r11-owner-client");
      const opRes1 = opCall1.json?.result as { isError?: boolean; structuredContent?: Record<string, unknown> } | undefined;
      assert.notEqual(opRes1?.isError, true, `R11-009: owner HTTP MCP call 1 failed: ${JSON.stringify(opCall1.json)}`);
      const obs1Id = String(opRes1?.structuredContent?.observationId);
      assert.equal(opRes1?.structuredContent?.observedInvocationClaimedAt, inv1Live.pickedUpAt, "R11-005: server MUST persist canonical pickedUpAt");
      assert.equal(opRes1?.structuredContent?.deploymentId, depWinId);
      assert.equal(opRes1?.structuredContent?.candidateContentSha256, candidateDigestA);

      const opCall2 = await mcpHttpCall(mcpUrl, ownerOAuthToken, opInit.sessionId, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "record_external_execution_observation",
          arguments: {
            qualificationWindowId: depWinId,
            invocationId: inv2Live.id,
            observedExecutionStartedAt: inv2Live.pickedUpAt!,
            supportingEvidenceRef: "http-op://r11/round2",
          },
        },
      }, "r11-owner-client");
      const opRes2 = opCall2.json?.result as { isError?: boolean; structuredContent?: Record<string, unknown> } | undefined;
      assert.notEqual(opRes2?.isError, true, `R11-009: owner HTTP MCP call 2 failed: ${JSON.stringify(opCall2.json)}`);
      const obs2Id = String(opRes2?.structuredContent?.observationId);

      // R11-005 negative: observedExecutionStartedAt AFTER canonical pickedUpAt -> rejected!
      assert.throws(
        () =>
          obsStore.recordOperatorControlledObservation({
            qualificationWindowId: depWinId,
            invocationId: inv1Live.id,
            authenticatedObserverId: "owner-r11",
            observedExecutionStartedAt: new Date(Date.parse(inv1Live.pickedUpAt!) + 5_000).toISOString(),
            stateDir,
            expectedBuildId,
            expectedCandidateContentSha256: candidateDigestA,
          }),
        (e: unknown) => e instanceof QualificationEvidenceError && e.code === "execution_started_after_claim",
        "R11-005: observedExecutionStartedAt after canonical pickedUpAt MUST be rejected",
      );

      // Build canonical receipt input for production `serverHandle.qualificationReceipts`!
      const qualSubject = resolveQualificationSubject({
        db,
        registry: agents,
        aliveWorkers: [{ id: workerAgent.id, name: workerAgent.name, capabilities: ["code_edit"] }],
        buildId: expectedBuildId,
        toolSurfaceVersion: actualToolSurfaceVersion,
        context: normalizeQualificationContext({ stateDir, enrollmentId: enr.id, requireExternalReviewerRoundTrip: true }),
        kind: "external_reviewer_round_trip",
      });
      const liveEnr = enrollments.get(enr.id)!;
      const baseEv = {
        enrollmentId: enr.id,
        enrollmentGeneration: liveEnr.generation,
        transport: "scheduled_pull",
        firstInvocationId: inv1Live.id,
        firstSubmissionId: sub1.submissionId,
        firstSettlementReceiptId: inv1Live.id,
        secondInvocationId: inv2Live.id,
        secondSubmissionId: sub2.submissionId,
        secondSettlementReceiptId: inv2Live.id,
        workerExecutionIdentities: [
          {
            submissionId: sub1.submissionId,
            runId,
            attemptNumber: 1,
            agentId: workerAgent.id,
            executionIdentitySha256: execCanon.identitySha256,
            identitySource: "peer_acceptance",
          },
          {
            submissionId: sub2.submissionId,
            runId,
            attemptNumber: 1,
            agentId: workerAgent.id,
            executionIdentitySha256: execCanon.identitySha256,
            identitySource: "peer_acceptance",
          },
        ],
        browserAutomationUsed: false,
        executionOriginEvidence: { observationReceiptIds: [obs1Id, obs2Id] },
      };
      const baseReceiptInput = {
        kind: "external_reviewer_round_trip" as const,
        buildId: expectedBuildId,
        serverVersion: "1.0.4",
        toolSurfaceVersion: actualToolSurfaceVersion,
        subjectFingerprint: qualSubject.expectedSubjectFingerprint,
        status: "passed" as const,
        workSessionId: session.id,
        routeId: route.id,
        evidence: baseEv,
      };

      // R11-001 negatives on REAL `serverHandle.qualificationReceipts`:
      // (a) Wrong buildId -> rejected!
      assert.throws(
        () => serverHandle.qualificationReceipts.record({ ...baseReceiptInput, buildId: "wrong-build-id" }),
        (e: unknown) => e instanceof QualificationEvidenceError && e.code === "qualification_build_mismatch",
        "R11-001: createServer() receipt store MUST reject mismatched buildId",
      );
      // (b) Wrong toolSurfaceVersion -> rejected!
      assert.throws(
        () => serverHandle.qualificationReceipts.record({ ...baseReceiptInput, toolSurfaceVersion: "wrong-tool-surface" }),
        (e: unknown) => e instanceof QualificationEvidenceError && e.code === "qualification_tool_surface_mismatch",
        "R11-001: createServer() receipt store MUST reject mismatched toolSurfaceVersion",
      );
      // (c) Missing runtime identity -> qualification_runtime_authority_unavailable!
      const noAuthStore = new RuntimeQualificationReceiptStore(db.db);
      assert.throws(
        () => noAuthStore.record(baseReceiptInput),
        (e: unknown) => e instanceof QualificationEvidenceError && e.code === "qualification_runtime_authority_unavailable",
        "R11-001: missing runtime authority MUST fail closed with qualification_runtime_authority_unavailable",
      );

      // R11-004 negatives:
      // (a) Same buildId, DIFFERENT candidateContentSha256 -> rejected!
      const storeWrongDigest = new RuntimeQualificationReceiptStore(
        db.db,
        resolveRuntimeQualificationAuthority({
          stateDir,
          buildId: expectedBuildId,
          candidateContentSha256: candidateDigestB,
          toolSurfaceVersion: actualToolSurfaceVersion,
          executionMode: "deployment_qualification",
        }),
      );
      assert.throws(
        () => storeWrongDigest.record(baseReceiptInput),
        (e: unknown) =>
          e instanceof QualificationEvidenceError
          && (e.code === "qualification_window_content_mismatch" || e.code === "external_execution_deployment_identity_mismatch"),
        "R11-004: same buildId with different candidateContentSha256 MUST be rejected",
      );
      // (b) Same buildId, DIFFERENT deploymentId (window replaced) -> rejected!
      writeActiveDeploymentWindow(stateDir, {
        deploymentId: `dep_r11_other_${randomUUID()}`,
        candidateBuildId: expectedBuildId,
        candidateContentSha256: candidateDigestA,
        openedAt: winOpenedAt,
      });
      assert.throws(
        () => serverHandle.qualificationReceipts.record(baseReceiptInput),
        (e: unknown) =>
          e instanceof QualificationEvidenceError
          && (e.code === "qualification_window_not_found" || e.code === "external_execution_deployment_identity_mismatch"),
        "R11-004: observation from an earlier/different deployment window MUST be rejected",
      );
      // Restore active deployment window
      writeActiveDeploymentWindow(stateDir, {
        deploymentId: depWinId,
        candidateBuildId: expectedBuildId,
        candidateContentSha256: candidateDigestA,
        openedAt: winOpenedAt,
      });

      // R11-003 negative: Missing deployment window MUST deny deployment_qualification!
      rmSync(join(stateDir, "qualification-window.json"));
      const missingWinRes = verifyExternalReviewerRoundTripEvidenceInDb(db.sqlite, baseEv, {
        expectedBuildId,
        expectedCandidateContentSha256: candidateDigestA,
        stateDir,
        executionMode: "deployment_qualification",
      });
      assert.equal(missingWinRes.ok, false);
      if (!missingWinRes.ok) {
        assert.equal(
          missingWinRes.code,
          "deployment_qualification_window_required",
          "R11-003: missing deployment window MUST deny deployment_qualification",
        );
      }
      // Restore active deployment window -> EXACT production receipt admission SUCCEEDS!
      writeActiveDeploymentWindow(stateDir, {
        deploymentId: depWinId,
        candidateBuildId: expectedBuildId,
        candidateContentSha256: candidateDigestA,
        openedAt: winOpenedAt,
      });
      const admitted = serverHandle.qualificationReceipts.record(baseReceiptInput);
      assert.equal(admitted.subjectFingerprint, qualSubject.expectedSubjectFingerprint);

      // R11-002: Strict CLI receipt import uses shared runtime authority!
      const receiptFile = join(tmpRoot, "r11-cli-receipt.json");
      writeFileSync(receiptFile, JSON.stringify(baseReceiptInput), "utf8");
      const prevStateDir = process.env.KONTROL_STATE_DIR;
      const prevToolSurf = process.env.KONTROL_TOOL_SURFACE_VERSION;
      const prevAllowedRoots = process.env.KONTROL_ALLOWED_ROOTS;
      const prevTunnelSecret = process.env.KONTROL_TUNNEL_REVIEWER_SECRET;
      const prevOAuthToken = process.env.KONTROL_OAUTH_OWNER_TOKEN;
      try {
        process.env.KONTROL_STATE_DIR = stateDir;
        process.env.KONTROL_TOOL_SURFACE_VERSION = actualToolSurfaceVersion;
        process.env.KONTROL_ALLOWED_ROOTS = tmpRoot;
        process.env.KONTROL_TUNNEL_REVIEWER_SECRET = ownerSecret;
        process.env.KONTROL_OAUTH_OWNER_TOKEN = "synthetic-r11-cli-owner-token";
        // Without an active generation / build-meta.json, strict CLI import MUST fail closed!
        assert.throws(
          () => importQualificationReceipt(receiptFile, { strict: true }),
          (e: unknown) => e instanceof QualificationEvidenceError && e.code === "qualification_runtime_authority_unavailable",
          "R11-002: strict CLI import without authoritative build identity MUST fail with qualification_runtime_authority_unavailable",
        );
        // Legacy/historical import (`strict: false`) preserves historical record without qualifying current runtime!
        const legacyOut = importQualificationReceipt(receiptFile, { strict: false });
        assert.ok(legacyOut.id);
      } finally {
        if (prevStateDir === undefined) delete process.env.KONTROL_STATE_DIR;
        else process.env.KONTROL_STATE_DIR = prevStateDir;
        if (prevToolSurf === undefined) delete process.env.KONTROL_TOOL_SURFACE_VERSION;
        else process.env.KONTROL_TOOL_SURFACE_VERSION = prevToolSurf;
        if (prevAllowedRoots === undefined) delete process.env.KONTROL_ALLOWED_ROOTS;
        else process.env.KONTROL_ALLOWED_ROOTS = prevAllowedRoots;
        if (prevTunnelSecret === undefined) delete process.env.KONTROL_TUNNEL_REVIEWER_SECRET;
        else process.env.KONTROL_TUNNEL_REVIEWER_SECRET = prevTunnelSecret;
        if (prevOAuthToken === undefined) delete process.env.KONTROL_OAUTH_OWNER_TOKEN;
        else process.env.KONTROL_OAUTH_OWNER_TOKEN = prevOAuthToken;
      }

      // =========================================================================
      // 2. R11-006 & R11-011: Two MCP Events subscriptions under one enrollment:
      //    qualify via subscription A -> subscription B MUST NOT accept A's receipt;
      //    and subscription revision mutation aborts before wire!
      // =========================================================================
      {
        const evSecrets = new SubscriptionSecretStore(stateDir);
        const evSubs = new ReviewerEventSubscriptionStore(db, enrollments, evSecrets, {
          allowedCallbackHosts: ["127.0.0.1"],
          allowLoopbackHttp: true,
          verifyCallback: async () => true,
        });
        const evEnr = enrollments.create({
          ownerPrincipalId: "owner-r11",
          reviewerPrincipalId: "rev-ev-r11",
          connectorIdentity: "chatgpt-ev-r11",
          provider: "chatgpt",
          allowedWorkspaceIds: [ws.id],
          transport: "mcp_events",
          capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
        });
        const subA = await evSubs.subscribe({
          principalId: "rev-ev-r11",
          connectorIdentity: "chatgpt-ev-r11",
          enrollmentId: evEnr.id,
          eventType: "review.requested",
          callbackUrl: "http://127.0.0.1:49991/events-a",
          filter: { workspaceIds: [ws.id] },
        });
        const subB = await evSubs.subscribe({
          principalId: "rev-ev-r11",
          connectorIdentity: "chatgpt-ev-r11",
          enrollmentId: evEnr.id,
          eventType: "review.requested",
          callbackUrl: "http://127.0.0.1:49992/events-b",
          filter: { workspaceIds: [ws.id] },
        });
        assert.equal(subA.ok && subB.ok, true);
        if (!subA.ok || !subB.ok) throw new Error("subA/subB failed");

        // R11-006: Operational subject for subscription A vs subscription B MUST differ!
        const subjA = resolveQualificationSubject({
          db,
          registry: agents,
          aliveWorkers: [{ id: workerAgent.id, name: workerAgent.name, capabilities: ["code_edit"] }],
          buildId: expectedBuildId,
          toolSurfaceVersion: actualToolSurfaceVersion,
          context: normalizeQualificationContext({
            stateDir,
            reviewerTarget: {
              kind: "external_invocation",
              enrollmentId: evEnr.id,
              subscriptionId: subA.subscription.id,
              protocol: "kontrol.review-browser-prompt.v1",
            },
          }),
          kind: "external_reviewer_round_trip",
        });
        const subjB = resolveQualificationSubject({
          db,
          registry: agents,
          aliveWorkers: [{ id: workerAgent.id, name: workerAgent.name, capabilities: ["code_edit"] }],
          buildId: expectedBuildId,
          toolSurfaceVersion: actualToolSurfaceVersion,
          context: normalizeQualificationContext({
            stateDir,
            reviewerTarget: {
              kind: "external_invocation",
              enrollmentId: evEnr.id,
              subscriptionId: subB.subscription.id,
              protocol: "kontrol.review-browser-prompt.v1",
            },
          }),
          kind: "external_reviewer_round_trip",
        });
        assert.notEqual(
          subjA.expectedSubjectFingerprint,
          subjB.expectedSubjectFingerprint,
          "R11-006: distinct MCP Events subscriptions MUST produce distinct qualification subjects",
        );

        // R11-011: Mutating subscription `updated_at` / `verified_at` mid-preparation aborts BEFORE fetch!
        const evSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r11", title: "R11 sub rev" });
        const evRoute = reviewRoutes.configure({
          workSessionId: evSess.id,
          ownerPrincipalId: "owner-r11",
          ownerContextId: "owner-ctx-r11",
          enabled: true,
          mode: "isolated_invocation",
          deliveryTransport: "manual",
          reviewerTransport: "mcp_events",
          invocationMode: "event_push",
          contextPolicy: "isolated_invocation",
          enrollmentId: evEnr.id,
          maxReviewRounds: 4,
        });
        let fetchCountSubA = 0;
        let fetchCountSubB = 0;
        const evTransport = createMcpEventsTransport({
          subscriptions: evSubs,
          fetchImpl: async (input) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url === subA.subscription.callbackUrl) fetchCountSubA++;
            if (url === subB.subscription.callbackUrl) fetchCountSubB++;
            return new Response("ok", { status: 200 });
          },
        });
        const evBroker = createReviewerInvocationBroker({
          db,
          invocations,
          transports: { mcp_events: evTransport },
        });
        const { invocation: evInv } = evBroker.enqueue({
          routeId: evRoute.id,
          routeEpoch: evRoute.routeEpoch,
          handoffId: `h_r11_ev_${randomUUID()}`,
          workSessionId: evSess.id,
          workspaceSessionId: ws.id,
          enrollmentId: evEnr.id,
          transport: "mcp_events",
          contextPolicy: "isolated_invocation",
        });
        const origSecret = evSubs.getSigningSecret.bind(evSubs);
        evSubs.getSigningSecret = (ref: string) => {
          const val = origSecret(ref);
          // Mutate verified_at revision mid-preparation without changing callbackUrl or signingSecretRef!
          db.sqlite.prepare(
            "update reviewer_event_subscriptions set verified_at = ?, updated_at = ? where id = ?",
          ).run(new Date(Date.now() + 5000).toISOString(), new Date(Date.now() + 5000).toISOString(), subA.subscription.id);
          return val;
        };
        const revMutRes = await evBroker.dispatch(evInv.id);
        evSubs.getSigningSecret = origSecret;
        assert.equal(fetchCountSubA, 0, "R11-011: mutated subscription A MUST abort before fetch");
        assert.equal(fetchCountSubB, 1, "K20-OBS-2.3: healthy sibling subscription B MUST still receive wake event");
        assert.equal(revMutRes.outcome.status, "accepted");
        assert.equal(revMutRes.outcome.deliverySummary?.deliveryHealth, "degraded");
        const subADlv = db.sqlite.prepare(
          "select state, error_code as errorCode from reviewer_event_deliveries where invocation_id = ? and subscription_id = ? limit 1",
        ).get(evInv.id, subA.subscription.id) as { state?: string; errorCode?: string } | undefined;
        assert.equal(subADlv?.state, "failed");
        assert.equal(subADlv?.errorCode, "subscription_revision_changed_before_dispatch");
      }

      // =========================================================================
      // 3. R11-010: Canonical snapshotKind bound in manifest & enforced against
      //    mission evidence (filesystem vs git mismatch denied)!
      // =========================================================================
      {
        const nowIso = new Date().toISOString();
        const mSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r11", title: "R11 snapshotKind" });
        db.sqlite.prepare(`
          insert into mission_contracts (id, work_session_id, workspace_session_id, objective, desired_outcome, created_at, updated_at)
          values ('mc_r11_sk', ?, ?, 'Verify snapshotKind', 'Matches canonical kind', ?, ?)
        `).run(mSess.id, ws.id, nowIso, nowIso);
        db.sqlite.prepare(`
          insert into mission_acceptance_criteria (id, mission_id, description, priority, verification_type, verification_command, created_at, updated_at)
          values ('crit_r11_sk', 'mc_r11_sk', 'Tests pass', 'required', 'test', 'npm test', ?, ?)
        `).run(nowIso, nowIso);

        const { manifest, manifestSha256 } = buildReviewInspectionManifest({
          submissionId: "sub_r11_sk",
          reviewEpoch: 1,
          snapshotKind: "filesystem",
          snapshotRef: "snap_opaque_123",
          diffSha256: "diff_r11_sk",
          packetSha256: "pkt_r11_sk",
          verificationCriteria: [{ criterionId: "crit_r11_sk", missionId: "mc_r11_sk", requiredVerificationType: "test" }],
        });
        assert.equal(manifest.snapshotKind, "filesystem");
        const validPkt = {
          id: "insp_r11_sk_pkt",
          inspectionKind: "packet",
          packetSha256: "pkt_r11_sk",
          cloudEgressPolicyVersion: "cloud-egress:v2",
          cloudEgressPolicySha256: manifest.egressPolicySha256,
          omitted: false,
          incomplete: false,
        };
        // Insert passing evidence with WRONG snapshot_kind = 'git' for a 'filesystem' manifest!
        db.sqlite.prepare(`
          insert into mission_evidence (id, mission_id, criterion_id, submission_id, review_epoch, snapshot_kind, snapshot_ref, status, attempt, details_json, created_at)
          values ('mev_r11_sk_wrong', 'mc_r11_sk', 'crit_r11_sk', 'sub_r11_sk', 1, 'git', 'snap_opaque_123', 'passed', 1, ?, ?)
        `).run(JSON.stringify({ source: "server_test_runner" }), nowIso);
        const deniedWrongKind = evaluateCanonicalInspectionEvidence({
          receipts: [validPkt],
          manifest,
          requiresImmutableInspectionManifest: true,
          expectedManifestSha256: manifestSha256,
          db,
        });
        assert.equal(deniedWrongKind.complete, false, "R11-010: mission evidence with mismatched snapshotKind MUST deny approval");

        // Insert passing evidence with matching snapshot_kind = 'filesystem' -> ALLOWED!
        db.sqlite.prepare(`
          insert into mission_evidence (id, mission_id, criterion_id, submission_id, review_epoch, snapshot_kind, snapshot_ref, status, attempt, details_json, created_at)
          values ('mev_r11_sk_ok', 'mc_r11_sk', 'crit_r11_sk', 'sub_r11_sk', 1, 'filesystem', 'snap_opaque_123', 'passed', 2, ?, ?)
        `).run(JSON.stringify({ source: "server_test_runner" }), nowIso);
        const allowedRightKind = evaluateCanonicalInspectionEvidence({
          receipts: [validPkt],
          manifest,
          requiresImmutableInspectionManifest: true,
          expectedManifestSha256: manifestSha256,
          db,
        });
        assert.equal(allowedRightKind.complete, true, "R11-010: mission evidence with matching canonical snapshotKind MUST allow approval");
      }
    } finally {
      db.close();
    }
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await new Promise<void>((resolve) => ownerHttpServer.close(() => resolve()));
    await serverHandle.close();
  }

  console.log("round11-production-authority.test.ts: PASS");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
