/**
 * K-WAKE Round 10 — Authority Closure, Observation Admission, Mission Evidence
 * Unification, and MCP Events Dispatch Hardening Regression Suite
 * (K-WAKE-R10-001 through K-WAKE-R10-013).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRegistryManager } from "../acp-registry.js";
import { registerInvocationReviewerTools } from "../bridge/invocation-reviewer-tools.js";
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
  verifyExternalReviewerRoundTripEvidenceInDb,
} from "../qualification/runtime-receipts.js";
import {
  UnconfiguredQualificationTargetError,
  resolveQualificationSubject,
} from "../qualification/subject-resolver.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { canonicalizeExecutionIdentity } from "../review-thread/worker-execution-identity.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createRuntimeIdentity } from "../runtime-identity.js";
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
import { ScopedTransportCredentialStore } from "./transport-credentials.js";
import { createHttpsWebhookTransport, ReviewerTransportConfigRegistry } from "./transports.js";
import { createMcpEventsTransport } from "./transports/mcp-events.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r10-"));

function initGitRepo(dir: string): void {
  const gitId = resolveTestGitIdentity();
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", gitId.email], { cwd: dir });
  execFileSync("git", ["config", "user.name", gitId.name], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# R10 repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

try {
  const repoDir = join(tmpRoot, "repo");
  const stateDir = join(tmpRoot, "state");
  initGitRepo(repoDir);
  mkdirSync(stateDir, { recursive: true });

  const config = loadConfig({
    KONTROL_ALLOWED_ROOTS: tmpRoot,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "r10-rev-secret",
    KONTROL_OAUTH_OWNER_TOKEN: "r10-owner-token-fixture",
  });
  createRuntimeIdentity(stateDir, { buildId: "build-r10", gitSha: "abc123", gitDirty: 0 });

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
  const receiptStore = new RuntimeQualificationReceiptStore(db.db, {
    stateDir,
    buildId: "build-r10",
    toolSurfaceVersion: "ts-r10",
    candidateContentSha256: "c".repeat(64),
    executionMode: "deployment_qualification",
  });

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
  // 1. R10-013: Unconfigured external qualification has ZERO browser fallback
  // =========================================================================
  {
    assert.throws(
      () =>
        resolveQualificationSubject({
          db,
          registry: agents,
          aliveWorkers: [],
          buildId: "build-r10",
          toolSurfaceVersion: "ts-r10",
          context: normalizeQualificationContext({ stateDir }),
          kind: "external_reviewer_round_trip",
        }),
      (e: unknown) => e instanceof UnconfiguredQualificationTargetError,
      "R10-013: unconfigured external_reviewer_round_trip MUST throw UnconfiguredQualificationTargetError instead of falling back to browser subject",
    );

    const status = evaluateOperationalQualification({
      db,
      buildIdentity: "build-r10",
      toolSurfaceVersion: "ts-r10",
      requiredKinds: ["external_reviewer_round_trip"],
    });
    const extItem = status.items.find((i) => i.kind === "external_reviewer_round_trip");
    assert.ok(extItem);
    assert.equal(extItem.state, "missing");
    assert.equal(extItem.availableToExecute, false);
    assert.equal(extItem.expectedSubjectFingerprint, "");
    assert.equal(extItem.subjectMaterial, undefined, "R10-013: MUST NOT substitute browser subjectMaterial");
  }

  // Enroll external reviewer
  const enr = enrollments.create({
    ownerPrincipalId: "owner-r10",
    reviewerPrincipalId: "rev-r10",
    connectorIdentity: "chatgpt-r10",
    provider: "chatgpt",
    allowedWorkspaceIds: [ws.id],
    transport: "scheduled_pull",
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });
  const reviewerConn = {
    authenticatedRole: "reviewer" as const,
    authenticatedPrincipalId: "rev-r10",
    connectorIdentity: "chatgpt-r10",
    externalEnrollmentId: enr.id,
    invocationReviewerCatalog: true,
  };

  // =========================================================================
  // 2. R10-007: Compatible-worker availability excludes read-only-only workers
  // =========================================================================
  {
    const roWorker = agents.register({
      name: "audit-only-r10",
      url: "http://127.0.0.1:43001",
      role: "agent",
      capabilities: ["read_only_audit"],
      ttlSeconds: 300,
    });
    const statusRo = evaluateOperationalQualification({
      db,
      buildIdentity: "build-r10",
      toolSurfaceVersion: "ts-r10",
      requiredKinds: ["external_reviewer_round_trip"],
      ...( { stateDir, enrollmentId: enr.id } as Record<string, unknown> ),
    });
    const extRo = statusRo.items.find((i) => i.kind === "external_reviewer_round_trip")!;
    assert.equal(extRo.availableToExecute, false, "R10-007: read-only-only worker MUST NOT mark external_reviewer_round_trip availableToExecute");
    assert.equal(extRo.externalReadiness?.installationReady, true);
    assert.equal(extRo.externalReadiness?.compatibleWorkerAvailable, false);
    assert.equal(extRo.externalReadiness?.externalHostVerified, false);

    // Register compatible coding worker -> availableToExecute becomes true!
    const codeWorker = agents.register({
      name: "codex-r10-worker",
      url: "http://127.0.0.1:43002",
      role: "agent",
      capabilities: ["code_edit"],
      ttlSeconds: 300,
    });
    const statusCompat = evaluateOperationalQualification({
      db,
      buildIdentity: "build-r10",
      toolSurfaceVersion: "ts-r10",
      requiredKinds: ["external_reviewer_round_trip"],
      ...( { stateDir, enrollmentId: enr.id } as Record<string, unknown> ),
    });
    const extCompat = statusCompat.items.find((i) => i.kind === "external_reviewer_round_trip")!;
    assert.equal(extCompat.availableToExecute, true, "R10-007: compatible coding worker MUST mark external_reviewer_round_trip availableToExecute");
    assert.equal(extCompat.externalReadiness?.compatibleWorkerAvailable, true);
    assert.equal(extCompat.externalReadiness?.externalHostVerified, false);
    assert.ok(roWorker.id !== codeWorker.id);
  }

  const workerAgent = agents.listAlive().find((a) => a.name === "codex-r10-worker")!;

  // =========================================================================
  // 3. R10-001, R10-002, R10-003, R10-004, R10-005, R10-006:
  //    Production MCP observation admission tool, qualification window binding,
  //    claim generation binding, provider attestation fail-closed, server-owned
  //    receipt authority, and continuation recipient/timestamp causality!
  // =========================================================================
  {
    const session = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner-r10",
      title: "R10 causal two-round",
    });
    const route = reviewRoutes.configure({
      workSessionId: session.id,
      ownerPrincipalId: "owner-r10",
      ownerContextId: "owner-ctx-r10",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "scheduled_pull",
      invocationMode: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      enrollmentId: enr.id,
      maxReviewRounds: 4,
    });

    const runId = `run_r10_${randomUUID()}`;
    const otherRunId = `run_r10_other_${randomUUID()}`;
    const execCanon = canonicalizeExecutionIdentity({ agentId: workerAgent.id, model: "codex-r10" })!;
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

    // Open an active deployment qualification window in stateDir (R10-002)
    const winOpenedAt = new Date(Date.now() - 30_000).toISOString();
    const depWinId = `dep_r10_${randomUUID()}`;
    writeFileSync(
      join(stateDir, "qualification-window.json"),
      JSON.stringify({
        version: 1,
        deploymentId: depWinId,
        candidateBuildId: "build-r10",
        candidateContentSha256: "c".repeat(64),
        requiredQualificationKinds: ["external_reviewer_round_trip"],
        authorization: { operatorConfirmed: true, confirmationId: "op-confirm-r10" },
        openedAt: winOpenedAt,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        failureDisposition: "rollback",
        status: "active",
      }),
      "utf8",
    );

    // Round 1 submission
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src", "app.ts"), "export const n = 1;\n", "utf8");
    const snap1 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub1 = await reviewWorkflow.submitForReview({
      workSessionId: session.id,
      diff: snap1.patch,
      diffSha256: createHash("sha256").update(snap1.patch).digest("hex"),
      snapshotKind: snap1.snapshotKind,
      snapshotRef: snap1.snapshotRef,
      changedFiles: snap1.files,
      message: "R10 round 1",
      producer: { runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256 },
    });

    // Claim generation 1, record observation for gen 1, then release & reclaim as gen 2 (R10-003)!
    const claim1Gen1 = claims.claim({ principalRole: "reviewer", authenticatedPrincipalId: "rev-r10", connectionContext: reviewerConn });
    assert.equal(claim1Gen1.ok, true);
    if (!claim1Gen1.ok || claim1Gen1.status !== "claimed" || !claim1Gen1.invocation || !claim1Gen1.fencingToken) throw new Error("claim1Gen1");
    const staleObs1 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: depWinId,
      invocationId: claim1Gen1.invocation.id,
      authenticatedObserverId: "owner-r10",
      observedExecutionStartedAt: claim1Gen1.invocation.pickedUpAt ?? winOpenedAt,
      observedInvocationClaimedAt: claim1Gen1.invocation.pickedUpAt ?? winOpenedAt,
      stateDir,
      expectedBuildId: "build-r10",
    });
    assert.equal(staleObs1.claimGeneration, 1);
    assert.equal(staleObs1.deploymentId, depWinId);

    // Release gen 1 and reclaim as gen 2
    const rel = claims.release({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r10",
      connectionContext: reviewerConn,
      invocationId: claim1Gen1.invocation.id,
      fencingToken: claim1Gen1.fencingToken,
    });
    assert.equal(rel.ok, true);
    const claim1 = claims.claim({ principalRole: "reviewer", authenticatedPrincipalId: "rev-r10", connectionContext: reviewerConn });
    assert.equal(claim1.ok, true);
    if (!claim1.ok || claim1.status !== "claimed" || !claim1.invocation || !claim1.fencingToken) throw new Error("claim1Gen2");
    const inv1Id = claim1.invocation.id;
    assert.ok(claim1.invocation.claimGeneration > staleObs1.claimGeneration, "reclaimed invocation must have a strictly newer claimGeneration");
    const reclaimedClaimGen = claim1.invocation.claimGeneration;

    const pkt1 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r10",
      connectionContext: reviewerConn,
      invocationId: claim1.invocation.id,
      fencingToken: claim1.fencingToken,
    });
    assert.equal(pkt1.ok, true);
    if (!pkt1.ok) throw new Error("pkt1");
    const s1 = await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r10",
      connectionContext: reviewerConn,
      invocationId: claim1.invocation.id,
      fencingToken: claim1.fencingToken,
      packetSha256: pkt1.canonicalPacketSha256,
      verdict: "changes_requested",
      comments: "Bump n to 2",
      requiredActions: ["Set n = 2"],
    });
    assert.equal(s1.ok, true);

    // Continuation delivered & consumed by runId
    const cont = continuations.claim("worker-r10", { sessionId: session.id });
    assert.ok(cont);
    assert.equal(
      continuations.markDelivered({ id: cont.id, expectedStatus: "claimed", claimOwner: "worker-r10", targetRunId: runId }),
      true,
    );

    // Round 2 submission
    writeFileSync(join(repoDir, "src", "app.ts"), "export const n = 2;\n", "utf8");
    const snap2 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub2 = await reviewWorkflow.submitForReview({
      workSessionId: session.id,
      diff: snap2.patch,
      diffSha256: createHash("sha256").update(snap2.patch).digest("hex"),
      snapshotKind: snap2.snapshotKind,
      snapshotRef: snap2.snapshotRef,
      changedFiles: snap2.files,
      message: "R10 round 2",
      producer: { runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execCanon.identitySha256 },
      continuationBinding: { continuationId: cont.id, feedbackId: cont.reviewId, workSessionId: session.id, producerRunId: runId, expectedStatus: "dispatched" },
    });
    const claim2 = claims.claim({ principalRole: "reviewer", authenticatedPrincipalId: "rev-r10", connectionContext: reviewerConn });
    assert.equal(claim2.ok, true);
    if (!claim2.ok || claim2.status !== "claimed" || !claim2.invocation || !claim2.fencingToken || !claim2.snapshotRef) throw new Error("claim2");
    const pkt2 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r10",
      connectionContext: reviewerConn,
      invocationId: claim2.invocation.id,
      fencingToken: claim2.fencingToken,
    });
    assert.equal(pkt2.ok, true);
    if (!pkt2.ok) throw new Error("pkt2");
    const f2 = await inspections.readSnapshotFile({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r10",
      connectionContext: reviewerConn,
      invocationId: claim2.invocation.id,
      fencingToken: claim2.fencingToken,
      snapshotRef: claim2.snapshotRef,
      relativePath: "src/app.ts",
    });
    assert.equal(f2.ok, true);
    const s2 = await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r10",
      connectionContext: reviewerConn,
      invocationId: claim2.invocation.id,
      fencingToken: claim2.fencingToken,
      packetSha256: pkt2.canonicalPacketSha256,
      verdict: "approve",
      comments: "Looks great",
    });
    assert.equal(s2.ok, true);

    // R10-001: Exercise the PRODUCTION MCP tool `record_external_execution_observation`!
    const registerObsHandlerFor = (
      role: "reviewer" | "worker",
      principalId: string,
      connCtx: Record<string, unknown>,
    ) => {
      const tools = new Map<string, (args: Record<string, unknown>) => Promise<Record<string, unknown>>>();
      const fakeServer = {
        registerTool(name: string, _def: unknown, handler: (args: Record<string, unknown>) => Promise<Record<string, unknown>>) {
          tools.set(name, handler);
        },
      };
      registerInvocationReviewerTools(fakeServer as never, {
        db,
        serverConfig: config,
        workspaces,
        workSessions,
        agentRegistry: agents,
        continuationManager: continuations,
        knownAgents: [],
        reviewRoutes,
        reviewCheckpoints: checkpoints,
        reviewWorkflow,
        dispatchOutbox: outbox,
        eventStore,
        connectionContext: connCtx as never,
        principalRole: role,
        principalId,
      });
      const handler = tools.get("record_external_execution_observation");
      assert.ok(handler, "R10-001: record_external_execution_observation tool MUST be registered");
      return handler;
    };

    // External reviewer MUST be rejected!
    const reviewerObsTool = registerObsHandlerFor("reviewer", "rev-r10", reviewerConn);
    const deniedByReviewer = await reviewerObsTool({
      qualificationWindowId: depWinId,
      invocationId: inv1Id,
      observedExecutionStartedAt: claim1.invocation.pickedUpAt ?? winOpenedAt,
      observedInvocationClaimedAt: claim1.invocation.pickedUpAt ?? winOpenedAt,
    });
    assert.equal(deniedByReviewer.isError, true, "R10-001: external reviewer MUST NOT record operator-controlled observations");

    // Owner/operator succeeds through the production MCP tool!
    const ownerObsTool = registerObsHandlerFor("reviewer", "owner-r10", {
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "owner-r10",
      authSource: "reviewer_token",
    });
    const inv1Live = invocations.get(inv1Id)!;
    const inv2Live = invocations.get(claim2.invocation.id)!;
    const toolRes1 = await ownerObsTool({
      qualificationWindowId: depWinId,
      invocationId: inv1Id,
      observedExecutionStartedAt: inv1Live.pickedUpAt ?? winOpenedAt,
      observedInvocationClaimedAt: inv1Live.pickedUpAt ?? winOpenedAt,
      supportingEvidenceRef: "op-log://r10/round1",
    });
    assert.notEqual(toolRes1.isError, true, `R10-001: owner observation tool failed: ${JSON.stringify(toolRes1)}`);
    const obs1Id = String((toolRes1.structuredContent as Record<string, unknown>).observationId);
    assert.equal((toolRes1.structuredContent as Record<string, unknown>).observationKind, "operator_controlled");
    assert.equal((toolRes1.structuredContent as Record<string, unknown>).evidenceStage, "external_execution_observed");
    assert.equal((toolRes1.structuredContent as Record<string, unknown>).claimGeneration, reclaimedClaimGen);

    const toolRes2 = await ownerObsTool({
      qualificationWindowId: depWinId,
      invocationId: claim2.invocation.id,
      observedExecutionStartedAt: inv2Live.pickedUpAt ?? winOpenedAt,
      observedInvocationClaimedAt: inv2Live.pickedUpAt ?? winOpenedAt,
      supportingEvidenceRef: "op-log://r10/round2",
    });
    assert.notEqual(toolRes2.isError, true);
    const obs2Id = String((toolRes2.structuredContent as Record<string, unknown>).observationId);

    // R10-002 negative: Nonexistent qualification window MUST fail closed!
    assert.throws(
      () =>
        obsStore.recordOperatorControlledObservation({
          qualificationWindowId: "nonexistent-window-r10",
          invocationId: inv1Id,
          authenticatedObserverId: "owner-r10",
          observedExecutionStartedAt: inv1Live.pickedUpAt ?? winOpenedAt,
          observedInvocationClaimedAt: inv1Live.pickedUpAt ?? winOpenedAt,
          stateDir,
          expectedBuildId: "build-r10",
        }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "qualification_window_not_found",
      "R10-002: nonexistent qualification window MUST be rejected",
    );

    // R10-003 negative: Claimed timestamp AFTER settlement MUST fail closed!
    assert.throws(
      () =>
        obsStore.recordOperatorControlledObservation({
          qualificationWindowId: depWinId,
          invocationId: inv1Id,
          authenticatedObserverId: "owner-r10",
          observedExecutionStartedAt: inv1Live.pickedUpAt ?? winOpenedAt,
          observedInvocationClaimedAt: new Date(Date.now() + 120_000).toISOString(),
          stateDir,
          expectedBuildId: "build-r10",
        }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "observation_claim_after_settlement",
      "R10-003: observedInvocationClaimedAt after settlement MUST be rejected",
    );

    // R10-004: Provider attestation fails closed when no verified adapter exists!
    assert.throws(
      () =>
        obsStore.recordVerifiedProviderObservation({
          qualificationWindowId: depWinId,
          invocationId: inv1Id,
          providerAdapterId: "unimplemented-provider",
          providerAttestationPayload: {},
        }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "provider_attestation_unavailable",
      "R10-004: unimplemented provider attestation MUST fail closed",
    );

    const qualSubject = resolveQualificationSubject({
      db,
      registry: agents,
      aliveWorkers: [{ id: workerAgent.id, name: workerAgent.name, capabilities: ["code_edit"] }],
      buildId: "build-r10",
      toolSurfaceVersion: "ts-r10",
      context: normalizeQualificationContext({ stateDir, enrollmentId: enr.id, requireExternalReviewerRoundTrip: true }),
      kind: "external_reviewer_round_trip",
    });

    const baseEv = {
      enrollmentId: enr.id,
      enrollmentGeneration: enr.generation,
      transport: "scheduled_pull",
      firstInvocationId: claim1.invocation.id,
      firstSubmissionId: sub1.submissionId,
      firstSettlementReceiptId: claim1.invocation.id,
      secondInvocationId: claim2.invocation.id,
      secondSubmissionId: sub2.submissionId,
      secondSettlementReceiptId: claim2.invocation.id,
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

    // R10-003 negative: Stale observation from claimGeneration 1 MUST be rejected!
    const staleCheck = verifyExternalReviewerRoundTripEvidenceInDb(
      db.sqlite,
      { ...baseEv, executionOriginEvidence: { observationReceiptIds: [staleObs1.id, obs2Id] } },
      { expectedBuildId: "build-r10", stateDir },
    );
    assert.equal(staleCheck.ok, false);
    if (!staleCheck.ok) {
      assert.equal(staleCheck.code, "external_execution_observation_invalid", "R10-003: stale claimGeneration observation MUST be rejected");
    }

    // R10-005 negative: Caller supplying an alternate stateDir inside evidence MUST be rejected!
    assert.throws(
      () =>
        receiptStore.record({
          kind: "external_reviewer_round_trip",
          buildId: "build-r10",
          serverVersion: "1.0.4",
          toolSurfaceVersion: "ts-r10",
          subjectFingerprint: qualSubject.expectedSubjectFingerprint,
          status: "passed",
          workSessionId: session.id,
          routeId: route.id,
          evidence: { ...baseEv, stateDir: "/tmp/attacker-state-dir" },
        }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "qualification_state_dir_mismatch",
      "R10-005: caller-supplied stateDir override MUST be rejected",
    );

    // R10-006 negative (a): Continuation delivered to unrelated worker runId MUST be rejected!
    db.sqlite.prepare("update continuations set target = ? where id = ?").run(otherRunId, cont.id);
    const wrongRecipient = verifyExternalReviewerRoundTripEvidenceInDb(db.sqlite, baseEv, { expectedBuildId: "build-r10", stateDir });
    assert.equal(wrongRecipient.ok, false);
    if (!wrongRecipient.ok) {
      assert.equal(wrongRecipient.code, "worker_continuation_recipient_mismatch", "R10-006: unrelated continuation recipient MUST be rejected");
    }

    // R10-006 negative (b): Missing/non-finite continuation timestamp MUST be rejected!
    db.sqlite.prepare("update continuations set target = ?, consumed_at = 'not-a-timestamp' where id = ?").run(runId, cont.id);
    const badTs = verifyExternalReviewerRoundTripEvidenceInDb(db.sqlite, baseEv, { expectedBuildId: "build-r10", stateDir });
    assert.equal(badTs.ok, false);
    if (!badTs.ok) {
      assert.equal(badTs.code, "worker_continuation_not_causally_consumed", "R10-006: non-finite continuation timestamp MUST be rejected");
    }

    // Restore valid continuation timestamp -> full admission SUCCEEDS!
    db.sqlite.prepare("update continuations set consumed_at = delivered_at where id = ?").run(cont.id);
    const okReceipt = receiptStore.record({
      kind: "external_reviewer_round_trip",
      buildId: "build-r10",
      serverVersion: "1.0.4",
      toolSurfaceVersion: "ts-r10",
      subjectFingerprint: qualSubject.expectedSubjectFingerprint,
      status: "passed",
      workSessionId: session.id,
      routeId: route.id,
      evidence: baseEv,
    });
    assert.equal(okReceipt.subjectFingerprint, qualSubject.expectedSubjectFingerprint);
  }

  // =========================================================================
  // 4. R10-008: Unified mission evidence authority (attempt supersession +
  //    unauthorized source rejection)
  // =========================================================================
  {
    const nowIso = new Date().toISOString();
    const mSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r10", title: "R10 mission evidence" });
    db.sqlite.prepare(`
      insert into mission_contracts (id, work_session_id, workspace_session_id, objective, desired_outcome, created_at, updated_at)
      values ('mc_r10_ev', ?, ?, 'Verify evidence', 'Latest attempt passes', ?, ?)
    `).run(mSess.id, ws.id, nowIso, nowIso);
    db.sqlite.prepare(`
      insert into mission_acceptance_criteria (id, mission_id, description, priority, verification_type, verification_command, created_at, updated_at)
      values ('crit_r10_1', 'mc_r10_ev', 'Tests pass', 'required', 'test', 'npm test', ?, ?)
    `).run(nowIso, nowIso);

    const { manifest, manifestSha256 } = buildReviewInspectionManifest({
      submissionId: "sub_r10_ev",
      reviewEpoch: 1,
      snapshotRef: "git:abc123",
      diffSha256: "diff_r10",
      packetSha256: "pkt_r10",
      verificationCriteria: [{ criterionId: "crit_r10_1", missionId: "mc_r10_ev", requiredVerificationType: "test" }],
    });
    const validPkt = {
      id: "insp_r10_pkt",
      inspectionKind: "packet",
      packetSha256: "pkt_r10",
      cloudEgressPolicyVersion: "cloud-egress:v2",
      cloudEgressPolicySha256: manifest.egressPolicySha256,
      omitted: false,
      incomplete: false,
    };

    // Unauthorized source (`reviewer_manual_attestation` for `test` criterion) -> DENIED!
    db.sqlite.prepare(`
      insert into mission_evidence (id, mission_id, criterion_id, submission_id, review_epoch, snapshot_kind, snapshot_ref, status, attempt, details_json, created_at)
      values ('mev_r10_unauth', 'mc_r10_ev', 'crit_r10_1', 'sub_r10_ev', 1, 'git', 'git:abc123', 'passed', 1, ?, ?)
    `).run(JSON.stringify({ source: "reviewer_manual_attestation" }), nowIso);
    const unauthEval = evaluateCanonicalInspectionEvidence({
      receipts: [validPkt],
      manifest,
      requiresImmutableInspectionManifest: true,
      expectedManifestSha256: manifestSha256,
      db,
    });
    assert.equal(unauthEval.complete, false, "R10-008: unauthorized mission evidence source MUST deny approval");

    // Authoritative pass at attempt 2 -> ALLOWED!
    db.sqlite.prepare(`
      insert into mission_evidence (id, mission_id, criterion_id, submission_id, review_epoch, snapshot_kind, snapshot_ref, status, attempt, details_json, created_at)
      values ('mev_r10_pass1', 'mc_r10_ev', 'crit_r10_1', 'sub_r10_ev', 1, 'git', 'git:abc123', 'passed', 2, ?, ?)
    `).run(JSON.stringify({ source: "server_test_runner" }), nowIso);
    const passEval = evaluateCanonicalInspectionEvidence({
      receipts: [validPkt],
      manifest,
      requiresImmutableInspectionManifest: true,
      expectedManifestSha256: manifestSha256,
      db,
    });
    assert.equal(passEval.complete, true, "R10-008: authoritative server_test_runner pass MUST allow approval");

    // Later failing attempt 3 supersedes earlier pass -> DENIED!
    db.sqlite.prepare(`
      insert into mission_evidence (id, mission_id, criterion_id, submission_id, review_epoch, snapshot_kind, snapshot_ref, status, attempt, details_json, created_at)
      values ('mev_r10_fail2', 'mc_r10_ev', 'crit_r10_1', 'sub_r10_ev', 1, 'git', 'git:abc123', 'failed', 3, ?, ?)
    `).run(JSON.stringify({ source: "server_test_runner" }), new Date(Date.now() + 1000).toISOString());
    const supersededEval = evaluateCanonicalInspectionEvidence({
      receipts: [validPkt],
      manifest,
      requiresImmutableInspectionManifest: true,
      expectedManifestSha256: manifestSha256,
      db,
    });
    assert.equal(supersededEval.complete, false, "R10-008: later failed attempt MUST supersede earlier pass and deny approval");
    assert.match(supersededEval.reason, /verification_criterion_not_passed/);
  }

  // =========================================================================
  // 5. R10-010 & R10-011: MCP Events live subscription revalidation & accurate
  //    pre-send vs post-send boundary classification!
  // =========================================================================
  {
    const evSecrets = new SubscriptionSecretStore(stateDir);
    const evSubs = new ReviewerEventSubscriptionStore(db, enrollments, evSecrets, {
      allowedCallbackHosts: ["127.0.0.1"],
      allowLoopbackHttp: true,
      verifyCallback: async () => true,
    });
    const evEnr = enrollments.create({
      ownerPrincipalId: "owner-r10",
      reviewerPrincipalId: "rev-ev-r10",
      connectorIdentity: "chatgpt-ev-r10",
      provider: "chatgpt",
      allowedWorkspaceIds: [ws.id],
      transport: "mcp_events",
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
    });
    const subRes = await evSubs.subscribe({
      principalId: "rev-ev-r10",
      connectorIdentity: "chatgpt-ev-r10",
      enrollmentId: evEnr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:49999/events",
      filter: { workspaceIds: [ws.id] },
    });
    assert.equal(subRes.ok, true);
    if (!subRes.ok) throw new Error("subRes");

    const evSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r10", title: "R10 MCP Events" });
    const evRoute = reviewRoutes.configure({
      workSessionId: evSess.id,
      ownerPrincipalId: "owner-r10",
      ownerContextId: "owner-ctx-r10",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "mcp_events",
      invocationMode: "event_push",
      contextPolicy: "isolated_invocation",
      enrollmentId: evEnr.id,
      maxReviewRounds: 4,
    });

    let fetchCalls = 0;
    const evTransport = createMcpEventsTransport({
      subscriptions: evSubs,
      fetchImpl: async () => {
        fetchCalls++;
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
      handoffId: `h_r10_ev_${randomUUID()}`,
      workSessionId: evSess.id,
      workspaceSessionId: ws.id,
      enrollmentId: evEnr.id,
      transport: "mcp_events",
      contextPolicy: "isolated_invocation",
    });

    // R10-010: Revoke subscription right before dispatch's beforeSend executes!
    // Intercept findMatchingSubscriptions -> revoke subscription -> beforeSend MUST abort before fetch!
    const origGetSecret = evSubs.getSigningSecret.bind(evSubs);
    evSubs.getSigningSecret = (ref: string) => {
      const secret = origGetSecret(ref);
      // Revoke subscription mid-preparation (after findMatchingSubscriptions, before send)!
      db.sqlite.prepare("update reviewer_event_subscriptions set status = 'revoked' where id = ?").run(subRes.subscription.id);
      return secret;
    };
    const evResult = await evBroker.dispatch(evInv.id);
    evSubs.getSigningSecret = origGetSecret;

    assert.equal(fetchCalls, 0, "R10-010: revoked subscription MUST abort before wire fetch");
    assert.equal(evResult.outcome.status, "blocked_auth");
    const dlvRow = db.sqlite.prepare(
      "select state, error_code as errorCode from reviewer_event_deliveries where invocation_id = ? limit 1",
    ).get(evInv.id) as { state?: string; errorCode?: string } | undefined;
    assert.equal(dlvRow?.state, "failed", "R10-011: pre-send revocation MUST be recorded as failed (never dispatch_boundary_crossed/uncertain)");
    assert.equal(dlvRow?.errorCode, "subscription_revoked_before_dispatch");
  }

  // =========================================================================
  // 6. R10-012: Durable non-secret dispatch authority snapshot persisted on
  //    reviewer_dispatch_attempts (no raw credential secret stored!)
  // =========================================================================
  {
    const credStore = new ScopedTransportCredentialStore(stateDir);
    const secretVal = "r10-super-secret-bearer-token-never-persist";
    const cfgRegistry = new ReviewerTransportConfigRegistry(db);
    const cfg = cfgRegistry.register({
      ownerPrincipalId: "owner-r10",
      config: {
        kind: "https_webhook",
        providerAdapterId: "generic_webhook",
        endpointRef: "http://127.0.0.1:49998/hook",
        credentialRef: "tcred_r10_wh",
      },
    });
    const cred = credStore.put({
      id: "tcred_r10_wh",
      ownerPrincipalId: "owner-r10",
      transportConfigId: cfg.id,
      providerAdapterId: "generic_webhook",
      permittedOrigin: "http://127.0.0.1:49998",
      secretValue: secretVal,
    });
    const whEnr = enrollments.create({
      ownerPrincipalId: "owner-r10",
      reviewerPrincipalId: "rev-wh-r10",
      connectorIdentity: "chatgpt-wh-r10",
      provider: "chatgpt",
      allowedWorkspaceIds: [ws.id],
      transport: "https_webhook",
      transportConfigId: cfg.id,
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });
    const whSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r10", title: "R10 webhook snapshot" });
    const whRoute = reviewRoutes.configure({
      workSessionId: whSess.id,
      ownerPrincipalId: "owner-r10",
      ownerContextId: "owner-ctx-r10",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "https_webhook",
      invocationMode: "event_push",
      contextPolicy: "isolated_invocation",
      enrollmentId: whEnr.id,
      maxReviewRounds: 4,
    });
    const whTransport = createHttpsWebhookTransport({
      allowedHosts: ["127.0.0.1"],
      allowLoopbackHttp: true,
      resolveTarget: () => {
        const resolved = credStore.resolveForDispatch({
          credentialRef: cred.id,
          ownerPrincipalId: "owner-r10",
          transportConfigId: cfg.id,
          providerAdapterId: "generic_webhook",
          targetUrl: "http://127.0.0.1:49998/hook",
        });
        assert.equal(resolved.ok, true);
        if (!resolved.ok) throw new Error("expected cred");
        return {
          endpointUrl: "http://127.0.0.1:49998/hook",
          authHeader: `Bearer ${resolved.secretValue}`,
          credentialRefId: cred.id,
          credentialGeneration: resolved.reference.generation,
        };
      },
      fetchImpl: async () => new Response(JSON.stringify({ executionId: "wh_r10_1" }), { status: 200 }),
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
    const { invocation: whInv } = whBroker.enqueue({
      routeId: whRoute.id,
      routeEpoch: whRoute.routeEpoch,
      handoffId: `h_r10_wh_${randomUUID()}`,
      workSessionId: whSess.id,
      workspaceSessionId: ws.id,
      enrollmentId: whEnr.id,
      transport: "https_webhook",
      contextPolicy: "isolated_invocation",
    });
    const whRes = await whBroker.dispatch(whInv.id);
    assert.equal(whRes.outcome.status, "accepted");

    const attempt = invocations.getLatestDispatchAttempt(whInv.id);
    assert.ok(attempt);
    assert.equal(attempt.transportConfigId, cfg.id, "R10-012: transportConfigId MUST be persisted");
    assert.equal(attempt.credentialRefId, cred.id, "R10-012: credentialRefId MUST be persisted");
    assert.equal(attempt.credentialGeneration, cred.generation, "R10-012: credentialGeneration MUST be persisted");
    assert.ok(attempt.authoritySnapshotJson, "R10-012: authoritySnapshotJson MUST be persisted");
    assert.ok(attempt.authoritySnapshotSha256, "R10-012: authoritySnapshotSha256 MUST be persisted");
    assert.equal(
      createHash("sha256").update(attempt.authoritySnapshotJson).digest("hex"),
      attempt.authoritySnapshotSha256,
    );
    assert.equal(
      attempt.authoritySnapshotJson.includes(secretVal),
      false,
      "R10-012: raw credential secret MUST NEVER be persisted in authoritySnapshotJson",
    );
  }

  // =========================================================================
  // 7. R10-009: Fail-closed mission criteria query at submission admission!
  //    (Run last on isolated DB so dropping mission_acceptance_criteria does
  //    not affect earlier assertions.)
  // =========================================================================
  {
    const isolatedStateDir = join(tmpRoot, "state-failclosed");
    mkdirSync(isolatedStateDir, { recursive: true });
    const isoDb = openDatabase(isolatedStateDir);
    try {
      const isoWsReg = new WorkspaceRegistry(config, new SqliteWorkspaceStore(isoDb));
      const isoWs = (await isoWsReg.openWorkspace(repoDir)).workspace;
      const isoCheckpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(isolatedStateDir, "snapshots") });
      await isoCheckpoints.initializeWorkspace({ workspaceId: isoWs.id, root: isoWs.root });
      const isoWorkSessions = createWorkSessionManager(isoDb);
      const isoRoutes = createReviewRouteStore(isoDb);
      const isoEnrollments = new ExternalReviewerEnrollmentStore(isoDb);
      const isoEnr = isoEnrollments.create({
        ownerPrincipalId: "owner-r10",
        reviewerPrincipalId: "rev-r10",
        connectorIdentity: "chatgpt-r10",
        provider: "chatgpt",
        allowedWorkspaceIds: [isoWs.id],
        transport: "scheduled_pull",
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
      });
      const isoWorkflow = createReviewWorkflowService({
        workSessions: isoWorkSessions,
        eventStore: createEventStore(isoDb),
        continuationManager: createContinuationManager(isoDb),
        agentRegistry: createAgentRegistryManager(isoDb),
        db: isoDb,
        workspaces: isoWsReg,
        reviewCheckpoints: isoCheckpoints,
        dispatchOutbox: createDispatchOutbox(isoDb),
        reviewRoutes: isoRoutes,
      });
      const isoSess = isoWorkSessions.create({ workspaceSessionId: isoWs.id, submittedBy: "owner-r10", title: "R10 fail-closed" });
      isoRoutes.configure({
        workSessionId: isoSess.id,
        ownerPrincipalId: "owner-r10",
        ownerContextId: "owner-ctx-r10",
        enabled: true,
        mode: "isolated_invocation",
        deliveryTransport: "manual",
        reviewerTransport: "scheduled_pull",
        invocationMode: "scheduled_pull",
        contextPolicy: "isolated_invocation",
        enrollmentId: isoEnr.id,
        maxReviewRounds: 4,
      });
      // Simulate DB failure when resolving mission verification requirements
      isoDb.sqlite.exec("drop table mission_acceptance_criteria");
      writeFileSync(join(repoDir, "src", "failclosed.ts"), "export const fc = 1;\n", "utf8");
      const snapFc = await isoCheckpoints.reviewChanges({ workspaceId: isoWs.id, root: isoWs.root, since: "workspace_open" });
      await assert.rejects(
        () =>
          isoWorkflow.submitForReview({
            workSessionId: isoSess.id,
            diff: snapFc.patch,
            diffSha256: createHash("sha256").update(snapFc.patch).digest("hex"),
            snapshotKind: snapFc.snapshotKind,
            snapshotRef: snapFc.snapshotRef,
            changedFiles: snapFc.files,
            message: "Should fail closed when mission criteria query fails",
          }),
        (e: unknown) => e instanceof Error && /Unable to resolve mission verification requirements/.test(e.message),
        "R10-009: mission criteria query failure MUST abort submission admission instead of emitting an incomplete manifest",
      );
    } finally {
      isoDb.close();
    }
  }

  db.close();
  console.log("round10-authority-closure.test.ts: PASS");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
