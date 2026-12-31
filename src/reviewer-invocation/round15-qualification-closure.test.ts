/**
 * K-WAKE Round 15 — Create-Only Journal Admission & Complete Reservation
 * Identity, SIGKILL-Recoverable Journal Locking & CAS Revision Enforcement,
 * Operationally Authoritative Terminal Resume, and Complete Missing-Journal
 * Reconciliation Provenance (K-WAKE-R15-001 through K-WAKE-R15-004).
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Client } from "@modelcontextprotocol/client";
import { registerBridgeTools, type BridgeConfig } from "../acp-bridge.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import {
  computeInitialDispatchReservationKey,
  executeExternalReviewerQualification,
  readExternalQualificationExecution,
  writeExternalQualificationExecution,
  type QualificationResumeResult,
} from "../cli/qualification/workflows/external-reviewer.js";
import { importQualificationReceipt } from "../cli/qualification/receipt-import.js";
import { loadConfig } from "../config.js";
import { createContinuationManager } from "../continuation.js";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore } from "../event-log.js";
import { ExternalExecutionObservationStore } from "../qualification/external-execution-observations.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { canonicalizeExecutionIdentity } from "../review-thread/worker-execution-identity.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { resolveTestGitIdentity } from "../test-git-identity.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { createInvocationClaimService } from "./claim-service.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { createInvocationInspectionService } from "./inspection-service.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createInvocationSettlementService } from "./settlement-service.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r15-"));

function initGitRepo(dir: string): void {
  const gitId = resolveTestGitIdentity();
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", gitId.email], { cwd: dir });
  execFileSync("git", ["config", "user.name", gitId.name], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# R15 repo\n", "utf8");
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
      authorization: { operatorConfirmed: true, confirmationId: "op-confirm-r15" },
      openedAt: input.openedAt,
      expiresAt: input.expiresAt,
      failureDisposition: "rollback",
      status: "active",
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
      res.end(JSON.stringify({ agents: [{ name: agentName, description: "R15 mock worker" }] }));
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
        run_id: `remote_r15_${count}`,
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
const prevStateDir = process.env.KONTROL_STATE_DIR;
const prevRoots = process.env.KONTROL_ALLOWED_ROOTS;
const prevSecret = process.env.KONTROL_TUNNEL_REVIEWER_SECRET;
const prevOAuthToken = process.env.KONTROL_OAUTH_OWNER_TOKEN;
const prevToolSurf = process.env.KONTROL_TOOL_SURFACE_VERSION;

try {
  const repoDir = join(tmpRoot, "repo");
  const stateDir = join(tmpRoot, "state");
  const artifactDir = join(tmpRoot, "artifact-r15");
  initGitRepo(repoDir);
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(artifactDir, { recursive: true });

  const buildId = "build-r15-cand";
  const digestA = "f".repeat(64);
  const toolSurfaceVersion = `1.0.4+${digestA}`;
  const depId = `dep_r15_${randomUUID()}`;
  const expectedSchemaVersion = 153;

  process.env.KONTROL_BUILD_ID = buildId;
  process.env.KONTROL_STATE_DIR = stateDir;
  process.env.KONTROL_ALLOWED_ROOTS = tmpRoot;
  process.env.KONTROL_TUNNEL_REVIEWER_SECRET = "r15-owner-secret";
  process.env.KONTROL_OAUTH_OWNER_TOKEN = "synthetic-r15-cli-owner-token";
  process.env.KONTROL_TOOL_SURFACE_VERSION = toolSurfaceVersion;

  writeFileSync(
    join(artifactDir, "build-meta.json"),
    JSON.stringify({
      version: "1.0.4",
      buildId,
      contentSha256: digestA,
      gitSha: "3".repeat(40),
      gitDirty: 0,
      schemaVersion: expectedSchemaVersion,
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
      generationId: "gen-r15-test",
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
    KONTROL_TUNNEL_REVIEWER_SECRET: "r15-owner-secret",
    KONTROL_OAUTH_OWNER_TOKEN: "r15-oauth-owner-fixture",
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

  mockWorker = await startMockAcpWorker("r15-real-worker");
  const workerAgent = agents.register({
    name: "r15-real-worker",
    url: mockWorker.url,
    role: "agent",
    capabilities: ["code_edit", "continuation"],
    ttlSeconds: 300,
  });

  const enrPull = enrollments.create({
    ownerPrincipalId: "owner-r15",
    reviewerPrincipalId: "rev-r15",
    connectorIdentity: "chatgpt-r15",
    provider: "chatgpt",
    allowedWorkspaceIds: [ws.id],
    transport: "scheduled_pull",
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });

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
    principalId: "owner-r15",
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

  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const makeClient = (options?: { principalId?: string; omitPrincipal?: boolean }): Client => ({
    callTool: async ({ name, arguments: args }: { name: string; arguments?: Record<string, unknown> }) => {
      toolCalls.push({ name, args: args ?? {} });
      if (name === "get_runtime_qualification_identity") {
        return {
          structuredContent: {
            buildId,
            serverVersion: "1.0.4",
            toolSurfaceVersion,
            candidateContentSha256: digestA,
            schemaVersion: expectedSchemaVersion,
            schemaContractOk: true,
            activeQualificationDeploymentId: depId,
            ...(options?.omitPrincipal ? {} : { authenticatedPrincipalId: options?.principalId ?? "owner-r15" }),
            approvalSubjectFingerprint: "",
            webuiSubjectFingerprint: "",
            webuiSubject: {},
          },
        };
      }
      const handler = handlers.get(name);
      if (!handler) throw new Error(`Unknown MCP tool: ${name}`);
      return handler(args ?? {});
    },
    close: async () => undefined,
  } as unknown as Client);

  async function settleTwoRoundsOnWorkSession(workSessionId: string) {
    const runRow = db.sqlite.prepare(
      "select run_id as runId from acp_runs where work_session_id = ? limit 1",
    ).get(workSessionId) as { runId?: string } | undefined;
    assert.ok(runRow?.runId);
    const execCanon = canonicalizeExecutionIdentity({ agentId: workerAgent.id, model: "r15-model" })!;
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
      authenticatedPrincipalId: "rev-r15",
      connectorIdentity: "chatgpt-r15",
      externalEnrollmentId: enrPull.id,
      invocationReviewerCatalog: true,
    };

    const markerName = `qual-r15-${randomUUID().slice(0, 8)}.txt`;
    writeFileSync(join(repoDir, markerName), "version=1\n", "utf8");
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
    const claim1 = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r15",
      connectionContext: reviewerConn,
      invocationId: inv1.id,
    });
    if (!claim1.ok || claim1.status !== "claimed" || !claim1.invocation || !claim1.fencingToken) throw new Error("claim1");
    const pkt1 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r15",
      connectionContext: reviewerConn,
      invocationId: claim1.invocation.id,
      fencingToken: claim1.fencingToken,
    });
    if (!pkt1.ok) throw new Error("pkt1");
    assert.equal((await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r15",
      connectionContext: reviewerConn,
      invocationId: claim1.invocation.id,
      fencingToken: claim1.fencingToken,
      packetSha256: pkt1.canonicalPacketSha256,
      verdict: "changes_requested",
      comments: "Update to version=2",
      requiredActions: ["Update to version=2"],
    })).ok, true);

    const cont = continuations.claim("worker-r15", { sessionId: workSessionId })!;
    continuations.markDelivered({ id: cont.id, expectedStatus: "claimed", claimOwner: "worker-r15", targetRunId: runRow.runId });

    writeFileSync(join(repoDir, markerName), "version=2\n", "utf8");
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
        "Updated qualification marker to version=2 per reviewer feedback.",
        "## Scope",
        `- ${markerName}`,
        "## Changes",
        `- \`${markerName}\`: Bumped marker to version=2 — Satisfy Round 1 review change request.`,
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
      authenticatedPrincipalId: "rev-r15",
      connectionContext: reviewerConn,
      invocationId: inv2.id,
    });
    if (!claim2.ok || claim2.status !== "claimed" || !claim2.invocation || !claim2.fencingToken || !claim2.snapshotRef) throw new Error("claim2");
    const pkt2 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r15",
      connectionContext: reviewerConn,
      invocationId: claim2.invocation.id,
      fencingToken: claim2.fencingToken,
    });
    if (!pkt2.ok) throw new Error("pkt2");
    const requiredPaths = JSON.parse(inv2.inspectionManifestJson ?? "{\"requirements\":[]}").requirements
      .filter((r: { kind: string }) => r.kind === "snapshot_file")
      .map((r: { relativePath: string }) => r.relativePath);
    for (const rel of requiredPaths) {
      assert.equal((await inspections.readSnapshotFile({
        principalRole: "reviewer",
        authenticatedPrincipalId: "rev-r15",
        connectionContext: reviewerConn,
        invocationId: claim2.invocation.id,
        fencingToken: claim2.fencingToken,
        snapshotRef: claim2.snapshotRef,
        relativePath: rel,
      })).ok, true);
    }
    assert.equal((await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r15",
      connectionContext: reviewerConn,
      invocationId: claim2.invocation.id,
      fencingToken: claim2.fencingToken,
      packetSha256: pkt2.canonicalPacketSha256,
      verdict: "approve",
      comments: "Approved",
    })).ok, true);

    const inv1Live = invocations.get(inv1.id)!;
    const inv2Live = invocations.get(inv2.id)!;
    const obs1 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: depId,
      invocationId: inv1Live.id,
      authenticatedObserverId: "owner-r15",
      observedExecutionStartedAt: inv1Live.pickedUpAt!,
      supportingEvidenceRef: "operator-log:r15-round1",
      stateDir,
      expectedBuildId: buildId,
      expectedCandidateContentSha256: digestA,
    });
    const obs2 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: depId,
      invocationId: inv2Live.id,
      authenticatedObserverId: "owner-r15",
      observedExecutionStartedAt: inv2Live.pickedUpAt!,
      supportingEvidenceRef: "operator-log:r15-round2",
      stateDir,
      expectedBuildId: buildId,
      expectedCandidateContentSha256: digestA,
    });
    unlinkSync(join(repoDir, markerName));
    return { obs1, obs2 };
  }

  // =========================================================================
  // 1. K-WAKE-R15-001: Create-only journal admission & complete dispatch
  //    reservation identity (principal + workspace + clientMutationId).
  // =========================================================================
  const qualId1 = `extqual_r15_create_${randomUUID().slice(0, 8)}`;
  let wsId1 = "";
  let mutId1 = "";
  {
    const dispatchesBefore = mockWorker.dispatchCount();
    const client = makeClient({ principalId: "owner-r15" });
    const first = await executeExternalReviewerQualification(
      [
        "--enrollment-id", enrPull.id,
        "--agent", workerAgent.name,
        "--workspace", repoDir,
        "--qualification-id", qualId1,
        "--no-wait",
      ],
      { client, stateDir, artifactPath: artifactDir },
    );
    assert.equal(first.status, "awaiting_settlement");
    wsId1 = String(first.workSessionId);
    const j1 = readExternalQualificationExecution(stateDir, qualId1)!;
    mutId1 = j1.clientMutationId;
    assert.equal(j1.dispatchPrincipalId, "owner-r15");
    assert.equal(
      j1.dispatchReservationKey,
      computeInitialDispatchReservationKey("owner-r15", ws.id, mutId1),
      "R15-001: journal must persist exact initial-dispatch-v1 reservation key",
    );

    // (a) Repeat fresh invocation using same qualificationId -> rejected BEFORE open_workspace/dispatch!
    toolCalls.length = 0;
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          [
            "--enrollment-id", enrPull.id,
            "--agent", workerAgent.name,
            "--workspace", repoDir,
            "--qualification-id", qualId1,
            "--no-wait",
          ],
          { client, stateDir, artifactPath: artifactDir },
        ),
      /already exists.*--resume/i,
      "R15-001: repeated fresh creation with existing qualificationId MUST fail closed",
    );
    assert.deepEqual(
      toolCalls.map((c) => c.name),
      ["get_runtime_qualification_identity"],
      "R15-001: repeated fresh creation MUST NOT open workspace or dispatch worker",
    );
    assert.equal(mockWorker.dispatchCount(), dispatchesBefore + 1);

    // (b) Create-only inside journal lock rejects concurrent creation!
    assert.throws(
      () =>
        writeExternalQualificationExecution(
          stateDir,
          { ...j1, revision: 1, status: "prepared" },
          { createOnly: true },
        ),
      /already exists.*--resume/i,
      "R15-001: createOnly inside journal lock MUST refuse overwriting existing journal",
    );

    // (c) Resume using a DIFFERENT authenticated dispatch principal -> fails closed!
    const otherPrincipalClient = makeClient({ principalId: "other-principal-r15" });
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          ["--enrollment-id", enrPull.id, "--resume", qualId1, "--no-wait"],
          { client: otherPrincipalClient, stateDir, artifactPath: artifactDir },
        ),
      /belongs to dispatch principal "owner-r15", not current authenticated principal "other-principal-r15"/i,
      "R15-001: resuming across different dispatch principals MUST fail closed",
    );
    assert.equal(mockWorker.dispatchCount(), dispatchesBefore + 1);
  }

  // =========================================================================
  // 2. K-WAKE-R15-002: SIGKILL-recoverable journal locking, live-lock respect,
  //    monotonic CAS revision enforcement, and disallowed lifecycle transitions.
  // =========================================================================
  {
    const lockTestId = `extqual_r15_lock_${randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    const baseRec = {
      qualificationId: lockTestId,
      revision: 1,
      deploymentId: depId,
      candidateBuildId: buildId,
      candidateContentSha256: digestA,
      expectedToolSurfaceVersion: toolSurfaceVersion,
      expectedSchemaVersion,
      enrollmentId: enrPull.id,
      enrollmentGeneration: enrPull.generation,
      transport: "scheduled_pull",
      agentName: workerAgent.name,
      clientMutationId: `ext-qual:${depId}:${enrPull.id}:${lockTestId}`,
      status: "prepared" as const,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    writeExternalQualificationExecution(stateDir, baseRec, { createOnly: true });

    // (a) Spawn a real child subprocess that acquires the lock and gets SIGKILLed!
    const childScript = `
      import { acquireQualificationJournalLock } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "src/cli/qualification/workflows/external-reviewer.ts")).href)};
      acquireQualificationJournalLock(${JSON.stringify(stateDir)}, ${JSON.stringify(lockTestId)});
      process.stdout.write("LOCKED\\n");
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "-e", childScript], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((resolve, reject) => {
      let buf = "";
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("LOCKED")) resolve();
      });
      child.once("exit", (code) => reject(new Error(`lock holder exited early (${String(code)})`)));
    });

    // While child is ALIVE holding the lock, a concurrent write MUST NOT steal the lock!
    assert.throws(
      () =>
        writeExternalQualificationExecution(
          stateDir,
          { ...baseRec, revision: 2, status: "dispatching", updatedAt: new Date().toISOString() },
          { expectedRevision: 1 },
        ),
      /lock busy/i,
      "R15-002: live subprocess holding journal lock MUST NOT be stolen",
    );

    // SIGKILL the subprocess so its finally block NEVER runs!
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));

    // Now the dead lock MUST be positively detected and recovered!
    writeExternalQualificationExecution(
      stateDir,
      { ...baseRec, revision: 2, status: "dispatching", updatedAt: new Date().toISOString() },
      { expectedRevision: 1 },
    );
    const afterRecover = readExternalQualificationExecution(stateDir, lockTestId)!;
    assert.equal(afterRecover.revision, 2);
    assert.equal(afterRecover.status, "dispatching");

    // (b) Concurrent/stale CAS update: advance to dispatched (rev 3) -> qualified (rev 4),
    // then stale writer holding rev 3 tries to write awaiting_settlement -> REJECTED!
    writeExternalQualificationExecution(
      stateDir,
      { ...afterRecover, revision: 3, status: "dispatched", workSessionId: "ws_cas_test", updatedAt: new Date().toISOString() },
      { expectedRevision: 2 },
    );
    writeExternalQualificationExecution(
      stateDir,
      { ...afterRecover, revision: 4, status: "qualified", workSessionId: "ws_cas_test", updatedAt: new Date().toISOString() },
      { expectedRevision: 3 },
    );
    assert.throws(
      () =>
        writeExternalQualificationExecution(
          stateDir,
          { ...afterRecover, revision: 4, status: "awaiting_settlement", workSessionId: "ws_cas_test", updatedAt: new Date().toISOString() },
          { expectedRevision: 3 },
        ),
      /revision conflict/i,
      "R15-002: stale concurrent writer with old expectedRevision MUST be rejected",
    );

    // (c) Disallowed lifecycle transition (qualified -> awaiting_settlement) even with matching revision -> REJECTED!
    assert.throws(
      () =>
        writeExternalQualificationExecution(
          stateDir,
          { ...afterRecover, revision: 5, status: "awaiting_settlement", workSessionId: "ws_cas_test", updatedAt: new Date().toISOString() },
          { expectedRevision: 4 },
        ),
      /Disallowed qualification lifecycle transition "qualified" -> "awaiting_settlement"/i,
      "R15-002: terminal qualified journal MUST NOT regress to awaiting_settlement",
    );
    unlinkSync(join(stateDir, "qualification-executions", `external-reviewer-${lockTestId}.json`));
  }

  // =========================================================================
  // 3. K-WAKE-R15-003: Already-qualified resume enforces canonical operational
  //    eligibility (expired, legacy_import, test_fixture, wrong-deployment,
  //    stale-subject) while preserving historical admission evidence!
  // =========================================================================
  let admittedReceiptId = "";
  {
    const settled = await settleTwoRoundsOnWorkSession(wsId1);
    const client = makeClient({ principalId: "owner-r15" });
    const qualified = await executeExternalReviewerQualification(
      [
        "--enrollment-id", enrPull.id,
        "--resume", wsId1,
        "--obs1", settled.obs1.id,
        "--obs2", settled.obs2.id,
        "--no-wait",
      ],
      { client, stateDir, artifactPath: artifactDir, importReceipt: importQualificationReceipt },
    );
    assert.equal(qualified.ok, true);
    admittedReceiptId = String((qualified.receipt as { id: string }).id);

    // (a) Valid current receipt -> historicallyAdmitted=true, currentlyQualified=true
    const validResume = await executeExternalReviewerQualification(
      ["--enrollment-id", enrPull.id, "--resume", wsId1, "--no-wait"],
      { client, stateDir, artifactPath: artifactDir, importReceipt: importQualificationReceipt },
    );
    assert.equal(validResume.ok, true);
    assert.equal(validResume.status, "qualified");
    assert.deepEqual(validResume.resumeEligibility, {
      historicallyAdmitted: true,
      currentlyQualified: true,
      receiptId: admittedReceiptId,
    });

    const origRow = db.sqlite.prepare(
      "select assurance_class as assuranceClass, expires_at as expiresAt, evidence_json as evidenceJson, subject_fingerprint as subjectFingerprint from runtime_qualification_receipts where id = ?",
    ).get(admittedReceiptId) as {
      assuranceClass: string;
      expiresAt: string | null;
      evidenceJson: string;
      subjectFingerprint: string;
    };

    const restoreRow = () => {
      db.sqlite.prepare(
        "update runtime_qualification_receipts set assurance_class = ?, expires_at = ?, evidence_json = ?, subject_fingerprint = ? where id = ?",
      ).run(origRow.assuranceClass, origRow.expiresAt, origRow.evidenceJson, origRow.subjectFingerprint, admittedReceiptId);
    };

    const staleMutations: Array<{ label: string; mutate: () => void; reasonRe: RegExp }> = [
      {
        label: "expired receipt",
        mutate: () =>
          db.sqlite.prepare("update runtime_qualification_receipts set expires_at = ? where id = ?")
            .run(new Date(Date.now() - 10_000).toISOString(), admittedReceiptId),
        reasonRe: /expired/i,
      },
      {
        label: "legacy_import receipt",
        mutate: () =>
          db.sqlite.prepare("update runtime_qualification_receipts set assurance_class = 'legacy_import' where id = ?")
            .run(admittedReceiptId),
        reasonRe: /assuranceClass/i,
      },
      {
        label: "test_fixture receipt",
        mutate: () =>
          db.sqlite.prepare("update runtime_qualification_receipts set assurance_class = 'test_fixture' where id = ?")
            .run(admittedReceiptId),
        reasonRe: /assuranceClass/i,
      },
      {
        label: "wrong-deployment receipt",
        mutate: () => {
          const ev = JSON.parse(origRow.evidenceJson) as Record<string, unknown>;
          ev.verifiedDeploymentId = "dep_wrong_other";
          db.sqlite.prepare("update runtime_qualification_receipts set evidence_json = ? where id = ?")
            .run(JSON.stringify(ev), admittedReceiptId);
        },
        reasonRe: /deployment provenance/i,
      },
      {
        label: "stale-subject receipt",
        mutate: () =>
          db.sqlite.prepare("update runtime_qualification_receipts set subject_fingerprint = ? where id = ?")
            .run("0".repeat(64), admittedReceiptId),
        reasonRe: /subjectFingerprint.*is stale/i,
      },
    ];

    for (const tc of staleMutations) {
      tc.mutate();
      try {
        const res = await executeExternalReviewerQualification(
          ["--enrollment-id", enrPull.id, "--resume", wsId1, "--no-wait"],
          { client, stateDir, artifactPath: artifactDir, importReceipt: importQualificationReceipt },
        );
        assert.equal(res.ok, false, `R15-003: ${tc.label} MUST NOT report ok=true`);
        assert.equal(res.status, "stale_qualification", `R15-003: ${tc.label} MUST report stale_qualification`);
        const elig = res.resumeEligibility as QualificationResumeResult;
        assert.equal(elig.historicallyAdmitted, true, `R15-003: ${tc.label} MUST preserve historicallyAdmitted=true`);
        assert.equal(elig.currentlyQualified, false, `R15-003: ${tc.label} MUST report currentlyQualified=false`);
        assert.equal(elig.receiptId, admittedReceiptId);
        assert.match(elig.staleReason ?? "", tc.reasonRe, `R15-003: ${tc.label} staleReason mismatch`);

        // Confirm historical receipt count did NOT grow (no replacement receipt manufactured)
        const cnt = (db.sqlite.prepare(
          "select count(*) as cnt from runtime_qualification_receipts where work_session_id = ?",
        ).get(wsId1) as { cnt: number }).cnt;
        assert.equal(cnt, 1, `R15-003: ${tc.label} MUST NOT manufacture a replacement receipt`);
      } finally {
        restoreRow();
      }
    }
  }

  // =========================================================================
  // 4. K-WAKE-R15-004: Missing-journal reconciliation requires complete
  //    original qualification dispatch provenance (accepted ACP attempt,
  //    initial_dispatch_reservations, principal match, deployment window).
  // =========================================================================
  {
    const client = makeClient({ principalId: "owner-r15" });
    const journalFile = join(stateDir, "qualification-executions", `external-reviewer-${qualId1}.json`);
    unlinkSync(journalFile);

    // (a) Wrong principal -> unrecoverable!
    const wrongPrincipalClient = makeClient({ principalId: "intruder-r15" });
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          ["--enrollment-id", enrPull.id, "--resume", wsId1, "--reconcile-missing-journal", "--no-wait"],
          { client: wrongPrincipalClient, stateDir, artifactPath: artifactDir },
        ),
      /Unrecoverable missing journal.*principal/i,
      "R15-004: principal mismatch MUST fail missing-journal reconciliation",
    );

    // (b) Wrong --mutation-id against initial_dispatch_reservations -> unrecoverable!
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          [
            "--enrollment-id", enrPull.id,
            "--resume", wsId1,
            "--reconcile-missing-journal",
            "--mutation-id", "wrong-mutation-id-r15",
            "--no-wait",
          ],
          { client, stateDir, artifactPath: artifactDir },
        ),
      /Unrecoverable missing journal.*initial_dispatch_reservations/i,
      "R15-004: mismatched mutationId against reservation key MUST fail reconciliation",
    );

    // (c) No accepted ACP dispatch attempt -> unrecoverable!
    db.sqlite.prepare(
      "update acp_run_dispatch_attempts set status = 'failed' where run_id in (select run_id from acp_runs where work_session_id = ?)",
    ).run(wsId1);
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          ["--enrollment-id", enrPull.id, "--resume", wsId1, "--reconcile-missing-journal", "--no-wait"],
          { client, stateDir, artifactPath: artifactDir },
        ),
      /Unrecoverable missing journal.*no accepted ACP dispatch attempt/i,
      "R15-004: missing accepted ACP attempt MUST fail reconciliation",
    );
    db.sqlite.prepare(
      "update acp_run_dispatch_attempts set status = 'accepted' where run_id in (select run_id from acp_runs where work_session_id = ?)",
    ).run(wsId1);

    // (d) Session created outside active qualification deployment window -> unrecoverable!
    const origCreatedAt = (db.sqlite.prepare(
      "select created_at as createdAt from work_sessions where id = ?",
    ).get(wsId1) as { createdAt: string }).createdAt;
    db.sqlite.prepare("update work_sessions set created_at = ? where id = ?")
      .run(new Date(Date.now() - 3_600_000).toISOString(), wsId1);
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          ["--enrollment-id", enrPull.id, "--resume", wsId1, "--reconcile-missing-journal", "--no-wait"],
          { client, stateDir, artifactPath: artifactDir },
        ),
      /Unrecoverable missing journal.*outside active qualification deployment window/i,
      "R15-004: session created outside active deployment window MUST fail reconciliation",
    );
    db.sqlite.prepare("update work_sessions set created_at = ? where id = ?").run(origCreatedAt, wsId1);

    // (e) Valid provenance WITH exact --mutation-id -> succeeds and reconciles cleanly!
    const reconciled = await executeExternalReviewerQualification(
      [
        "--enrollment-id", enrPull.id,
        "--resume", wsId1,
        "--reconcile-missing-journal",
        "--mutation-id", mutId1,
        "--no-wait",
      ],
      { client, stateDir, artifactPath: artifactDir, importReceipt: importQualificationReceipt },
    );
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.status, "qualified");
    assert.equal((reconciled.receipt as { id: string }).id, admittedReceiptId);
  }

  // =========================================================================
  // 5. K-WAKE-R16-001: Omitted authenticatedPrincipalId fails closed before
  //    any mutation (never falls back to enrollment owner metadata).
  // =========================================================================
  {
    toolCalls.length = 0;
    const noPrincipalClient = makeClient({ omitPrincipal: true });
    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          ["--enrollment-id", enrPull.id, "--agent", workerAgent.name, "--workspace", repoDir, "--no-wait"],
          { client: noPrincipalClient, stateDir, artifactPath: artifactDir },
        ),
      /Authenticated dispatch principal identity unavailable/i,
      "R16-001: missing authenticatedPrincipalId MUST fail closed on fresh run",
    );
    assert.deepEqual(
      toolCalls.map((c) => c.name),
      ["get_runtime_qualification_identity"],
      "R16-001: missing authenticatedPrincipalId MUST NOT execute any mutating tool",
    );

    await assert.rejects(
      () =>
        executeExternalReviewerQualification(
          ["--enrollment-id", enrPull.id, "--resume", wsId1, "--no-wait"],
          { client: noPrincipalClient, stateDir, artifactPath: artifactDir },
        ),
      /Authenticated dispatch principal identity unavailable/i,
      "R16-001: missing authenticatedPrincipalId MUST fail closed on resume",
    );
  }

  // =========================================================================
  // 6. K-WAKE-R16-002: Two simultaneous reclaimers competing for an abandoned
  //    dead lock NEVER displace a newly acquired live owner!
  // =========================================================================
  {
    const raceLockId = `extqual_r16_race_${randomUUID().slice(0, 8)}`;
    const holderScript = `
      import { acquireQualificationJournalLock } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "src/cli/qualification/workflows/external-reviewer.ts")).href)};
      acquireQualificationJournalLock(${JSON.stringify(stateDir)}, ${JSON.stringify(raceLockId)});
      process.stdout.write("DEAD_HOLDER_READY\\n");
      setInterval(() => {}, 1000);
    `;
    const deadHolder = spawn(process.execPath, ["--import", "tsx", "-e", holderScript], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((resolve, reject) => {
      let buf = "";
      deadHolder.stdout.on("data", (c) => {
        buf += c.toString("utf8");
        if (buf.includes("DEAD_HOLDER_READY")) resolve();
      });
      deadHolder.once("exit", (code) => reject(new Error(`deadHolder exited early (${String(code)})`)));
    });
    deadHolder.kill("SIGKILL");
    await new Promise<void>((resolve) => deadHolder.once("exit", () => resolve()));

    // Spawn two reclaimers that synchronize at a stdin barrier AFTER loading tsx
    // so both hit acquireQualificationJournalLock() simultaneously against the
    // exact same abandoned lock! Whichever wins holds for 400ms (longer than
    // the loser's ~200ms wait budget) and verifies its holderId is STILL intact.
    const reclaimerScript = `
      import { readFileSync } from "node:fs";
      import {
        acquireQualificationJournalLock,
        releaseQualificationJournalLock,
      } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "src/cli/qualification/workflows/external-reviewer.ts")).href)};
      process.stdout.write("BARRIER_READY\\n");
      await new Promise((resolve) => process.stdin.once("data", resolve));
      try {
        const handle = acquireQualificationJournalLock(${JSON.stringify(stateDir)}, ${JSON.stringify(raceLockId)});
        await new Promise((r) => setTimeout(r, 400));
        const onDisk = JSON.parse(readFileSync(handle.lockPath, "utf8"));
        const intact = onDisk.holderId === handle.holderId && onDisk.pid === process.pid;
        releaseQualificationJournalLock(handle);
        process.stdout.write("RESULT:" + JSON.stringify({ acquired: true, intact }) + "\\n");
      } catch (err) {
        process.stdout.write("RESULT:" + JSON.stringify({ acquired: false, error: String(err) }) + "\\n");
      }
    `;
    const spawnBarrierReclaimer = () => {
      const proc = spawn(process.execPath, ["--import", "tsx", "-e", reclaimerScript], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let errOut = "";
      const ready = new Promise<void>((resolve, reject) => {
        proc.stdout.on("data", (c) => {
          out += c.toString("utf8");
          if (out.includes("BARRIER_READY")) resolve();
        });
        proc.stderr.on("data", (c) => { errOut += c.toString("utf8"); });
        proc.once("exit", (code) => reject(new Error(`reclaimer exited before barrier (${String(code)}): ${errOut}`)));
      });
      const done = new Promise<{ acquired: boolean; intact?: boolean; error?: string }>((resolve, reject) => {
        proc.once("exit", (code) => {
          if (code !== 0) return reject(new Error(`reclaimer exited ${String(code)}: ${errOut}`));
          const line = out.split("\n").find((l) => l.startsWith("RESULT:"));
          if (!line) return reject(new Error(`missing RESULT line in "${out}"`));
          resolve(JSON.parse(line.slice("RESULT:".length)) as { acquired: boolean; intact?: boolean; error?: string });
        });
      });
      return { proc, ready, done };
    };

    const rA = spawnBarrierReclaimer();
    const rB = spawnBarrierReclaimer();
    await Promise.all([rA.ready, rB.ready]);
    rA.proc.stdin.end("GO\n");
    rB.proc.stdin.end("GO\n");
    const [resA, resB] = await Promise.all([rA.done, rB.done]);
    const winners = [resA, resB].filter((r) => r.acquired);
    const losers = [resA, resB].filter((r) => !r.acquired);
    assert.equal(winners.length, 1, `R16-002: exactly one simultaneous reclaimer must win the abandoned lock (got A=${JSON.stringify(resA)}, B=${JSON.stringify(resB)})`);
    assert.equal(winners[0]!.intact, true, "R16-002: live winner's lock MUST NOT be displaced by concurrent reclaimer");
    assert.equal(losers.length, 1);
    assert.match(losers[0]!.error ?? "", /lock busy/i);
  }

  db.close();
  console.log("round15-qualification-closure.test.ts: PASS");
} finally {
  if (prevKontrolBuildId === undefined) delete process.env.KONTROL_BUILD_ID;
  else process.env.KONTROL_BUILD_ID = prevKontrolBuildId;
  if (prevStateDir === undefined) delete process.env.KONTROL_STATE_DIR;
  else process.env.KONTROL_STATE_DIR = prevStateDir;
  if (prevRoots === undefined) delete process.env.KONTROL_ALLOWED_ROOTS;
  else process.env.KONTROL_ALLOWED_ROOTS = prevRoots;
  if (prevSecret === undefined) delete process.env.KONTROL_TUNNEL_REVIEWER_SECRET;
  else process.env.KONTROL_TUNNEL_REVIEWER_SECRET = prevSecret;
  if (prevOAuthToken === undefined) delete process.env.KONTROL_OAUTH_OWNER_TOKEN;
  else process.env.KONTROL_OAUTH_OWNER_TOKEN = prevOAuthToken;
  if (prevToolSurf === undefined) delete process.env.KONTROL_TOOL_SURFACE_VERSION;
  else process.env.KONTROL_TOOL_SURFACE_VERSION = prevToolSurf;
  if (mockWorker) await mockWorker.close();
  try {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    if (process.platform !== "win32") throw error;
  }
}
