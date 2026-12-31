/**
 * K-WAKE Round 13 — External Reviewer Qualification Workflow, Target Identity
 * Binding, No Manufactured Observations, Resumable & Idempotent Dispatch,
 * Webhook Transport Config Revision Authority, and Authoritative Worker
 * Continuation Readiness Regression Suite (K-WAKE-R13-001 through K-WAKE-R13-006).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { registerBridgeTools, type BridgeConfig } from "../acp-bridge.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import {
  assertExactQualificationTarget,
  executeExternalReviewerQualification,
  preflightExternalReviewerQualification,
  readExternalQualificationExecution,
} from "../cli/qualification/workflows/external-reviewer.js";
import { importQualificationReceipt } from "../cli/qualification/receipt-import.js";
import { loadConfig } from "../config.js";
import { createContinuationManager } from "../continuation.js";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore } from "../event-log.js";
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
import { resolveTestGitIdentity } from "../test-git-identity.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { createInvocationClaimService } from "./claim-service.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { createInvocationInspectionService } from "./inspection-service.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createInvocationSettlementService } from "./settlement-service.js";
import { ScopedTransportCredentialStore } from "./transport-credentials.js";
import { createHttpsWebhookTransport, ReviewerTransportConfigRegistry } from "./transports.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r13-"));

function initGitRepo(dir: string): void {
  const gitId = resolveTestGitIdentity();
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", gitId.email], { cwd: dir });
  execFileSync("git", ["config", "user.name", gitId.name], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# R13 repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

function writeDeploymentWindow(
  stateDir: string,
  input: {
    deploymentId: string;
    candidateBuildId: string;
    candidateContentSha256: string;
    openedAt: string;
    expiresAt: string;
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
      authorization: { operatorConfirmed: true, confirmationId: "op-confirm-r13" },
      openedAt: input.openedAt,
      expiresAt: input.expiresAt,
      failureDisposition: "rollback",
      status: input.status ?? "active",
    }),
    "utf8",
  );
}

async function startMockAcpWorker(agentName: string): Promise<{
  url: string;
  dispatchCount: () => number;
  close: () => Promise<void>;
}> {
  let count = 0;
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/agents") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ agents: [{ name: agentName, description: "R13 mock worker" }] }));
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/runs/by-dispatch-id/")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found" } }));
      return;
    }
    if (req.method === "POST" && req.url === "/runs") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>) : {};
      count += 1;
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({
        run_id: `remote_r13_${count}`,
        accepted: true,
        status: "running",
        output: [],
        ...(typeof body.dispatch_idempotency_key === "string"
          ? { dispatch_idempotency_key: body.dispatch_idempotency_key }
          : {}),
      }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, status: "healthy" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    dispatchCount: () => count,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let mockWorker: Awaited<ReturnType<typeof startMockAcpWorker>> | undefined;
const prevKontrolBuildId = process.env.KONTROL_BUILD_ID;

try {
  const repoDir = join(tmpRoot, "repo");
  const stateDir = join(tmpRoot, "state");
  const artifactDir = join(tmpRoot, "artifact-r13");
  initGitRepo(repoDir);
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(artifactDir, { recursive: true });

  const buildId = "build-r13-cand";
  process.env.KONTROL_BUILD_ID = buildId;
  const digestA = "c".repeat(64);
  const toolSurfaceVersion = `1.0.4+${digestA}`;
  const depId = `dep_r13_${randomUUID()}`;

  writeFileSync(
    join(artifactDir, "build-meta.json"),
    JSON.stringify({
      version: "1.0.4",
      buildId,
      contentSha256: digestA,
      gitSha: "1".repeat(40),
      gitDirty: 0,
      schemaVersion: 153,
      toolSurfaceVersion,
    }),
    "utf8",
  );
  writeFileSync(join(artifactDir, "cli.js"), "// isolated artifact marker\n", "utf8");
  writeFileSync(
    join(stateDir, "generation.json"),
    JSON.stringify({
      version: 1,
      status: "active",
      generationId: "gen-r13-test",
      activeBuildId: buildId,
      artifactPath: artifactDir,
      activatedAt: new Date().toISOString(),
    }),
    "utf8",
  );
  writeDeploymentWindow(stateDir, {
    deploymentId: depId,
    candidateBuildId: buildId,
    candidateContentSha256: digestA,
    openedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });

  const config = loadConfig({
    KONTROL_ALLOWED_ROOTS: tmpRoot,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "r13-owner-secret",
    KONTROL_OAUTH_OWNER_TOKEN: "r13-oauth-owner-fixture",
  });
  const db = openDatabase(stateDir);
  const workspaces = new WorkspaceRegistry(config, new SqliteWorkspaceStore(db));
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

  mockWorker = await startMockAcpWorker("r13-real-worker");
  const workerAgent = agents.register({
    name: "r13-real-worker",
    url: mockWorker.url,
    role: "agent",
    capabilities: ["code_edit", "continuation"],
    ttlSeconds: 300,
  });

  const enrPull = enrollments.create({
    ownerPrincipalId: "owner-r13",
    reviewerPrincipalId: "rev-r13",
    connectorIdentity: "chatgpt-r13",
    provider: "chatgpt",
    allowedWorkspaceIds: [ws.id],
    transport: "scheduled_pull",
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });

  // Register the REAL bridge MCP tools onto an in-process tool router.
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  const fakeMcpServer = {
    registerTool(name: string, _def: unknown, handler: (args: Record<string, unknown>) => Promise<unknown>) {
      handlers.set(name, handler);
    },
  };
  const bridgeConfig: BridgeConfig = {
    knownAgents: [],
    db,
    serverConfig: config,
    workspaces,
    workSessions,
    reviewCheckpoints: checkpoints,
    reviewWorkflow,
    eventStore,
    continuationManager: continuations,
    agentRegistry: agents,
    reviewRoutes,
    dispatchOutbox: outbox,
    principalId: "owner-r13",
    principalRole: "reviewer",
  };
  registerBridgeTools(fakeMcpServer as never, bridgeConfig);
  handlers.set("open_workspace", async (args) => {
    const opened = await workspaces.openWorkspace(String(args.path));
    return {
      content: [{ type: "text", text: opened.workspace.id }],
      structuredContent: { workspaceId: opened.workspace.id, root: opened.workspace.root },
    };
  });

  // Verify configure_review_route is genuinely NOT a registered MCP tool!
  assert.equal(handlers.has("configure_review_route"), false, "configure_review_route must not exist in MCP catalog");
  assert.equal(handlers.has("submit_to_coding_agent"), true, "submit_to_coding_agent must be registered");

  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const makeClient = (identityOverride?: Partial<{
    buildId: string | undefined;
    serverVersion: string | undefined;
    toolSurfaceVersion: string | undefined;
    candidateContentSha256: string | undefined;
    schemaVersion: number | undefined;
    schemaContractOk: boolean | undefined;
    activeQualificationDeploymentId: string | undefined;
  }>): Client => ({
    callTool: async ({ name, arguments: args }: { name: string; arguments?: Record<string, unknown> }) => {
      toolCalls.push({ name, args: args ?? {} });
      if (name === "get_runtime_qualification_identity") {
        const pick = <K extends keyof NonNullable<typeof identityOverride>>(
          key: K,
          fallback: NonNullable<typeof identityOverride>[K],
        ) => (identityOverride && key in identityOverride ? identityOverride[key] : fallback);
        return {
          structuredContent: {
            buildId: pick("buildId", buildId),
            serverVersion: pick("serverVersion", "1.0.4"),
            toolSurfaceVersion: pick("toolSurfaceVersion", toolSurfaceVersion),
            candidateContentSha256: pick("candidateContentSha256", digestA),
            schemaVersion: pick("schemaVersion", 153),
            schemaContractOk: pick("schemaContractOk", true),
            activeQualificationDeploymentId: pick("activeQualificationDeploymentId", depId),
            authenticatedPrincipalId: "owner-r13",
            approvalSubjectFingerprint: "",
            webuiSubjectFingerprint: "",
            webuiSubject: {},
          },
        };
      }
      const handler = handlers.get(name);
      if (!handler) {
        throw new Error(`Unknown MCP tool: ${name}`);
      }
      return handler(args ?? {});
    },
    close: async () => undefined,
  } as unknown as Client);

  // =========================================================================
  // 1. K-WAKE-R13-004: Wrong-generation connected server rejected BEFORE any
  //    mutating call (`open_workspace` / `submit_to_coding_agent`)!
  // =========================================================================
  {
    const pf = preflightExternalReviewerQualification({
      stateDir,
      enrollmentId: enrPull.id,
      artifactPath: artifactDir,
    });
    assert.equal(pf.ok, true, `R13-004 read-only preflight failed: ${pf.blockers.join("; ")}`);

    toolCalls.length = 0;
    const prodClient = makeClient({
      buildId: "b0547593722edd5d",
      candidateContentSha256: "f".repeat(64),
      schemaVersion: 147,
      schemaContractOk: true,
    });
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          ["--enrollment-id", enrPull.id, "--agent", workerAgent.name, "--workspace", repoDir, "--no-wait"],
          { client: prodClient, stateDir, artifactPath: artifactDir },
        ),
      /does not match candidate buildId/i,
      "R13-004: connecting candidate-local state to production build MUST fail closed before mutation",
    );
    assert.deepEqual(
      toolCalls.map((c) => c.name),
      ["get_runtime_qualification_identity"],
      "R13-004: NO mutating MCP tools (open_workspace / submit_to_coding_agent) may execute on build mismatch",
    );

    assert.throws(
      () =>
        assertExactQualificationTarget({
          liveRuntimeIdentity: {
            buildId,
            toolSurfaceVersion,
            candidateContentSha256: "d".repeat(64),
            schemaVersion: 153,
            schemaContractOk: true,
            activeQualificationDeploymentId: depId,
          },
          candidateBuildId: buildId,
          candidateContentSha256: digestA,
          expectedToolSurfaceVersion: toolSurfaceVersion,
          expectedDeploymentId: depId,
          expectedSchemaVersion: 153,
        }),
      /candidateContentSha256/i,
      "R13-004: mismatched candidateContentSha256 MUST fail closed",
    );
  }

  // =========================================================================
  // 2. K-WAKE-R13-001: Unavailable worker under required_delegate fails closed
  //    with NO optional-assistance fallback!
  // =========================================================================
  {
    toolCalls.length = 0;
    const client = makeClient();
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          ["--enrollment-id", enrPull.id, "--agent", "nonexistent-worker-r13", "--workspace", repoDir, "--no-wait"],
          { client, stateDir, artifactPath: artifactDir },
        ),
      /submit_to_coding_agent|unavailable|nonexistent-worker-r13/i,
      "R13-001: missing worker MUST fail closed under required_delegate",
    );
    assert.equal(
      toolCalls.some((c) => c.name === "configure_review_route"),
      false,
      "R13-001: workflow must NEVER call nonexistent configure_review_route",
    );
  }

  // =========================================================================
  // 3. K-WAKE-R13-001, R13-002, R13-003: Real registered `submit_to_coding_agent`
  //    establishes external route BEFORE execution -> missing observations leave
  //    qualification pending without manufacturing observations -> `--resume`
  //    does NOT duplicate dispatch -> authentic observations complete import!
  // =========================================================================
  {
    toolCalls.length = 0;
    const dispatchesBefore = mockWorker.dispatchCount();
    const client = makeClient();

    // Fresh run with --no-wait: dispatches once, validates persisted route, returns awaiting_settlement!
    const firstRun = await executeExternalReviewerQualification(
      ["--enrollment-id", enrPull.id, "--agent", workerAgent.name, "--workspace", repoDir, "--no-wait"],
      { client, stateDir, artifactPath: artifactDir },
    );
    assert.equal(firstRun.ok, false);
    assert.equal(firstRun.status, "awaiting_settlement");
    const workSessionId = String(firstRun.workSessionId);
    const routeId = String(firstRun.routeId);
    assert.ok(workSessionId);
    assert.ok(routeId);
    assert.equal(mockWorker.dispatchCount(), dispatchesBefore + 1, "Fresh run should dispatch exactly once");

    // Verify canonical submit_to_coding_agent args and NO configure_review_route call!
    assert.equal(toolCalls.some((c) => c.name === "configure_review_route"), false);
    const dispatchCall = toolCalls.find((c) => c.name === "submit_to_coding_agent");
    assert.ok(dispatchCall, "submit_to_coding_agent must be called");
    assert.equal(dispatchCall.args.dispatchIntent, "required_delegate");
    assert.equal(dispatchCall.args.completionPolicy, "webui_approval_required");
    assert.equal(dispatchCall.args.workflowMode, "kontrol_enforced");
    assert.equal(dispatchCall.args.qualificationKind, "external_reviewer_round_trip");
    assert.deepEqual(dispatchCall.args.review, {
      transport: "scheduled_pull",
      enrollmentId: enrPull.id,
      conversationMode: "isolated_invocation",
      settlementMode: "reviewer_only",
    });
    assert.ok(typeof dispatchCall.args.clientMutationId === "string" && dispatchCall.args.clientMutationId.length > 0);

    // Verify durable execution journal was persisted
    const journal = readExternalQualificationExecution(stateDir, workSessionId);
    assert.ok(journal);
    assert.equal(journal.routeId, routeId);
    assert.equal(journal.status, "awaiting_settlement");

    // Simulate real two-round worker + external reviewer settlement on that exact workSessionId!
    const runRow = db.sqlite.prepare(
      "select run_id as runId from acp_runs where work_session_id = ? limit 1",
    ).get(workSessionId) as { runId?: string } | undefined;
    assert.ok(runRow?.runId, "Real dispatch must have created an acp_runs row");
    const execCanon = canonicalizeExecutionIdentity({ agentId: workerAgent.id, model: "r13-model" })!;
    const t0 = new Date().toISOString();
    db.sqlite.prepare(`
      update acp_run_dispatch_attempts
         set status = 'accepted',
             execution_identity_json = ?,
             execution_identity_sha256 = ?,
             execution_identity_source = 'peer_acceptance',
             updated_at = ?
       where run_id = ?
    `).run(execCanon.identityJson, execCanon.identitySha256, t0, runRow.runId);

    const reviewerConn = {
      authenticatedRole: "reviewer" as const,
      authenticatedPrincipalId: "rev-r13",
      connectorIdentity: "chatgpt-r13",
      externalEnrollmentId: enrPull.id,
      invocationReviewerCatalog: true,
    };

    writeFileSync(join(repoDir, "qualification-marker.txt"), "version=1\n", "utf8");
    const snap1 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub1 = await reviewWorkflow.submitForReview({
      workSessionId,
      diff: snap1.patch,
      diffSha256: createHash("sha256").update(snap1.patch).digest("hex"),
      snapshotKind: snap1.snapshotKind,
      snapshotRef: snap1.snapshotRef,
      changedFiles: snap1.files,
      message: "Round 1",
      producer: { runId: runRow.runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256 },
    });
    const inv1 = invocations.listByWorkSession(workSessionId).find((i) => i.submissionId === sub1.submissionId)!;
    assert.ok(inv1, "R13-001: first submission MUST produce the intended external reviewer invocation");
    assert.equal(inv1.routeId, routeId);

    const claim1 = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r13",
      connectionContext: reviewerConn,
      invocationId: inv1.id,
    });
    assert.equal(claim1.ok, true);
    if (!claim1.ok || claim1.status !== "claimed" || !claim1.invocation || !claim1.fencingToken) throw new Error("claim1");
    const pkt1 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r13",
      connectionContext: reviewerConn,
      invocationId: claim1.invocation.id,
      fencingToken: claim1.fencingToken,
    });
    assert.equal(pkt1.ok, true);
    if (!pkt1.ok) throw new Error("pkt1");
    const s1 = await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r13",
      connectionContext: reviewerConn,
      invocationId: claim1.invocation.id,
      fencingToken: claim1.fencingToken,
      packetSha256: pkt1.canonicalPacketSha256,
      verdict: "changes_requested",
      comments: "Update to version=2",
      requiredActions: ["Update to version=2"],
    });
    assert.equal(s1.ok, true);

    const cont = continuations.claim("worker-r13", { sessionId: workSessionId });
    assert.ok(cont);
    assert.equal(
      continuations.markDelivered({ id: cont.id, expectedStatus: "claimed", claimOwner: "worker-r13", targetRunId: runRow.runId }),
      true,
    );

    writeFileSync(join(repoDir, "qualification-marker.txt"), "version=2\n", "utf8");
    const snap2 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub2 = await reviewWorkflow.submitForReview({
      workSessionId,
      continuationBinding: { continuationId: cont.id, feedbackId: cont.reviewId, workSessionId, producerRunId: runRow.runId, expectedStatus: "dispatched" },
      diff: snap2.patch,
      diffSha256: createHash("sha256").update(snap2.patch).digest("hex"),
      snapshotKind: snap2.snapshotKind,
      snapshotRef: snap2.snapshotRef,
      changedFiles: snap2.files,
      message: [
        "## Conclusion",
        "Updated qualification-marker.txt to version=2 per reviewer feedback.",
        "## Scope",
        "- qualification-marker.txt",
        "## Changes",
        "- `qualification-marker.txt`: Bumped marker to version=2 — Satisfy Round 1 review change request.",
        "## Verification",
        "- Marker check: not_run",
        "## Remaining Issues",
        "- None",
        "## Limitations",
        "- None",
        "## Recommended Next Steps",
        "- Approve Round 2 submission.",
      ].join("\n"),
      producer: { runId: runRow.runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256 },
    });
    const inv2 = invocations.listByWorkSession(workSessionId).find((i) => i.submissionId === sub2.submissionId)!;
    const claim2 = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r13",
      connectionContext: reviewerConn,
      invocationId: inv2.id,
    });
    assert.equal(claim2.ok, true);
    if (!claim2.ok || claim2.status !== "claimed" || !claim2.invocation || !claim2.fencingToken || !claim2.snapshotRef) throw new Error("claim2");
    const pkt2 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r13",
      connectionContext: reviewerConn,
      invocationId: claim2.invocation.id,
      fencingToken: claim2.fencingToken,
    });
    assert.equal(pkt2.ok, true);
    if (!pkt2.ok) throw new Error("pkt2");
    const requiredPaths = JSON.parse(inv2.inspectionManifestJson ?? "{\"requirements\":[]}").requirements
      .filter((r: { kind: string }) => r.kind === "snapshot_file")
      .map((r: { relativePath: string }) => r.relativePath);
    for (const rel of requiredPaths) {
      const fr = await inspections.readSnapshotFile({
        principalRole: "reviewer",
        authenticatedPrincipalId: "rev-r13",
        connectionContext: reviewerConn,
        invocationId: claim2.invocation.id,
        fencingToken: claim2.fencingToken,
        snapshotRef: claim2.snapshotRef,
        relativePath: rel,
      });
      assert.equal(fr.ok, true);
    }
    const s2 = await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r13",
      connectionContext: reviewerConn,
      invocationId: claim2.invocation.id,
      fencingToken: claim2.fencingToken,
      packetSha256: pkt2.canonicalPacketSha256,
      verdict: "approve",
      comments: "Approved",
    });
    assert.equal(s2.ok, true);

    // R13-002 & R13-003: Resume WITHOUT observations -> MUST NOT manufacture observations,
    // MUST NOT call record_external_execution_observation, MUST NOT re-dispatch worker!
    toolCalls.length = 0;
    const awaitingObs = await executeExternalReviewerQualification(
      ["--enrollment-id", enrPull.id, "--resume", workSessionId, "--no-wait"],
      { client, stateDir, artifactPath: artifactDir },
    );
    assert.equal(awaitingObs.ok, false);
    assert.equal(awaitingObs.status, "awaiting_external_observations");
    assert.deepEqual(awaitingObs.missingObservationInvocationIds, [inv1.id, inv2.id]);
    assert.equal(mockWorker.dispatchCount(), dispatchesBefore + 1, "R13-003: --resume MUST NOT duplicate worker dispatch");
    assert.equal(toolCalls.some((c) => c.name === "submit_to_coding_agent"), false, "R13-003: --resume must not call submit_to_coding_agent");
    assert.equal(toolCalls.some((c) => c.name === "open_workspace"), false, "R13-003: --resume must not call open_workspace");
    assert.equal(
      toolCalls.some((c) => c.name === "record_external_execution_observation"),
      false,
      "R13-002: CLI must NEVER automatically call record_external_execution_observation",
    );

    // Passing fabricated observation IDs MUST be rejected!
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          ["--enrollment-id", enrPull.id, "--resume", workSessionId, "--obs1", "fabricated-obs-1", "--obs2", "fabricated-obs-2", "--no-wait"],
          { client, stateDir, artifactPath: artifactDir },
        ),
      /not a valid independently recorded observation/i,
      "R13-002: fabricated observation IDs must be rejected",
    );

    // Now authenticated operator independently records both observations
    const inv1Live = invocations.get(inv1.id)!;
    const inv2Live = invocations.get(inv2.id)!;
    const obs1 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: depId,
      invocationId: inv1Live.id,
      authenticatedObserverId: "owner-r13",
      observedExecutionStartedAt: inv1Live.pickedUpAt!,
      supportingEvidenceRef: "operator-log:round1-independent-wake",
      stateDir,
      expectedBuildId: buildId,
      expectedCandidateContentSha256: digestA,
    });
    const obs2 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: depId,
      invocationId: inv2Live.id,
      authenticatedObserverId: "owner-r13",
      observedExecutionStartedAt: inv2Live.pickedUpAt!,
      supportingEvidenceRef: "operator-log:round2-independent-wake",
      stateDir,
      expectedBuildId: buildId,
      expectedCandidateContentSha256: digestA,
    });

    // Resume with authentic observation IDs -> strictly imports receipt with ZERO extra dispatches!
    const prevState = process.env.KONTROL_STATE_DIR;
    const prevRoots = process.env.KONTROL_ALLOWED_ROOTS;
    const prevSecret = process.env.KONTROL_TUNNEL_REVIEWER_SECRET;
    const prevOAuthToken = process.env.KONTROL_OAUTH_OWNER_TOKEN;
    const prevToolSurf = process.env.KONTROL_TOOL_SURFACE_VERSION;
    try {
      process.env.KONTROL_STATE_DIR = stateDir;
      process.env.KONTROL_ALLOWED_ROOTS = tmpRoot;
      process.env.KONTROL_TUNNEL_REVIEWER_SECRET = "r13-owner-secret";
      process.env.KONTROL_OAUTH_OWNER_TOKEN = "synthetic-r13-cli-owner-token";
      process.env.KONTROL_TOOL_SURFACE_VERSION = toolSurfaceVersion;
      toolCalls.length = 0;
      const completed = await executeExternalReviewerQualification(
        ["--enrollment-id", enrPull.id, "--resume", workSessionId, "--obs1", obs1.id, "--obs2", obs2.id, "--no-wait"],
        { client, stateDir, artifactPath: artifactDir, importReceipt: importQualificationReceipt },
      );
      assert.equal(completed.ok, true, "Resume with authentic observations must succeed");
      assert.equal(completed.status, "qualified");
      assert.equal(mockWorker.dispatchCount(), dispatchesBefore + 1, "Final resume must not dispatch again");
      assert.equal(toolCalls.some((c) => c.name === "submit_to_coding_agent"), false);
      const finalJournal = readExternalQualificationExecution(stateDir, workSessionId);
      assert.equal(finalJournal?.status, "qualified");
    } finally {
      if (prevState === undefined) delete process.env.KONTROL_STATE_DIR; else process.env.KONTROL_STATE_DIR = prevState;
      if (prevRoots === undefined) delete process.env.KONTROL_ALLOWED_ROOTS; else process.env.KONTROL_ALLOWED_ROOTS = prevRoots;
      if (prevSecret === undefined) delete process.env.KONTROL_TUNNEL_REVIEWER_SECRET; else process.env.KONTROL_TUNNEL_REVIEWER_SECRET = prevSecret;
      if (prevOAuthToken === undefined) delete process.env.KONTROL_OAUTH_OWNER_TOKEN;
      else process.env.KONTROL_OAUTH_OWNER_TOKEN = prevOAuthToken;
      if (prevToolSurf === undefined) delete process.env.KONTROL_TOOL_SURFACE_VERSION; else process.env.KONTROL_TOOL_SURFACE_VERSION = prevToolSurf;
    }
  }

  // =========================================================================
  // 4. K-WAKE-R13-005: Webhook qualification checks transportConfigRevision
  //    and full persisted authority snapshot agreement!
  // =========================================================================
  {
    const credStore = new ScopedTransportCredentialStore(stateDir);
    const cfgRegistry = new ReviewerTransportConfigRegistry(db);
    const whCfg = cfgRegistry.register({
      ownerPrincipalId: "owner-r13",
      config: {
        kind: "https_webhook",
        providerAdapterId: "generic_webhook",
        endpointRef: "http://127.0.0.1:49883/r13-wh",
        credentialRef: "tcred_r13_wh",
      },
    });
    const cred1 = credStore.put({
      id: "tcred_r13_wh",
      ownerPrincipalId: "owner-r13",
      transportConfigId: whCfg.id,
      providerAdapterId: "generic_webhook",
      permittedOrigin: "http://127.0.0.1:49883",
      secretValue: "r13-wh-secret-gen1",
    });
    const whEnr = enrollments.create({
      ownerPrincipalId: "owner-r13",
      reviewerPrincipalId: "rev-wh-r13",
      connectorIdentity: "chatgpt-wh-r13",
      provider: "chatgpt",
      allowedWorkspaceIds: [ws.id],
      transport: "https_webhook",
      transportConfigId: whCfg.id,
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });
    const whTransport = createHttpsWebhookTransport({
      allowedHosts: ["127.0.0.1"],
      allowLoopbackHttp: true,
      resolveTarget: () => {
        const resolved = credStore.resolveForDispatch({
          credentialRef: cred1.id,
          ownerPrincipalId: "owner-r13",
          transportConfigId: whCfg.id,
          providerAdapterId: "generic_webhook",
          targetUrl: "http://127.0.0.1:49883/r13-wh",
        });
        if (!resolved.ok) throw new Error("cred resolve failed");
        return {
          endpointUrl: "http://127.0.0.1:49883/r13-wh",
          authHeader: `Bearer ${resolved.secretValue}`,
          credentialRefId: cred1.id,
          credentialGeneration: resolved.reference.generation,
        };
      },
      fetchImpl: async () => new Response(JSON.stringify({ executionId: `wh_exec_${randomUUID().slice(0, 8)}` }), { status: 200 }),
    });
    const whBroker = createReviewerInvocationBroker({
      db,
      invocations,
      transports: { https_webhook: whTransport },
      resolveCredentialGeneration: (refId) => credStore.getReference(refId)?.generation,
      // K19-003: the fixture exercises the generic_webhook (execution-trigger)
      // adapter whose contract is unverified — controlled qualification mode.
      qualificationMode: true,
    });

    const reviewerConn = {
      authenticatedRole: "reviewer" as const,
      authenticatedPrincipalId: "rev-wh-r13",
      connectorIdentity: "chatgpt-wh-r13",
      externalEnrollmentId: whEnr.id,
      invocationReviewerCatalog: true,
    };
    const whSession = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner-r13",
      title: "R13 webhook revision test",
    });
    const whRoute = reviewRoutes.configure({
      workSessionId: whSession.id,
      ownerPrincipalId: "owner-r13",
      ownerContextId: "owner-ctx-r13",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "https_webhook",
      invocationMode: "event_push",
      contextPolicy: "isolated_invocation",
      enrollmentId: whEnr.id,
      maxReviewRounds: 4,
    });
    const runId = `run_r13_wh_${randomUUID()}`;
    const execCanon = canonicalizeExecutionIdentity({ agentId: workerAgent.id, model: "r13-wh" })!;
    const t0 = new Date().toISOString();
    db.sqlite.prepare(`
      insert into acp_runs (run_id, agent_name, agent_id, workspace_session_id, work_session_id, status, created_at)
      values (?, ?, ?, ?, ?, 'running', ?)
    `).run(runId, workerAgent.name, workerAgent.id, ws.id, whSession.id, t0);
    db.sqlite.prepare(`
      insert into acp_run_dispatch_attempts
        (dispatch_idempotency_key, run_id, agent_id, attempt_number, status, execution_identity_json, execution_identity_sha256, execution_identity_source, created_at, updated_at)
      values (?, ?, ?, 1, 'accepted', ?, ?, 'peer_acceptance', ?, ?)
    `).run(`idem_${runId}_1`, runId, workerAgent.id, execCanon.identityJson, execCanon.identitySha256, t0, t0);

    writeFileSync(join(repoDir, "wh-test.txt"), "v1\n", "utf8");
    const snap1 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub1 = await reviewWorkflow.submitForReview({
      workSessionId: whSession.id,
      diff: snap1.patch,
      diffSha256: createHash("sha256").update(snap1.patch).digest("hex"),
      snapshotKind: snap1.snapshotKind,
      snapshotRef: snap1.snapshotRef,
      changedFiles: snap1.files,
      message: "WH Round 1",
      producer: { runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256 },
    });
    const inv1 = invocations.listByWorkSession(whSession.id).find((i) => i.submissionId === sub1.submissionId)!;
    assert.equal((await whBroker.dispatch(inv1.id)).outcome.status, "accepted");
    const c1 = claims.claim({ principalRole: "reviewer", authenticatedPrincipalId: "rev-wh-r13", connectionContext: reviewerConn, invocationId: inv1.id });
    if (!c1.ok || c1.status !== "claimed" || !c1.invocation || !c1.fencingToken) throw new Error("wh c1");
    const p1 = inspections.getPacket({ principalRole: "reviewer", authenticatedPrincipalId: "rev-wh-r13", connectionContext: reviewerConn, invocationId: c1.invocation.id, fencingToken: c1.fencingToken });
    if (!p1.ok) throw new Error("wh p1");
    assert.equal((await settlements.submitReviewVerdict({
      principalRole: "reviewer", authenticatedPrincipalId: "rev-wh-r13", connectionContext: reviewerConn,
      invocationId: c1.invocation.id, fencingToken: c1.fencingToken, packetSha256: p1.canonicalPacketSha256,
      verdict: "changes_requested", comments: "v2", requiredActions: ["v2"],
    })).ok, true);

    const cont = continuations.claim("worker-r13-wh", { sessionId: whSession.id })!;
    continuations.markDelivered({ id: cont.id, expectedStatus: "claimed", claimOwner: "worker-r13-wh", targetRunId: runId });

    writeFileSync(join(repoDir, "wh-test.txt"), "v2\n", "utf8");
    const snap2 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub2 = await reviewWorkflow.submitForReview({
      workSessionId: whSession.id,
      diff: snap2.patch,
      diffSha256: createHash("sha256").update(snap2.patch).digest("hex"),
      snapshotKind: snap2.snapshotKind,
      snapshotRef: snap2.snapshotRef,
      changedFiles: snap2.files,
      message: "WH Round 2",
      producer: { runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256 },
      continuationBinding: { continuationId: cont.id, feedbackId: cont.reviewId, workSessionId: whSession.id, producerRunId: runId, expectedStatus: "dispatched" },
    });
    const inv2 = invocations.listByWorkSession(whSession.id).find((i) => i.submissionId === sub2.submissionId)!;
    assert.equal((await whBroker.dispatch(inv2.id)).outcome.status, "accepted");
    const c2 = claims.claim({ principalRole: "reviewer", authenticatedPrincipalId: "rev-wh-r13", connectionContext: reviewerConn, invocationId: inv2.id });
    if (!c2.ok || c2.status !== "claimed" || !c2.invocation || !c2.fencingToken || !c2.snapshotRef) throw new Error("wh c2");
    const p2 = inspections.getPacket({ principalRole: "reviewer", authenticatedPrincipalId: "rev-wh-r13", connectionContext: reviewerConn, invocationId: c2.invocation.id, fencingToken: c2.fencingToken });
    if (!p2.ok) throw new Error("wh p2");
    for (const rel of JSON.parse(inv2.inspectionManifestJson ?? "{\"requirements\":[]}").requirements
      .filter((r: { kind: string }) => r.kind === "snapshot_file")
      .map((r: { relativePath: string }) => r.relativePath)) {
      assert.equal((await inspections.readSnapshotFile({
        principalRole: "reviewer", authenticatedPrincipalId: "rev-wh-r13", connectionContext: reviewerConn,
        invocationId: c2.invocation.id, fencingToken: c2.fencingToken, snapshotRef: c2.snapshotRef, relativePath: rel,
      })).ok, true);
    }
    assert.equal((await settlements.submitReviewVerdict({
      principalRole: "reviewer", authenticatedPrincipalId: "rev-wh-r13", connectionContext: reviewerConn,
      invocationId: c2.invocation.id, fencingToken: c2.fencingToken, packetSha256: p2.canonicalPacketSha256,
      verdict: "approve", comments: "ok",
    })).ok, true);

    const inv1Live = invocations.get(inv1.id)!;
    const inv2Live = invocations.get(inv2.id)!;
    const obs1 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: depId,
      invocationId: inv1Live.id,
      authenticatedObserverId: "owner-r13",
      observedExecutionStartedAt: inv1Live.pickedUpAt!,
      stateDir,
      expectedBuildId: buildId,
      expectedCandidateContentSha256: digestA,
    });
    const obs2 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: depId,
      invocationId: inv2Live.id,
      authenticatedObserverId: "owner-r13",
      observedExecutionStartedAt: inv2Live.pickedUpAt!,
      stateDir,
      expectedBuildId: buildId,
      expectedCandidateContentSha256: digestA,
    });

    const whEvidence = {
      enrollmentId: whEnr.id,
      enrollmentGeneration: whEnr.generation,
      transport: "https_webhook",
      firstInvocationId: inv1Live.id,
      firstSubmissionId: sub1.submissionId,
      firstSettlementReceiptId: inv1Live.id,
      secondInvocationId: inv2Live.id,
      secondSubmissionId: sub2.submissionId,
      secondSettlementReceiptId: inv2Live.id,
      workerExecutionIdentities: [
        { submissionId: sub1.submissionId, runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256, identitySource: "peer_acceptance" },
        { submissionId: sub2.submissionId, runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256, identitySource: "peer_acceptance" },
      ],
      browserAutomationUsed: false,
      executionOriginEvidence: { observationReceiptIds: [obs1.id, obs2.id] },
    };

    const prodStore = new RuntimeQualificationReceiptStore(
      db.db,
      resolveRuntimeQualificationAuthority({
        stateDir,
        buildId,
        candidateContentSha256: digestA,
        toolSurfaceVersion,
        executionMode: "deployment_qualification",
      }),
    );

    // Mutate transport config revision (updated_at) WITHOUT changing configId or credentialGeneration!
    db.sqlite.prepare(
      "update reviewer_transport_configs set updated_at = ? where id = ?",
    ).run(new Date(Date.now() + 30_000).toISOString(), whCfg.id);

    const subjAfterRevBump = resolveQualificationSubject({
      db,
      registry: agents,
      aliveWorkers: [{ id: workerAgent.id, name: workerAgent.name, capabilities: ["code_edit", "continuation"] }],
      buildId,
      toolSurfaceVersion,
      context: normalizeQualificationContext({ stateDir, enrollmentId: whEnr.id }),
      kind: "external_reviewer_round_trip",
    });

    assert.throws(
      () =>
        prodStore.record({
          kind: "external_reviewer_round_trip",
          buildId,
          serverVersion: "1.0.4",
          toolSurfaceVersion,
          subjectFingerprint: subjAfterRevBump.expectedSubjectFingerprint,
          status: "passed",
          workSessionId: whSession.id,
          routeId: whRoute.id,
          evidence: whEvidence,
        }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "webhook_dispatch_authority_stale",
      "R13-005: changed transportConfigRevision MUST reject historical webhook dispatch evidence even when credentialGeneration is unchanged",
    );

    // Tamper with persisted authority_snapshot_json (even with recomputed SHA-256) so snapshot disagrees with invocationId!
    const badSnap = JSON.stringify({
      invocationId: "wrong-invocation-id",
      enrollmentId: whEnr.id,
      enrollmentGeneration: whEnr.generation,
      routeEpoch: inv1Live.routeEpoch,
      transportConfigId: whCfg.id,
      transportConfigRevision: "active:tampered",
      credentialRefId: cred1.id,
      credentialGeneration: cred1.generation,
    });
    const badSha = createHash("sha256").update(badSnap).digest("hex");
    db.sqlite.prepare(
      "update reviewer_dispatch_attempts set authority_snapshot_json = ?, authority_snapshot_sha256 = ? where invocation_id = ?",
    ).run(badSnap, badSha, inv1Live.id);

    const tamperCheck = verifyExternalReviewerRoundTripEvidenceInDb(db.sqlite, whEvidence, {
      expectedBuildId: buildId,
      expectedCandidateContentSha256: digestA,
      stateDir,
      executionMode: "deployment_qualification",
    });
    assert.equal(tamperCheck.ok, false);
    if (!tamperCheck.ok) {
      assert.equal(
        tamperCheck.code,
        "webhook_dispatch_authority_unverified",
        "R13-005: inconsistent authority_snapshot_json MUST fail closed",
      );
    }
  }

  // =========================================================================
  // 5. K-WAKE-R13-006: Authoritative worker continuation evidence & submission
  //    support distinction!
  // =========================================================================
  {
    const codeOnly = agents.register({
      name: "r13-code-only",
      url: "http://127.0.0.1:45101",
      role: "agent",
      capabilities: ["code_edit"],
      ttlSeconds: 300,
    });

    // Insert non-operational (test_fixture) and expired/wrong-surface reviewed_task receipts for codeOnly
    const rawStore = new RuntimeQualificationReceiptStore(db.db);
    const workerSubj = resolveQualificationSubject({
      db,
      registry: agents,
      aliveWorkers: agents.listAlive().filter((a) => a.role === "agent"),
      buildId,
      toolSurfaceVersion,
      context: normalizeQualificationContext({ stateDir, targetAgentName: codeOnly.name }),
      kind: "reviewed_task_real_agent",
      executionMode: "direct_reviewer",
    });
    const validEvidence = {
      firstSubmissionId: "sub_r13_1",
      secondSubmissionId: "sub_r13_2",
      reviewVerdicts: ["changes_requested", "approve"],
      executionIdentitySha256: "a".repeat(64),
      identitySource: "dispatch_attempt",
      executionIdentitySource: "peer_acceptance",
      fixtureVerification: { passed: true },
    };
    // (a) Non-operational test_fixture receipt -> MUST NOT confer verified continuation!
    rawStore.record({
      kind: "reviewed_task_real_agent",
      buildId,
      serverVersion: "1.0.4",
      toolSurfaceVersion,
      subjectFingerprint: workerSubj.expectedSubjectFingerprint,
      status: "passed",
      agentId: codeOnly.id,
      agentName: codeOnly.name,
      assuranceClass: "test_fixture",
      evidence: validEvidence,
    });
    // (b) Wrong toolSurfaceVersion receipt -> MUST NOT confer verified continuation!
    rawStore.record({
      kind: "reviewed_task_real_agent",
      buildId,
      serverVersion: "1.0.4",
      toolSurfaceVersion: "1.0.4+wrong-surface",
      subjectFingerprint: workerSubj.expectedSubjectFingerprint,
      status: "passed",
      agentId: codeOnly.id,
      agentName: codeOnly.name,
      assuranceClass: "live_server_issued",
      evidence: validEvidence,
    });
    // (c) Expired operational receipt -> MUST NOT confer verified continuation!
    rawStore.record({
      kind: "reviewed_task_real_agent",
      buildId,
      serverVersion: "1.0.4",
      toolSurfaceVersion,
      subjectFingerprint: workerSubj.expectedSubjectFingerprint,
      status: "passed",
      agentId: codeOnly.id,
      agentName: codeOnly.name,
      assuranceClass: "live_server_issued",
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
      evidence: validEvidence,
    });

    const stBefore = evaluateOperationalQualification({
      db,
      buildIdentity: buildId,
      toolSurfaceVersion,
      requiredKinds: ["external_reviewer_round_trip"],
      ...({ stateDir, enrollmentId: enrPull.id, targetAgentName: codeOnly.name } as Record<string, unknown>),
    });
    const itemBefore = stBefore.items.find((i) => i.kind === "external_reviewer_round_trip")!;
    assert.equal(itemBefore.externalReadiness?.workerReadiness?.taskDispatchSupported, true);
    assert.equal(
      itemBefore.externalReadiness?.workerReadiness?.submissionSupported,
      false,
      "R13-006: generic code_edit MUST NOT infer submissionSupported=true",
    );
    assert.equal(
      itemBefore.externalReadiness?.workerReadiness?.continuationSupported,
      "unknown",
      "R13-006: test_fixture, wrong-surface, and expired receipts MUST NOT confer verified continuation",
    );

    // (d) Current, unexpired, operational live_server_issued receipt -> confers verified continuation & submissionSupported=true!
    rawStore.record({
      kind: "reviewed_task_real_agent",
      buildId,
      serverVersion: "1.0.4",
      toolSurfaceVersion,
      subjectFingerprint: workerSubj.expectedSubjectFingerprint,
      status: "passed",
      agentId: codeOnly.id,
      agentName: codeOnly.name,
      assuranceClass: "live_server_issued",
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      evidence: validEvidence,
    });
    const stAfter = evaluateOperationalQualification({
      db,
      buildIdentity: buildId,
      toolSurfaceVersion,
      requiredKinds: ["external_reviewer_round_trip"],
      ...({ stateDir, enrollmentId: enrPull.id, targetAgentName: codeOnly.name } as Record<string, unknown>),
    });
    const itemAfter = stAfter.items.find((i) => i.kind === "external_reviewer_round_trip")!;
    assert.equal(itemAfter.externalReadiness?.workerReadiness?.continuationSupported, "verified");
    assert.equal(itemAfter.externalReadiness?.workerReadiness?.submissionSupported, true);
  }

  db.close();
  console.log("round13-qualification-workflow.test.ts: PASS");
} finally {
  if (prevKontrolBuildId === undefined) delete process.env.KONTROL_BUILD_ID;
  else process.env.KONTROL_BUILD_ID = prevKontrolBuildId;
  if (mockWorker) await mockWorker.close();
  rmSync(tmpRoot, { recursive: true, force: true });
}
