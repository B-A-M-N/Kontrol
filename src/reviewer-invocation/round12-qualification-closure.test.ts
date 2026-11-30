/**
 * K-WAKE Round 12 — Candidate Digest Enforcement, Development vs Operational
 * Assurance Separation, Deployment-Bound Production Acceptance, External Reviewer
 * CLI Workflow, Positive Strict CLI Import, MCP Events Revision, Webhook Dispatch
 * Authority Consumption, and Worker Continuation Readiness Regression Suite
 * (K-WAKE-R12-001 through K-WAKE-R12-009).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRegistryManager } from "../acp-registry.js";
import { importQualificationReceipt } from "../cli/qualification/receipt-import.js";
import { preflightExternalReviewerQualification } from "../cli/qualification/workflows/external-reviewer.js";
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
import {
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
} from "./event-subscriptions.js";
import { createInvocationInspectionService } from "./inspection-service.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createInvocationSettlementService } from "./settlement-service.js";
import { ScopedTransportCredentialStore } from "./transport-credentials.js";
import { createHttpsWebhookTransport, ReviewerTransportConfigRegistry } from "./transports.js";
import { createMcpEventsTransport } from "./transports/mcp-events.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r12-"));

function initGitRepo(dir: string): void {
  const gitId = resolveTestGitIdentity();
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", gitId.email], { cwd: dir });
  execFileSync("git", ["config", "user.name", gitId.name], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# R12 repo\n", "utf8");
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
      authorization: { operatorConfirmed: true, confirmationId: "op-confirm-r12" },
      openedAt: input.openedAt,
      expiresAt: input.expiresAt,
      failureDisposition: "rollback",
      status: input.status ?? "active",
    }),
    "utf8",
  );
}

try {
  const repoDir = join(tmpRoot, "repo");
  const stateDir = join(tmpRoot, "state");
  const artifactDir = join(tmpRoot, "artifact-r12");
  initGitRepo(repoDir);
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(artifactDir, { recursive: true });

  const buildId = "build-r12-cand";
  const digestA = "a".repeat(64);
  const digestB = "b".repeat(64);
  const toolSurfaceVersion = `1.0.4+${digestA}`;

  // Write packaged build-meta.json + generation.json pointing to the isolated artifact (R12-004 & R12-005)
  writeFileSync(
    join(artifactDir, "build-meta.json"),
    JSON.stringify({
      version: "1.0.4",
      buildId,
      contentSha256: digestA,
      gitSha: "0".repeat(40),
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
      generationId: "gen-r12-test",
      activeBuildId: buildId,
      artifactPath: artifactDir,
      activatedAt: new Date().toISOString(),
    }),
    "utf8",
  );

  const config = loadConfig({
    KONTROL_ALLOWED_ROOTS: tmpRoot,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "r12-owner-secret",
    KONTROL_OAUTH_OWNER_TOKEN: "r12-oauth-owner",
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

  // =========================================================================
  // 1. R12-009: Provider name does NOT imply continuation capability; separate
  //    workerReadiness dimensions (`unknown` vs `advertised` vs `verified`)!
  // =========================================================================
  const enrPull = enrollments.create({
    ownerPrincipalId: "owner-r12",
    reviewerPrincipalId: "rev-r12",
    connectorIdentity: "chatgpt-r12",
    provider: "chatgpt",
    allowedWorkspaceIds: [ws.id],
    transport: "scheduled_pull",
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });
  {
    const namedOnly = agents.register({
      name: "codex-no-caps-r12",
      url: "http://127.0.0.1:45001",
      role: "agent",
      capabilities: [],
      ttlSeconds: 300,
      adapterMetadata: { provider: "codex" },
    } as Parameters<typeof agents.register>[0]);
    const stNamed = evaluateOperationalQualification({
      db,
      buildIdentity: buildId,
      toolSurfaceVersion,
      requiredKinds: ["external_reviewer_round_trip"],
      ...({ stateDir, enrollmentId: enrPull.id, targetAgentName: namedOnly.name } as Record<string, unknown>),
    });
    const itemNamed = stNamed.items.find((i) => i.kind === "external_reviewer_round_trip")!;
    assert.equal(itemNamed.availableToExecute, false, "R12-009: provider name alone with empty capabilities MUST NOT mark worker compatible");
    assert.equal(itemNamed.externalReadiness?.workerReadiness?.continuationSupported, "unknown");

    const codeOnly = agents.register({
      name: "code-only-r12",
      url: "http://127.0.0.1:45002",
      role: "agent",
      capabilities: ["code_edit"],
      ttlSeconds: 300,
    });
    const stCode = evaluateOperationalQualification({
      db,
      buildIdentity: buildId,
      toolSurfaceVersion,
      requiredKinds: ["external_reviewer_round_trip"],
      ...({ stateDir, enrollmentId: enrPull.id, targetAgentName: codeOnly.name } as Record<string, unknown>),
    });
    const itemCode = stCode.items.find((i) => i.kind === "external_reviewer_round_trip")!;
    assert.equal(itemCode.externalReadiness?.compatibleWorkerAvailable, true);
    assert.equal(itemCode.externalReadiness?.continuationSupported, false, "R12-009: generic code_edit MUST NOT imply continuationSupported");
    assert.equal(itemCode.externalReadiness?.workerReadiness?.continuationSupported, "unknown");

    const advWorker = agents.register({
      name: "cont-advertised-r12",
      url: "http://127.0.0.1:45003",
      role: "agent",
      capabilities: ["code_edit", "continuation"],
      ttlSeconds: 300,
    });
    const stAdv = evaluateOperationalQualification({
      db,
      buildIdentity: buildId,
      toolSurfaceVersion,
      requiredKinds: ["external_reviewer_round_trip"],
      ...({ stateDir, enrollmentId: enrPull.id, targetAgentName: advWorker.name } as Record<string, unknown>),
    });
    const itemAdv = stAdv.items.find((i) => i.kind === "external_reviewer_round_trip")!;
    assert.equal(itemAdv.externalReadiness?.continuationSupported, true);
    assert.equal(itemAdv.externalReadiness?.workerReadiness?.continuationSupported, "advertised");
  }

  const workerAgent = agents.listAlive().find((a) => a.name === "cont-advertised-r12")!;

  // Helper to run a real two-round review workflow for any enrollment/transport
  async function runTwoRoundFlow(opts: {
    enrollmentId: string;
    reviewerPrincipalId: string;
    connectorIdentity: string;
    transport: "scheduled_pull" | "mcp_events" | "https_webhook";
    deploymentId: string;
    onInvocationCreated?: (invId: string) => Promise<void>;
  }) {
    const reviewerConn = {
      authenticatedRole: "reviewer" as const,
      authenticatedPrincipalId: opts.reviewerPrincipalId,
      connectorIdentity: opts.connectorIdentity,
      externalEnrollmentId: opts.enrollmentId,
      invocationReviewerCatalog: true,
    };
    const session = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner-r12",
      title: `R12 ${opts.transport}`,
    });
    const route = reviewRoutes.configure({
      workSessionId: session.id,
      ownerPrincipalId: "owner-r12",
      ownerContextId: "owner-ctx-r12",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: opts.transport,
      invocationMode: opts.transport === "scheduled_pull" ? "scheduled_pull" : "event_push",
      contextPolicy: "isolated_invocation",
      enrollmentId: opts.enrollmentId,
      maxReviewRounds: 4,
    });
    const runId = `run_r12_${randomUUID()}`;
    const execCanon = canonicalizeExecutionIdentity({ agentId: workerAgent.id, model: "codex-r12" })!;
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
    const filePath = `src/r12-${opts.transport}-${randomUUID().slice(0, 6)}.ts`;
    writeFileSync(join(repoDir, filePath), "export const v = 1;\n", "utf8");
    const snap1 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub1 = await reviewWorkflow.submitForReview({
      workSessionId: session.id,
      diff: snap1.patch,
      diffSha256: createHash("sha256").update(snap1.patch).digest("hex"),
      snapshotKind: snap1.snapshotKind,
      snapshotRef: snap1.snapshotRef,
      changedFiles: snap1.files,
      message: "Round 1",
      producer: { runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256 },
    });
    const inv1Created = invocations.listByWorkSession(session.id)[0]!;
    if (opts.onInvocationCreated) await opts.onInvocationCreated(inv1Created.id);

    const claim1 = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: opts.reviewerPrincipalId,
      connectionContext: reviewerConn,
      invocationId: inv1Created.id,
    });
    assert.equal(claim1.ok, true);
    if (!claim1.ok || claim1.status !== "claimed" || !claim1.invocation || !claim1.fencingToken) throw new Error("claim1");
    const pkt1 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: opts.reviewerPrincipalId,
      connectionContext: reviewerConn,
      invocationId: claim1.invocation.id,
      fencingToken: claim1.fencingToken,
    });
    assert.equal(pkt1.ok, true);
    if (!pkt1.ok) throw new Error("pkt1");
    const s1 = await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: opts.reviewerPrincipalId,
      connectionContext: reviewerConn,
      invocationId: claim1.invocation.id,
      fencingToken: claim1.fencingToken,
      packetSha256: pkt1.canonicalPacketSha256,
      verdict: "changes_requested",
      comments: "Update v to 2",
      requiredActions: ["Update v to 2"],
    });
    assert.equal(s1.ok, true);

    const cont = continuations.claim("worker-r12", { sessionId: session.id });
    assert.ok(cont);
    assert.equal(
      continuations.markDelivered({ id: cont.id, expectedStatus: "claimed", claimOwner: "worker-r12", targetRunId: runId }),
      true,
    );
    continuations.markCompleted(cont.id);

    writeFileSync(join(repoDir, filePath), "export const v = 2;\n", "utf8");
    const snap2 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub2 = await reviewWorkflow.submitForReview({
      workSessionId: session.id,
      diff: snap2.patch,
      diffSha256: createHash("sha256").update(snap2.patch).digest("hex"),
      snapshotKind: snap2.snapshotKind,
      snapshotRef: snap2.snapshotRef,
      changedFiles: snap2.files,
      message: "Round 2",
      producer: { runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256 },
    });
    const inv2Created = invocations.listByWorkSession(session.id).find((i) => i.submissionId === sub2.submissionId)!;
    if (opts.onInvocationCreated) await opts.onInvocationCreated(inv2Created.id);

    const claim2 = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: opts.reviewerPrincipalId,
      connectionContext: reviewerConn,
      invocationId: inv2Created.id,
    });
    assert.equal(claim2.ok, true);
    if (!claim2.ok || claim2.status !== "claimed" || !claim2.invocation || !claim2.fencingToken || !claim2.snapshotRef) throw new Error("claim2");
    const pkt2 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: opts.reviewerPrincipalId,
      connectionContext: reviewerConn,
      invocationId: claim2.invocation.id,
      fencingToken: claim2.fencingToken,
    });
    assert.equal(pkt2.ok, true);
    if (!pkt2.ok) throw new Error("pkt2");
    const requiredPaths = JSON.parse(inv2Created.inspectionManifestJson ?? "{\"requirements\":[]}").requirements
      .filter((r: { kind: string }) => r.kind === "snapshot_file")
      .map((r: { relativePath: string }) => r.relativePath);
    for (const rel of requiredPaths) {
      const fr = await inspections.readSnapshotFile({
        principalRole: "reviewer",
        authenticatedPrincipalId: opts.reviewerPrincipalId,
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
      authenticatedPrincipalId: opts.reviewerPrincipalId,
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
    const obs1 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: opts.deploymentId,
      invocationId: inv1Live.id,
      authenticatedObserverId: "owner-r12",
      observedExecutionStartedAt: inv1Live.pickedUpAt!,
      stateDir,
      expectedBuildId: buildId,
      expectedCandidateContentSha256: digestA,
    });
    const obs2 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: opts.deploymentId,
      invocationId: inv2Live.id,
      authenticatedObserverId: "owner-r12",
      observedExecutionStartedAt: inv2Live.pickedUpAt!,
      stateDir,
      expectedBuildId: buildId,
      expectedCandidateContentSha256: digestA,
    });

    const liveEnr = enrollments.get(opts.enrollmentId)!;
    return {
      session,
      route,
      inv1: inv1Live,
      inv2: inv2Live,
      obs1,
      obs2,
      evidence: {
        enrollmentId: opts.enrollmentId,
        enrollmentGeneration: liveEnr.generation,
        transport: opts.transport,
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
        executionOriginEvidence: { observationReceiptIds: [obs1.id, obs2.id] },
      },
    };
  }

  // =========================================================================
  // 2. R12-001, R12-002, R12-003, R12-004, R12-005:
  //    Mandatory candidate digest, isolated_development assurance guard,
  //    deployment-bound acceptance lookup, CLI workflow preflight, AND
  //    positive packaged-runtime `importQualificationReceipt(..., { strict: true })`!
  // =========================================================================
  const depA = `dep_r12_a_${randomUUID()}`;
  const depB = `dep_r12_b_${randomUUID()}`;
  const openedAtA = new Date(Date.now() - 60_000).toISOString();
  const expiresAtA = new Date(Date.now() + 600_000).toISOString();
  writeDeploymentWindow(stateDir, {
    deploymentId: depA,
    candidateBuildId: buildId,
    candidateContentSha256: digestA,
    openedAt: openedAtA,
    expiresAt: expiresAtA,
  });

  // R12-004: CLI workflow preflight succeeds against active window + artifact + enrollment!
  const pfOk = preflightExternalReviewerQualification({
    stateDir,
    enrollmentId: enrPull.id,
    artifactPath: artifactDir,
  });
  assert.equal(pfOk.ok, true, `R12-004: preflight failed: ${pfOk.blockers.join("; ")}`);
  assert.equal(pfOk.deploymentId, depA);
  assert.equal(pfOk.candidateContentSha256, digestA);

  const flowPull = await runTwoRoundFlow({
    enrollmentId: enrPull.id,
    reviewerPrincipalId: "rev-r12",
    connectorIdentity: "chatgpt-r12",
    transport: "scheduled_pull",
    deploymentId: depA,
  });

  const subjPull = resolveQualificationSubject({
    db,
    registry: agents,
    aliveWorkers: [{ id: workerAgent.id, name: workerAgent.name, capabilities: ["code_edit", "continuation"] }],
    buildId,
    toolSurfaceVersion,
    context: normalizeQualificationContext({ stateDir, enrollmentId: enrPull.id }),
    kind: "external_reviewer_round_trip",
  });
  const basePullReceipt = {
    kind: "external_reviewer_round_trip" as const,
    buildId,
    serverVersion: "1.0.4",
    toolSurfaceVersion,
    subjectFingerprint: subjPull.expectedSubjectFingerprint,
    status: "passed" as const,
    workSessionId: flowPull.session.id,
    routeId: flowPull.route.id,
    evidence: flowPull.evidence,
  };

  // R12-001 negative (a): Missing candidateContentSha256 in deployment_qualification -> DENIED!
  const storeMissingDigest = new RuntimeQualificationReceiptStore(
    db.db,
    resolveRuntimeQualificationAuthority({
      stateDir,
      buildId,
      toolSurfaceVersion,
      executionMode: "deployment_qualification",
    }),
  );
  assert.throws(
    () => storeMissingDigest.record(basePullReceipt),
    (e: unknown) => e instanceof QualificationEvidenceError && e.code === "qualification_runtime_authority_unavailable",
    "R12-001: missing candidateContentSha256 MUST fail closed in deployment_qualification",
  );
  // R12-001 negative (b): Malformed candidateContentSha256 -> DENIED!
  const storeBadDigest = new RuntimeQualificationReceiptStore(
    db.db,
    resolveRuntimeQualificationAuthority({
      stateDir,
      buildId,
      candidateContentSha256: "not-a-64-hex-digest",
      toolSurfaceVersion,
      executionMode: "deployment_qualification",
    }),
  );
  assert.throws(
    () => storeBadDigest.record(basePullReceipt),
    (e: unknown) => e instanceof QualificationEvidenceError && e.code === "qualification_runtime_authority_unavailable",
    "R12-001: malformed candidateContentSha256 MUST fail closed",
  );

  // R12-002: isolated_development authority CANNOT issue operational assurance (`live_server_issued`),
  // but CAN retain non-operational engineering record (`fixture_test`) which does NOT qualify `current()`!
  const devStore = new RuntimeQualificationReceiptStore(
    db.db,
    resolveRuntimeQualificationAuthority({
      stateDir,
      buildId,
      toolSurfaceVersion,
      executionMode: "isolated_development",
    }),
  );
  assert.throws(
    () => devStore.record(basePullReceipt),
    (e: unknown) => e instanceof QualificationEvidenceError && e.code === "development_evidence_not_operational",
    "R12-002: isolated_development MUST NOT issue live_server_issued operational receipt",
  );
  const retainedDev = devStore.record({ ...basePullReceipt, assuranceClass: "test_fixture" });
  assert.equal(retainedDev.assuranceClass, "test_fixture");
  assert.equal(
    devStore.current({ kind: "external_reviewer_round_trip", buildId, subjectFingerprint: subjPull.expectedSubjectFingerprint, toolSurfaceVersion }),
    undefined,
    "R12-002: development fixture_test record MUST NOT satisfy current() operational lookup",
  );

  // R12-005: Positive packaged-runtime strict CLI import (`importQualificationReceipt(..., { strict: true })`)!
  const receiptFile = join(tmpRoot, "r12-strict-import.json");
  writeFileSync(receiptFile, JSON.stringify(basePullReceipt), "utf8");
  const prevState = process.env.KONTROL_STATE_DIR;
  const prevRoots = process.env.KONTROL_ALLOWED_ROOTS;
  const prevSecret = process.env.KONTROL_TUNNEL_REVIEWER_SECRET;
  const prevToolSurf = process.env.KONTROL_TOOL_SURFACE_VERSION;
  try {
    process.env.KONTROL_STATE_DIR = stateDir;
    process.env.KONTROL_ALLOWED_ROOTS = tmpRoot;
    process.env.KONTROL_TUNNEL_REVIEWER_SECRET = "r12-owner-secret";
    process.env.KONTROL_TOOL_SURFACE_VERSION = toolSurfaceVersion;
    const imported = importQualificationReceipt(receiptFile, { strict: true });
    assert.ok(imported.id, "R12-005: strict CLI import against isolated packaged artifact MUST succeed");
    assert.equal(imported.subjectFingerprint, subjPull.expectedSubjectFingerprint);
  } finally {
    if (prevState === undefined) delete process.env.KONTROL_STATE_DIR; else process.env.KONTROL_STATE_DIR = prevState;
    if (prevRoots === undefined) delete process.env.KONTROL_ALLOWED_ROOTS; else process.env.KONTROL_ALLOWED_ROOTS = prevRoots;
    if (prevSecret === undefined) delete process.env.KONTROL_TUNNEL_REVIEWER_SECRET; else process.env.KONTROL_TUNNEL_REVIEWER_SECRET = prevSecret;
    if (prevToolSurf === undefined) delete process.env.KONTROL_TOOL_SURFACE_VERSION; else process.env.KONTROL_TOOL_SURFACE_VERSION = prevToolSurf;
  }

  // R12-003: Deployment-bound receipt acceptance lookup!
  const lookupStore = new RuntimeQualificationReceiptStore(db.db);
  // (a) Exact active deployment depA + digestA + window interval -> FOUND!
  const matchA = lookupStore.current({
    kind: "external_reviewer_round_trip",
    buildId,
    subjectFingerprint: subjPull.expectedSubjectFingerprint,
    toolSurfaceVersion,
    acceptanceContext: { deploymentId: depA, candidateContentSha256: digestA, openedAt: openedAtA, expiresAt: expiresAtA },
  });
  assert.ok(matchA, "R12-003: exact deployment A receipt MUST satisfy deployment A acceptance context");
  // (b) Same build & subject, DIFFERENT deployment depB -> REJECTED!
  const matchB = lookupStore.current({
    kind: "external_reviewer_round_trip",
    buildId,
    subjectFingerprint: subjPull.expectedSubjectFingerprint,
    toolSurfaceVersion,
    acceptanceContext: { deploymentId: depB, candidateContentSha256: digestA, openedAt: openedAtA, expiresAt: expiresAtA },
  });
  assert.equal(matchB, undefined, "R12-003: deployment A receipt MUST NOT satisfy deployment B");
  // (c) Same deployment, DIFFERENT candidate digestB -> REJECTED!
  const matchDigestB = lookupStore.current({
    kind: "external_reviewer_round_trip",
    buildId,
    subjectFingerprint: subjPull.expectedSubjectFingerprint,
    toolSurfaceVersion,
    acceptanceContext: { deploymentId: depA, candidateContentSha256: digestB, openedAt: openedAtA, expiresAt: expiresAtA },
  });
  assert.equal(matchDigestB, undefined, "R12-003: digest A receipt MUST NOT satisfy digest B");
  // (d) Window opened AFTER receipt was created (historical receipt outside window) -> REJECTED!
  const matchFutureWin = lookupStore.current({
    kind: "external_reviewer_round_trip",
    buildId,
    subjectFingerprint: subjPull.expectedSubjectFingerprint,
    toolSurfaceVersion,
    acceptanceContext: {
      deploymentId: depA,
      candidateContentSha256: digestA,
      openedAt: new Date(Date.now() + 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    },
  });
  assert.equal(matchFutureWin, undefined, "R12-003: historical receipt outside window interval MUST NOT satisfy acceptance");

  // =========================================================================
  // 3. R12-006 & R12-008: MCP Events qualification WITHOUT manufactured
  //    externalExecutionId, AND subscription revision immutability enforcement!
  // =========================================================================
  {
    const evSecrets = new SubscriptionSecretStore(stateDir);
    const evSubs = new ReviewerEventSubscriptionStore(db, enrollments, evSecrets, {
      allowedCallbackHosts: ["127.0.0.1"],
      allowLoopbackHttp: true,
      verifyCallback: async () => true,
    });
    const evEnr = enrollments.create({
      ownerPrincipalId: "owner-r12",
      reviewerPrincipalId: "rev-ev-r12",
      connectorIdentity: "chatgpt-ev-r12",
      provider: "chatgpt",
      allowedWorkspaceIds: [ws.id],
      transport: "mcp_events",
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
    });
    const subRes = await evSubs.subscribe({
      principalId: "rev-ev-r12",
      connectorIdentity: "chatgpt-ev-r12",
      enrollmentId: evEnr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:49881/r12-ev",
      filter: { workspaceIds: [ws.id] },
    });
    assert.equal(subRes.ok, true);
    if (!subRes.ok) throw new Error("subRes");
    const evTransport = createMcpEventsTransport({
      subscriptions: evSubs,
      fetchImpl: async () => new Response("ok", { status: 200 }),
    });
    const evBroker = createReviewerInvocationBroker({
      db,
      invocations,
      transports: { mcp_events: evTransport },
    });

    const flowEv = await runTwoRoundFlow({
      enrollmentId: evEnr.id,
      reviewerPrincipalId: "rev-ev-r12",
      connectorIdentity: "chatgpt-ev-r12",
      transport: "mcp_events",
      deploymentId: depA,
      onInvocationCreated: async (invId) => {
        const res = await evBroker.dispatch(invId);
        assert.equal(res.outcome.status, "accepted");
      },
    });

    // R12-008: NO manufactured externalExecutionId required for mcp_events!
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
    const subjEv = resolveQualificationSubject({
      db,
      registry: agents,
      aliveWorkers: [{ id: workerAgent.id, name: workerAgent.name, capabilities: ["code_edit", "continuation"] }],
      buildId,
      toolSurfaceVersion,
      context: normalizeQualificationContext({
        stateDir,
        reviewerTarget: { kind: "external_invocation", enrollmentId: evEnr.id, subscriptionId: subRes.subscription.id },
      }),
      kind: "external_reviewer_round_trip",
    });
    const evReceipt = prodStore.record({
      kind: "external_reviewer_round_trip",
      buildId,
      serverVersion: "1.0.4",
      toolSurfaceVersion,
      subjectFingerprint: subjEv.expectedSubjectFingerprint,
      status: "passed",
      workSessionId: flowEv.session.id,
      routeId: flowEv.route.id,
      evidence: flowEv.evidence, // Note: no externalExecutionId!
    });
    assert.ok(evReceipt.id, "R12-008: mcp_events qualification MUST succeed without manufactured externalExecutionId");

    // R12-006 negative: Mutating subscription updated_at after delivery -> REJECTED!
    db.sqlite.prepare(
      "update reviewer_event_subscriptions set updated_at = ? where id = ?",
    ).run(new Date(Date.now() + 10_000).toISOString(), subRes.subscription.id);
    const revCheck = verifyExternalReviewerRoundTripEvidenceInDb(db.sqlite, flowEv.evidence, {
      expectedBuildId: buildId,
      expectedCandidateContentSha256: digestA,
      stateDir,
      executionMode: "deployment_qualification",
    });
    assert.equal(revCheck.ok, false);
    if (!revCheck.ok) {
      assert.equal(
        revCheck.code,
        "mcp_events_subscription_revision_mismatch",
        "R12-006: mutated subscription revision MUST be rejected",
      );
    }
  }

  // =========================================================================
  // 4. R12-007: HTTPS Webhook qualification consumes persisted dispatch
  //    authority snapshot and rejects stale rotated credential generation!
  // =========================================================================
  {
    const credStore = new ScopedTransportCredentialStore(stateDir);
    const cfgRegistry = new ReviewerTransportConfigRegistry(db);
    const whCfg = cfgRegistry.register({
      ownerPrincipalId: "owner-r12",
      config: {
        kind: "https_webhook",
        providerAdapterId: "generic_webhook",
        endpointRef: "http://127.0.0.1:49882/r12-wh",
        credentialRef: "tcred_r12_wh",
      },
    });
    const cred1 = credStore.put({
      id: "tcred_r12_wh",
      ownerPrincipalId: "owner-r12",
      transportConfigId: whCfg.id,
      providerAdapterId: "generic_webhook",
      permittedOrigin: "http://127.0.0.1:49882",
      secretValue: "r12-wh-secret-gen1",
    });
    const whEnr = enrollments.create({
      ownerPrincipalId: "owner-r12",
      reviewerPrincipalId: "rev-wh-r12",
      connectorIdentity: "chatgpt-wh-r12",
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
          ownerPrincipalId: "owner-r12",
          transportConfigId: whCfg.id,
          providerAdapterId: "generic_webhook",
          targetUrl: "http://127.0.0.1:49882/r12-wh",
        });
        if (!resolved.ok) throw new Error("cred resolve failed");
        return {
          endpointUrl: "http://127.0.0.1:49882/r12-wh",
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
      // K19-003: fixture exercises the unverified generic_webhook execution
      // trigger — controlled qualification mode.
      qualificationMode: true,
    });

    const flowWh = await runTwoRoundFlow({
      enrollmentId: whEnr.id,
      reviewerPrincipalId: "rev-wh-r12",
      connectorIdentity: "chatgpt-wh-r12",
      transport: "https_webhook",
      deploymentId: depA,
      onInvocationCreated: async (invId) => {
        const res = await whBroker.dispatch(invId);
        assert.equal(res.outcome.status, "accepted");
      },
    });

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
    const subjWhGen1 = resolveQualificationSubject({
      db,
      registry: agents,
      aliveWorkers: [{ id: workerAgent.id, name: workerAgent.name, capabilities: ["code_edit", "continuation"] }],
      buildId,
      toolSurfaceVersion,
      context: normalizeQualificationContext({ stateDir, enrollmentId: whEnr.id }),
      kind: "external_reviewer_round_trip",
    });
    const whOk = prodStore.record({
      kind: "external_reviewer_round_trip",
      buildId,
      serverVersion: "1.0.4",
      toolSurfaceVersion,
      subjectFingerprint: subjWhGen1.expectedSubjectFingerprint,
      status: "passed",
      workSessionId: flowWh.session.id,
      routeId: flowWh.route.id,
      evidence: flowWh.evidence,
    });
    assert.ok(whOk.id, "R12-007: webhook qualification matching persisted dispatch authority snapshot MUST succeed");

    // Rotate credential to gen 2 AFTER dispatch -> old gen-1 dispatches MUST NOT certify gen-2 subject!
    credStore.put({
      id: "tcred_r12_wh",
      ownerPrincipalId: "owner-r12",
      transportConfigId: whCfg.id,
      providerAdapterId: "generic_webhook",
      permittedOrigin: "http://127.0.0.1:49882",
      secretValue: "r12-wh-secret-gen2",
    });
    const subjWhGen2 = resolveQualificationSubject({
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
          subjectFingerprint: subjWhGen2.expectedSubjectFingerprint,
          status: "passed",
          workSessionId: flowWh.session.id,
          routeId: flowWh.route.id,
          evidence: flowWh.evidence,
        }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "webhook_dispatch_authority_stale",
      "R12-007: rotated webhook credential generation MUST reject old gen-1 dispatch evidence",
    );
  }

  db.close();
  console.log("round12-qualification-closure.test.ts: PASS");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
