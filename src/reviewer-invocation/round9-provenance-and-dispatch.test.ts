/**
 * K-WAKE Round 9 — Qualification Provenance, Inspection Refinements, and
 * Final Outbound Transmission Authority Regression Suite (K-WAKE-R9-001..013).
 *
 * Exercises both positive authorized paths and negative unauthorized/invalid
 * paths through production entry points:
 *   - R9-001: Caller-asserted controlled_observation JSON REJECTED; authoritative
 *             ExternalExecutionObservationStore receipts ACCEPTED
 *   - R9-002: Generic webhook external_execution_id alone stays `external_execution_identified`
 *             (unverified) and NEVER elevates to `provider_attested`
 *   - R9-004: Complete worker execution identity tuples verified for BOTH submissions
 *             (wrong hash, wrong agent, unrelated attempt, missing round 2 -> REJECTED)
 *   - R9-005: Strict causal continuation (exact feedback_event_id, delivered+consumed,
 *             monotonic ordering)
 *   - R9-006: Subject fingerprint mismatch REJECTED at RuntimeQualificationReceiptStore.record();
 *             allowLegacy cannot bypass strict verification for operational assuranceClass
 *   - R9-007: Snapshot coverage grouped by full content identity (conflicting hashes,
 *             inconsistent totalBytes, out-of-bounds range -> REJECTED)
 *   - R9-008: Invalid UTF-8 bytes rejected losslessly (`unsupported_text_encoding`)
 *   - R9-009: Mission acceptance criteria automatically admitted into immutable
 *             inspection manifest at submission time & enforced at settlement
 *   - R9-010: Strict diff inspection rejects missing snapshotRef
 *   - R9-011: Rotating scoped transport credential mid-preparation aborts before wire
 *   - R9-012: Invocation cancellation or expiration mid-preparation aborts before wire
 *   - R9-013: Durable `dispatch_boundary_crossed` is NOT persisted when authority
 *             fails before send (attempt stays `failed`, never `uncertain`)
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRegistryManager } from "../acp-registry.js";
import { loadConfig } from "../config.js";
import { createContinuationManager } from "../continuation.js";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore } from "../event-log.js";
import { normalizeQualificationContext } from "../qualification/qualification-context.js";
import {
  ExternalExecutionObservationStore,
  QualificationEvidenceError,
  RuntimeQualificationReceiptStore,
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
  buildReviewInspectionManifest,
  evaluateCanonicalInspectionEvidence,
} from "./inspection-manifest.js";
import { createInvocationInspectionService } from "./inspection-service.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createInvocationSettlementService } from "./settlement-service.js";
import { ScopedTransportCredentialStore } from "./transport-credentials.js";
import { createHttpsWebhookTransport, ReviewerTransportConfigRegistry } from "./transports.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r9-"));

function initGitRepo(dir: string): void {
  const gitId = resolveTestGitIdentity();
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", gitId.email], { cwd: dir });
  execFileSync("git", ["config", "user.name", gitId.name], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# R9 repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

try {
  const repoDir = join(tmpRoot, "repo");
  const stateDir = join(tmpRoot, "state");
  initGitRepo(repoDir);

  const config = loadConfig({
    KONTROL_ALLOWED_ROOTS: tmpRoot,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "r9-rev-secret",
    KONTROL_OAUTH_OWNER_TOKEN: "r9-owner-token-fixture",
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
  const receiptStore = new RuntimeQualificationReceiptStore(db.db, {
    stateDir,
    buildId: "build-r9",
    toolSurfaceVersion: "ts-r9",
    candidateContentSha256: "9".repeat(64),
    executionMode: "deployment_qualification",
  });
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

  const workerAgent = agents.register({
    name: "codex-r9-worker",
    url: "http://127.0.0.1:42999",
    role: "agent",
    capabilities: ["code_edit"],
    ttlSeconds: 300,
  });

  const enr = enrollments.create({
    ownerPrincipalId: "owner-r9",
    reviewerPrincipalId: "rev-r9",
    connectorIdentity: "chatgpt-r9",
    provider: "chatgpt",
    allowedWorkspaceIds: [ws.id],
    transport: "scheduled_pull",
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });
  const reviewerConn = {
    authenticatedRole: "reviewer" as const,
    authenticatedPrincipalId: "rev-r9",
    connectorIdentity: "chatgpt-r9",
    externalEnrollmentId: enr.id,
    invocationReviewerCatalog: true,
  };

  // =========================================================================
  // 1. R9-001, R9-002, R9-004, R9-005, R9-006:
  //    Authoritative observation receipts, exact worker identity tuples,
  //    causal continuation, subject binding, and legacy-bypass guard!
  // =========================================================================
  {
    const session = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner-r9",
      title: "R9 provenance verification",
    });
    const route = reviewRoutes.configure({
      workSessionId: session.id,
      ownerPrincipalId: "owner-r9",
      ownerContextId: "owner-ctx-r9",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "scheduled_pull",
      invocationMode: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      enrollmentId: enr.id,
      maxReviewRounds: 4,
    });

    const runId = `run_r9_${randomUUID()}`;
    const execCanon = canonicalizeExecutionIdentity({ agentId: workerAgent.id, model: "codex-r9" })!;
    const execJson = execCanon.identityJson;
    const execSha = execCanon.identitySha256;
    const wrongSha = createHash("sha256").update("wrong-worker-exec").digest("hex");
    const t0 = new Date().toISOString();
    db.sqlite.prepare(`
      insert into acp_runs (run_id, agent_name, agent_id, workspace_session_id, work_session_id, status, created_at)
      values (?, ?, ?, ?, ?, 'running', ?)
    `).run(runId, workerAgent.name, workerAgent.id, ws.id, session.id, t0);
    db.sqlite.prepare(`
      insert into acp_run_dispatch_attempts
        (dispatch_idempotency_key, run_id, agent_id, attempt_number, status, execution_identity_json, execution_identity_sha256, execution_identity_source, created_at, updated_at)
      values (?, ?, ?, 1, 'accepted', ?, ?, 'peer_acceptance', ?, ?)
    `).run(`idem_${runId}_1`, runId, workerAgent.id, execJson, execSha, t0, t0);

    // Round 1
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src", "mod.ts"), "export const x = 1;\n", "utf8");
    const snap1 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub1 = await reviewWorkflow.submitForReview({
      workSessionId: session.id,
      diff: snap1.patch,
      diffSha256: createHash("sha256").update(snap1.patch).digest("hex"),
      snapshotKind: snap1.snapshotKind,
      snapshotRef: snap1.snapshotRef,
      changedFiles: snap1.files,
      message: "R9 round 1",
      producer: { runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execSha },
    });
    const claim1 = claims.claim({ principalRole: "reviewer", authenticatedPrincipalId: "rev-r9", connectionContext: reviewerConn });
    assert.equal(claim1.ok, true);
    if (!claim1.ok || claim1.status !== "claimed" || !claim1.invocation || !claim1.fencingToken) throw new Error("claim1");
    const pkt1 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r9",
      connectionContext: reviewerConn,
      invocationId: claim1.invocation.id,
      fencingToken: claim1.fencingToken,
    });
    assert.equal(pkt1.ok, true);
    if (!pkt1.ok) throw new Error("pkt1");
    const s1 = await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r9",
      connectionContext: reviewerConn,
      invocationId: claim1.invocation.id,
      fencingToken: claim1.fencingToken,
      packetSha256: pkt1.canonicalPacketSha256,
      verdict: "changes_requested",
      comments: "Change x to 2",
      requiredActions: ["Set x = 2"],
    });
    assert.equal(s1.ok, true);

    // R9-005: Deliver & consume continuation via canonical continuationManager API!
    const claimedCont = continuations.claim("worker-r9", { sessionId: session.id });
    assert.ok(claimedCont, "Expected pending continuation");
    const delivered = continuations.markDelivered({
      id: claimedCont.id,
      expectedStatus: "claimed",
      claimOwner: "worker-r9",
      targetRunId: runId,
    });
    assert.equal(delivered, true);

    // Round 2
    writeFileSync(join(repoDir, "src", "mod.ts"), "export const x = 2;\n", "utf8");
    const snap2 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub2 = await reviewWorkflow.submitForReview({
      workSessionId: session.id,
      diff: snap2.patch,
      diffSha256: createHash("sha256").update(snap2.patch).digest("hex"),
      snapshotKind: snap2.snapshotKind,
      snapshotRef: snap2.snapshotRef,
      changedFiles: snap2.files,
      message: "R9 round 2",
      producer: { runId, attemptNumber: 1, agentId: workerAgent.id, executionIdentitySha256: execSha },
      continuationBinding: { continuationId: claimedCont.id, feedbackId: claimedCont.reviewId, workSessionId: session.id, producerRunId: runId, expectedStatus: "dispatched" },
    });
    const claim2 = claims.claim({ principalRole: "reviewer", authenticatedPrincipalId: "rev-r9", connectionContext: reviewerConn });
    assert.equal(claim2.ok, true);
    if (!claim2.ok || claim2.status !== "claimed" || !claim2.invocation || !claim2.fencingToken || !claim2.snapshotRef) throw new Error("claim2");
    const pkt2 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r9",
      connectionContext: reviewerConn,
      invocationId: claim2.invocation.id,
      fencingToken: claim2.fencingToken,
    });
    assert.equal(pkt2.ok, true);
    if (!pkt2.ok) throw new Error("pkt2");
    const f2 = await inspections.readSnapshotFile({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r9",
      connectionContext: reviewerConn,
      invocationId: claim2.invocation.id,
      fencingToken: claim2.fencingToken,
      snapshotRef: claim2.snapshotRef,
      relativePath: "src/mod.ts",
    });
    assert.equal(f2.ok, true);
    const s2 = await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r9",
      connectionContext: reviewerConn,
      invocationId: claim2.invocation.id,
      fencingToken: claim2.fencingToken,
      packetSha256: pkt2.canonicalPacketSha256,
      verdict: "approve",
      comments: "Approved",
    });
    assert.equal(s2.ok, true);

    const qualSubject = resolveQualificationSubject({
      db,
      registry: agents,
      aliveWorkers: [{ id: workerAgent.id, name: workerAgent.name }],
      buildId: "build-r9",
      toolSurfaceVersion: "ts-r9",
      context: normalizeQualificationContext({ stateDir, enrollmentId: enr.id, requireExternalReviewerRoundTrip: true }),
      kind: "external_reviewer_round_trip",
    });

    const tuple1 = {
      submissionId: sub1.submissionId,
      runId,
      attemptNumber: 1,
      agentId: workerAgent.id,
      executionIdentitySha256: execSha,
      identitySource: "peer_acceptance",
    };
    const tuple2 = {
      submissionId: sub2.submissionId,
      runId,
      attemptNumber: 1,
      agentId: workerAgent.id,
      executionIdentitySha256: execSha,
      identitySource: "peer_acceptance",
    };

    const winStartedAt = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(
      join(stateDir, "qualification-window.json"),
      JSON.stringify({
        version: 1,
        deploymentId: "qwin-r9-1",
        candidateBuildId: "build-r9",
        candidateContentSha256: "9".repeat(64),
        requiredQualificationKinds: ["external_reviewer_round_trip"],
        authorization: { operatorConfirmed: true, confirmationId: "op-confirm-r9" },
        openedAt: winStartedAt,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        failureDisposition: "rollback",
        status: "active",
      }),
      "utf8",
    );
    const inv1Live = invocations.get(claim1.invocation.id)!;
    const inv2Live = invocations.get(claim2.invocation.id)!;
    const obs1 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: "qwin-r9-1",
      invocationId: claim1.invocation.id,
      authenticatedObserverId: "op-auth-r9",
      observedExecutionStartedAt: inv1Live.pickedUpAt ?? winStartedAt,
      observedInvocationClaimedAt: inv1Live.pickedUpAt ?? winStartedAt,
      stateDir,
      expectedBuildId: "build-r9",
      expectedCandidateContentSha256: "9".repeat(64),
      executionMode: "deployment_qualification",
    });
    const obs2 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: "qwin-r9-1",
      invocationId: claim2.invocation.id,
      authenticatedObserverId: "op-auth-r9",
      observedExecutionStartedAt: inv2Live.pickedUpAt ?? winStartedAt,
      observedInvocationClaimedAt: inv2Live.pickedUpAt ?? winStartedAt,
      stateDir,
      expectedBuildId: "build-r9",
      expectedCandidateContentSha256: "9".repeat(64),
      executionMode: "deployment_qualification",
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
      workerExecutionIdentities: [tuple1, tuple2],
      browserAutomationUsed: false,
      executionOriginEvidence: { observationReceiptIds: [obs1.id, obs2.id] },
    };
    const baseInput = {
      kind: "external_reviewer_round_trip" as const,
      buildId: "build-r9",
      serverVersion: "1.0.4",
      toolSurfaceVersion: "ts-r9",
      subjectFingerprint: qualSubject.expectedSubjectFingerprint,
      status: "passed" as const,
      workSessionId: session.id,
      routeId: route.id,
    };

    // R9-001 negative: Caller-supplied observer name + timestamp JSON MUST BE REJECTED!
    assert.throws(
      () => receiptStore.record({
        ...baseInput,
        evidence: {
          ...baseEv,
          executionOriginEvidence: {
            kind: "controlled_observation",
            observerId: "self-asserted-caller",
            observedAt: new Date().toISOString(),
          },
        },
      }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "external_execution_origin_unverified",
      "R9-001: caller-asserted controlled_observation MUST NOT satisfy operational qualification",
    );

    // R9-004 negatives:
    // (a) Correct run, wrong execution hash -> REJECTED
    assert.throws(
      () => receiptStore.record({
        ...baseInput,
        evidence: { ...baseEv, workerExecutionIdentities: [{ ...tuple1, executionIdentitySha256: wrongSha }, tuple2] },
      }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "worker_execution_identity_unverified",
      "R9-004: correct run + wrong hash MUST be rejected",
    );
    // (b) Correct hash, wrong agent -> REJECTED
    assert.throws(
      () => receiptStore.record({
        ...baseInput,
        evidence: { ...baseEv, workerExecutionIdentities: [{ ...tuple1, agentId: "other-agent" }, tuple2] },
      }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "worker_execution_identity_unverified",
      "R9-004: correct hash + wrong agent MUST be rejected",
    );
    // (c) Missing second submission provenance -> REJECTED
    assert.throws(
      () => receiptStore.record({
        ...baseInput,
        evidence: { ...baseEv, workerExecutionIdentities: [tuple1] },
      }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "worker_execution_identity_unverified",
      "R9-004: missing second-submission provenance MUST be rejected",
    );

    // R9-006 negatives:
    // (a) Mismatched subjectFingerprint -> REJECTED
    assert.throws(
      () => receiptStore.record({
        ...baseInput,
        subjectFingerprint: "f".repeat(64),
        evidence: baseEv,
      }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "qualification_subject_mismatch",
      "R9-006: mismatched subjectFingerprint MUST be rejected at durable admission",
    );
    // (b) allowLegacy cannot bypass strict verification when assuranceClass is operational!
    assert.throws(
      () => receiptStore.record(
        { ...baseInput, assuranceClass: "live_server_issued", evidence: baseEv },
        { allowLegacy: true },
      ),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "legacy_bypass_forbidden",
      "R9-006: allowLegacy MUST NOT bypass strict verification for operational assuranceClass",
    );

    // Positive: Authoritative observations + exact tuples + matching subject -> ACCEPTED!
    const okReceipt = receiptStore.record({ ...baseInput, evidence: baseEv });
    assert.equal(okReceipt.subjectFingerprint, qualSubject.expectedSubjectFingerprint);

    // R9-002: Verify that generic external_execution_id without observation receipts stays unverified (`external_execution_identified`)!
    db.sqlite.prepare("update reviewer_invocations set external_execution_id = 'wh_run_1' where id = ?").run(claim1.invocation.id);
    db.sqlite.prepare("update reviewer_invocations set external_execution_id = 'wh_run_2' where id = ?").run(claim2.invocation.id);
    const noObsCheck = verifyExternalReviewerRoundTripEvidenceInDb(db.sqlite, {
      ...baseEv,
      executionOriginEvidence: undefined,
    });
    assert.equal(noObsCheck.ok, true);
    if (noObsCheck.ok) {
      assert.equal(noObsCheck.executionOriginStatus, "unverified", "R9-002: generic executionId without authoritative observation MUST stay unverified");
    }
  }

  // =========================================================================
  // 2. R9-007, R9-008, R9-009, R9-010:
  //    Snapshot content-identity grouping, strict UTF-8 rejection,
  //    mission criteria admitted into manifest, and strict diff snapshotRef!
  // =========================================================================
  {
    // R9-007: Conflicting canonical hashes across pages for the same file -> DENIED!
    const { manifest: m7, manifestSha256: m7Sha } = buildReviewInspectionManifest({
      submissionId: "sub_r9_7",
      reviewEpoch: 1,
      snapshotRef: "snap_r9_7",
      diffSha256: "diff_r9_7",
      packetSha256: "pkt_r9_7",
      changedFiles: [{ path: "src/del.ts", type: "deleted" }, { path: "src/keep.ts", type: "modified" }],
    });
    const policySha = m7.egressPolicySha256;
    const pktReceipt = {
      id: "insp_p7",
      inspectionKind: "packet",
      packetSha256: "pkt_r9_7",
      cloudEgressPolicyVersion: "cloud-egress:v2",
      cloudEgressPolicySha256: policySha,
      omitted: false,
      incomplete: false,
    };
    const conflictPages = evaluateCanonicalInspectionEvidence({
      receipts: [
        pktReceipt,
        {
          id: "insp_f7_a",
          inspectionKind: "snapshot_file",
          snapshotRef: "snap_r9_7",
          relativePath: "src/keep.ts",
          packetSha256: "a".repeat(64),
          externalPacketSha256: "a".repeat(64),
          byteOffset: 0,
          byteLength: 5,
          totalBytes: 10,
          cloudEgressPolicyVersion: "cloud-egress:v2",
          cloudEgressPolicySha256: policySha,
          omitted: false,
          incomplete: true,
          reason: "paginated_partial_read",
        },
        {
          id: "insp_f7_b",
          inspectionKind: "snapshot_file",
          snapshotRef: "snap_r9_7",
          relativePath: "src/keep.ts",
          packetSha256: "b".repeat(64), // conflicting canonical hash!
          externalPacketSha256: "b".repeat(64),
          byteOffset: 5,
          byteLength: 5,
          totalBytes: 10,
          cloudEgressPolicyVersion: "cloud-egress:v2",
          cloudEgressPolicySha256: policySha,
          omitted: false,
          incomplete: true,
          reason: "paginated_partial_read",
        },
      ],
      manifest: m7,
      requiresImmutableInspectionManifest: true,
      expectedManifestSha256: m7Sha,
    });
    assert.equal(conflictPages.complete, false, "R9-007: conflicting page content hashes MUST deny approval");
    assert.match(conflictPages.reason, /conflicting snapshot representation/);

    // R9-010: Valid diff hash with MISSING snapshotRef -> DENIED under strict manifest!
    const missingDiffSnap = evaluateCanonicalInspectionEvidence({
      receipts: [
        pktReceipt,
        {
          id: "insp_f7_ok",
          inspectionKind: "snapshot_file",
          snapshotRef: "snap_r9_7",
          relativePath: "src/keep.ts",
          packetSha256: "a".repeat(64),
          externalPacketSha256: "a".repeat(64),
          byteOffset: 0,
          byteLength: 10,
          totalBytes: 10,
          cloudEgressPolicyVersion: "cloud-egress:v2",
          cloudEgressPolicySha256: policySha,
          omitted: false,
          incomplete: false,
        },
        {
          id: "insp_diff_nosnap",
          inspectionKind: "submission_diff",
          packetSha256: "diff_r9_7",
          snapshotRef: null, // missing snapshotRef!
          cloudEgressPolicyVersion: "cloud-egress:v2",
          cloudEgressPolicySha256: policySha,
          omitted: false,
          incomplete: false,
        },
      ],
      manifest: m7,
      requiresImmutableInspectionManifest: true,
      expectedManifestSha256: m7Sha,
    });
    assert.equal(missingDiffSnap.complete, false, "R9-010: diff receipt missing snapshotRef MUST NOT satisfy strict manifest");

    // R9-008: Invalid UTF-8 bytes rejected losslessly (`unsupported_text_encoding`)!
    const utf8Sess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r9", title: "Invalid UTF-8" });
    reviewRoutes.configure({
      workSessionId: utf8Sess.id,
      ownerPrincipalId: "owner-r9",
      ownerContextId: "owner-ctx-r9",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "scheduled_pull",
      invocationMode: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      enrollmentId: enr.id,
      maxReviewRounds: 4,
    });
    // Non-binary (no 0x00) but invalid UTF-8 byte sequence (0xFF 0xFE 0x80)
    writeFileSync(join(repoDir, "src", "bad-utf8.txt"), Buffer.from([0x68, 0x69, 0xff, 0xfe, 0x80, 0x0a]));
    const snapBad = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    await reviewWorkflow.submitForReview({
      workSessionId: utf8Sess.id,
      diff: snapBad.patch,
      diffSha256: createHash("sha256").update(snapBad.patch).digest("hex"),
      snapshotKind: snapBad.snapshotKind,
      snapshotRef: snapBad.snapshotRef,
      changedFiles: snapBad.files,
      message: "Bad UTF-8",
    });
    const badInv = invocations.listByWorkSession(utf8Sess.id)[0]!;
    const badClaim = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r9",
      connectionContext: reviewerConn,
      invocationId: badInv.id,
    });
    assert.equal(badClaim.ok, true);
    if (!badClaim.ok || badClaim.status !== "claimed" || !badClaim.fencingToken || !badClaim.snapshotRef) throw new Error("badClaim");
    const badRead = await inspections.readSnapshotFile({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r9",
      connectionContext: reviewerConn,
      invocationId: badInv.id,
      fencingToken: badClaim.fencingToken,
      snapshotRef: badClaim.snapshotRef,
      relativePath: "src/bad-utf8.txt",
    });
    assert.equal(badRead.ok, true);
    if (badRead.ok) {
      assert.equal(badRead.inspectionComplete, false);
      assert.equal(badRead.reason, "unsupported_text_encoding", "R9-008: malformed UTF-8 MUST fail closed as unsupported_text_encoding");
      assert.equal(badRead.content, undefined);
    }

    // R9-009: Mission acceptance criterion automatically admitted into manifest at submission time!
    rmSync(join(repoDir, "src", "bad-utf8.txt"));
    const mSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r9", title: "Mission admission" });
    reviewRoutes.configure({
      workSessionId: mSess.id,
      ownerPrincipalId: "owner-r9",
      ownerContextId: "owner-ctx-r9",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "scheduled_pull",
      invocationMode: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      enrollmentId: enr.id,
      maxReviewRounds: 4,
    });
    const nowIso = new Date().toISOString();
    db.sqlite.prepare(`
      insert into mission_contracts (id, work_session_id, workspace_session_id, objective, desired_outcome, created_at, updated_at)
      values ('mc_r9_adm', ?, ?, 'Ship feature', 'Tests pass', ?, ?)
    `).run(mSess.id, ws.id, nowIso, nowIso);
    db.sqlite.prepare(`
      insert into mission_acceptance_criteria (id, mission_id, description, priority, verification_type, verification_command, created_at, updated_at)
      values ('crit_r9_1', 'mc_r9_adm', 'Unit tests pass', 'required', 'test', 'npm test', ?, ?)
    `).run(nowIso, nowIso);

    writeFileSync(join(repoDir, "src", "mission-ok.ts"), "export const ok = true;\n", "utf8");
    const snapM = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const subM = await reviewWorkflow.submitForReview({
      workSessionId: mSess.id,
      diff: snapM.patch,
      diffSha256: createHash("sha256").update(snapM.patch).digest("hex"),
      snapshotKind: snapM.snapshotKind,
      snapshotRef: snapM.snapshotRef,
      changedFiles: snapM.files,
      message: "Mission submission",
    });
    const mInv = invocations.listByWorkSession(mSess.id)[0]!;
    assert.ok(mInv.inspectionManifestJson);
    const admittedManifest = JSON.parse(mInv.inspectionManifestJson) as { requirements: Array<{ kind: string; criterionId?: string }> };
    assert.ok(
      admittedManifest.requirements.some((r) => r.kind === "verification_receipt" && r.criterionId === "crit_r9_1"),
      "R9-009: required mission acceptance criterion MUST be admitted into immutable inspection manifest",
    );

    const mClaim = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r9",
      connectionContext: reviewerConn,
      invocationId: mInv.id,
    });
    assert.equal(mClaim.ok, true);
    if (!mClaim.ok || mClaim.status !== "claimed" || !mClaim.fencingToken || !mClaim.snapshotRef) throw new Error("mClaim");
    const mPkt = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r9",
      connectionContext: reviewerConn,
      invocationId: mInv.id,
      fencingToken: mClaim.fencingToken,
    });
    assert.equal(mPkt.ok, true);
    if (!mPkt.ok) throw new Error("mPkt");
    for (const reqPath of ["src/mission-ok.ts", "src/mod.ts"]) {
      await inspections.readSnapshotFile({
        principalRole: "reviewer",
        authenticatedPrincipalId: "rev-r9",
        connectionContext: reviewerConn,
        invocationId: mInv.id,
        fencingToken: mClaim.fencingToken,
        snapshotRef: mClaim.snapshotRef,
        relativePath: reqPath,
      });
    }

    // Without mission_evidence -> approval DENIED!
    const deniedBeforeVerify = await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r9",
      connectionContext: reviewerConn,
      invocationId: mInv.id,
      fencingToken: mClaim.fencingToken,
      packetSha256: mPkt.canonicalPacketSha256,
      verdict: "approve",
      comments: "Try approve before verification",
    });
    assert.equal(deniedBeforeVerify.ok, false, "R9-009: approval MUST be denied before required mission criterion is verified");

    // Record passing mission_evidence for crit_r9_1 from authoritative server_test_runner -> approval SUCCEEDS!
    db.sqlite.prepare(`
      insert into mission_evidence (id, mission_id, criterion_id, submission_id, review_epoch, snapshot_kind, snapshot_ref, status, attempt, details_json, created_at)
      values ('mev_r9_1', 'mc_r9_adm', 'crit_r9_1', ?, ?, ?, ?, 'passed', 1, ?, ?)
    `).run(subM.submissionId, subM.reviewEpoch, snapM.snapshotKind, snapM.snapshotRef, JSON.stringify({ source: "server_test_runner" }), nowIso);
    const approvedAfterVerify = await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r9",
      connectionContext: reviewerConn,
      invocationId: mInv.id,
      fencingToken: mClaim.fencingToken,
      packetSha256: mPkt.canonicalPacketSha256,
      verdict: "approve",
      comments: "Approved after verification",
    });
    assert.equal(approvedAfterVerify.ok, true, `R9-009: approval should succeed once criterion is verified: ${!approvedAfterVerify.ok ? approvedAfterVerify.message : ""}`);
  }

  // =========================================================================
  // 3. R9-011, R9-012, R9-013:
  //    Scoped credential rotation mid-preparation, invocation cancellation
  //    mid-preparation, and durable send boundary NOT persisted on pre-send abort!
  // =========================================================================
  {
    const credStore = new ScopedTransportCredentialStore(stateDir);
    const cfgRegistry = new ReviewerTransportConfigRegistry(db);
    const storedCfg = cfgRegistry.register({
      ownerPrincipalId: "owner-r9",
      config: {
        kind: "https_webhook",
        providerAdapterId: "generic_webhook",
        endpointRef: "https://hooks.example.com/r9",
        credentialRef: "tcred_r9_wh",
      },
    });
    const credV1 = credStore.put({
      id: "tcred_r9_wh",
      ownerPrincipalId: "owner-r9",
      transportConfigId: storedCfg.id,
      providerAdapterId: "generic_webhook",
      permittedOrigin: "https://hooks.example.com",
      secretValue: "secret-v1",
    });
    assert.equal(credV1.generation, 1);

    const whEnr = enrollments.create({
      ownerPrincipalId: "owner-r9",
      reviewerPrincipalId: "rev-wh-r9",
      connectorIdentity: "wh-r9",
      provider: "claude",
      allowedWorkspaceIds: [ws.id],
      transport: "https_webhook",
      transportConfigId: storedCfg.id,
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });
    const whSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r9", title: "WH cred rotate" });
    const whRoute = reviewRoutes.configure({
      workSessionId: whSess.id,
      ownerPrincipalId: "owner-r9",
      ownerContextId: "owner-ctx-r9",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "https_webhook",
      invocationMode: "event_push",
      contextPolicy: "isolated_invocation",
      enrollmentId: whEnr.id,
      maxReviewRounds: 4,
    });

    // (a) R9-011 + R9-013: Resolve cred v1, rotate to v2 during async prep -> MUST NOT transmit & boundary NOT crossed!
    let transmitted = false;
    const whAdapter = createHttpsWebhookTransport({
      allowedHosts: ["hooks.example.com"],
      allowLoopbackHttp: false,
      resolveTarget: async () => {
        const resolved = credStore.resolveForDispatch({
          credentialRef: "tcred_r9_wh",
          ownerPrincipalId: "owner-r9",
          transportConfigId: storedCfg.id,
          providerAdapterId: "generic_webhook",
          targetUrl: "https://hooks.example.com/r9",
        });
        assert.equal(resolved.ok, true);
        if (!resolved.ok) throw new Error("expected cred v1");
        // Rotate credential mid-preparation!
        credStore.put({
          id: "tcred_r9_wh",
          ownerPrincipalId: "owner-r9",
          transportConfigId: storedCfg.id,
          providerAdapterId: "generic_webhook",
          permittedOrigin: "https://hooks.example.com",
          secretValue: "secret-v2",
        });
        return {
          endpointUrl: "https://hooks.example.com/r9",
          authHeader: `Bearer ${resolved.secretValue}`,
          providerAdapterId: "generic_webhook",
          credentialRefId: "tcred_r9_wh",
          credentialGeneration: resolved.reference.generation,
        };
      },
      fetchImpl: (async () => {
        transmitted = true;
        return new Response(JSON.stringify({ executionId: "ex_never" }), { status: 200 });
      }) as typeof fetch,
    });

    const whBroker = createReviewerInvocationBroker({
      // K19-003: these fixtures test pre-send transport aborts (credential
      // rotation R9-011/R9-013, cancellation R9-012) inside the transport
      // adapter — production admission is covered by
      // execution-trigger-admission.test.ts. generic_webhook has no verified
      // provider contract, so use the documented controlled-qualification
      // mode to reach the transport boundary.
      qualificationMode: true,
      db,
      invocations,
      dispatchOutbox: outbox,
      resolveCredentialGeneration: (refId) => credStore.getReference(refId)?.generation,
      transports: { https_webhook: whAdapter },
    });
    const { invocation: whInv } = whBroker.enqueue({
      routeId: whRoute.id,
      routeEpoch: whRoute.routeEpoch,
      workSessionId: whSess.id,
      workspaceSessionId: ws.id,
      enrollmentId: whEnr.id,
      invocationMode: "event_push",
      transport: "https_webhook",
      contextPolicy: "isolated_invocation",
    });

    const res11 = await whBroker.dispatch(whInv.id);
    assert.equal(transmitted, false, "R9-011: rotated scoped credential MUST abort before wire");
    assert.equal(res11.outcome.status, "blocked_auth");
    if (res11.outcome.status === "blocked_auth") {
      assert.equal(res11.outcome.code, "dispatch_credential_rotated");
    }
    const latestAttempt11 = invocations.getLatestDispatchAttempt(whInv.id);
    assert.ok(latestAttempt11);
    assert.equal(latestAttempt11.state, "failed", "R9-013: pre-send abort MUST record attempt as failed, never dispatch_boundary_crossed/uncertain");

    // (b) R9-012: Invocation cancelled during async preparation -> MUST abort before wire!
    const whSess2 = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r9", title: "WH cancel" });
    const whRoute2 = reviewRoutes.configure({
      workSessionId: whSess2.id,
      ownerPrincipalId: "owner-r9",
      ownerContextId: "owner-ctx-r9",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "https_webhook",
      invocationMode: "event_push",
      contextPolicy: "isolated_invocation",
      enrollmentId: whEnr.id,
      maxReviewRounds: 4,
    });
    let transmitted2 = false;
    const whAdapterCancel = createHttpsWebhookTransport({
      allowedHosts: ["hooks.example.com"],
      allowLoopbackHttp: false,
      resolveTarget: async (inv) => {
        // Cancel invocation during async preparation!
        invocations.cancelForWorkSession(inv.workSessionId);
        return {
          endpointUrl: "https://hooks.example.com/r9",
          authHeader: "Bearer secret-v2",
          providerAdapterId: "generic_webhook",
          credentialRefId: "tcred_r9_wh",
          credentialGeneration: 2,
        };
      },
      fetchImpl: (async () => {
        transmitted2 = true;
        return new Response(JSON.stringify({ executionId: "ex_never_2" }), { status: 200 });
      }) as typeof fetch,
    });
    const whBroker2 = createReviewerInvocationBroker({
      qualificationMode: true, // K19-003: same controlled-qualification opt-in as whBroker.
      db,
      invocations,
      dispatchOutbox: outbox,
      resolveCredentialGeneration: (refId) => credStore.getReference(refId)?.generation,
      transports: { https_webhook: whAdapterCancel },
    });
    const { invocation: whInv2 } = whBroker2.enqueue({
      routeId: whRoute2.id,
      routeEpoch: whRoute2.routeEpoch,
      workSessionId: whSess2.id,
      workspaceSessionId: ws.id,
      enrollmentId: whEnr.id,
      invocationMode: "event_push",
      transport: "https_webhook",
      contextPolicy: "isolated_invocation",
    });
    const res12 = await whBroker2.dispatch(whInv2.id);
    assert.equal(transmitted2, false, "R9-012: cancelled invocation MUST abort before wire");
    assert.equal(res12.outcome.status, "blocked_auth");
    if (res12.outcome.status === "blocked_auth") {
      assert.equal(res12.outcome.code, "invocation_no_longer_dispatchable");
    }
  }

  db.close();
  console.log("round9-provenance-and-dispatch.test.ts: all K-WAKE-R9-001..013 assertions passed");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
