/**
 * K-WAKE Round 8 — Synthetic Local Integration Acceptance Matrix (K-WAKE-R8-001..016).
 *
 * NOTE (K-WAKE-R9-003): This test file is a synthetic local integration fixture
 * for verifying database verification, transactional behavior, and workflow
 * composition. It does NOT substitute for real-worker / live-host operational
 * qualification.
 *
 * Exercises BOTH positive authorized execution AND negative unauthorized/invalid
 * execution through the real production entry points:
 *   - R8-001..003: RuntimeQualificationReceiptStore.record() + real migrated DB SQL
 *                  + full causal two-round correction-and-review verification
 *   - R8-004: Complete-file bounded cloud projection (>200k chars & >512 KiB)
 *             without silent truncation or unsafe page-local fallback
 *   - R8-005: Single UTF-8 byte-coordinate pagination (accented, CJK, emoji,
 *             boundary-spanning multibyte codepoints) + redacted-content gating
 *   - R8-006: Exhaustive manifest evaluation including `verification_receipt`
 *   - R8-007..009: Canonical egress policy in transactional settlement, receipt
 *                  policy SHA-256 binding, policy drift denial, mandatory manifest
 *   - R8-010: Live production MCP HTTP `tools/list` schema equivalence against
 *             `REGISTERED_REVIEWER_TOOL_DESCRIPTORS`
 *   - R8-011..012: Exact external qualification target precedence, ambiguity error,
 *                  and `isAvailableToExecute` for `external_reviewer_round_trip`
 *   - R8-013: Exact dispatch authority snapshot revalidation at the actual network
 *             transmission boundary (revocation mid-preparation aborts before wire)
 *   - R8-014: Bounded pickup scan continuation token across >500 ineligible rows
 *   - R8-015: Unified lease-bound clamping across BOTH initial claim and renewal
 *   - R8-016: Interrupted credential redemption recovery via rotation
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRegistryManager } from "../acp-registry.js";
import { loadConfig } from "../config.js";
import { createContinuationManager } from "../continuation.js";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore } from "../event-log.js";
import { evaluateOperationalQualification } from "../qualification/operational-status.js";
import { normalizeQualificationContext } from "../qualification/qualification-context.js";
import {
  ExternalExecutionObservationStore,
  QualificationEvidenceError,
  RuntimeQualificationReceiptStore,
  verifyExternalReviewerRoundTripEvidenceInDb,
} from "../qualification/runtime-receipts.js";
import {
  AmbiguousQualificationTargetError,
  resolveExternalQualificationTarget,
  resolveQualificationSubject,
} from "../qualification/subject-resolver.js";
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
import { REGISTERED_REVIEWER_TOOL_DESCRIPTORS } from "./catalog-descriptor.js";
import { createInvocationClaimService } from "./claim-service.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import {
  buildReviewInspectionManifest,
  evaluateCanonicalInspectionEvidence,
} from "./inspection-manifest.js";
import {
  createInvocationInspectionService,
  sliceUtf8BytesSafe,
} from "./inspection-service.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createInvocationSettlementService } from "./settlement-service.js";
import { createHttpsWebhookTransport } from "./transports.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r8-"));

function initGitRepo(dir: string): void {
  const gitId = resolveTestGitIdentity();
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", gitId.email], { cwd: dir });
  execFileSync("git", ["config", "user.name", gitId.name], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# R8 repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

function canonicalizeSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeSchema);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      if (k === "$schema") continue;
      out[k] = canonicalizeSchema((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

async function postMcp(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> | undefined;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    const match = text.match(/^data:\s*(.+)$/m);
    if (match?.[1]) {
      try { json = JSON.parse(match[1]) as Record<string, unknown>; } catch { /* ignore */ }
    }
  }
  return { status: res.status, headers: res.headers, text, json };
}

try {
  const repoDir = join(tmpRoot, "repo");
  const stateDir = join(tmpRoot, "state");
  initGitRepo(repoDir);

  const extraProtectedPaths = ["**/internal-secrets/**"];
  const config = loadConfig({
    KONTROL_ALLOWED_ROOTS: tmpRoot,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "r8-rev-secret",
    KONTROL_OAUTH_OWNER_TOKEN: "r8-owner-token-fixture",
    KONTROL_WEBUI_EXTRA_PROTECTED_PATHS: extraProtectedPaths.join(","),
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
    buildId: "build-r8",
    toolSurfaceVersion: "ts-r8",
    candidateContentSha256: "8".repeat(64),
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
    extraProtectedPaths,
  });

  const claims = createInvocationClaimService({
    db,
    reviewRoutes,
    workspaces,
    extraProtectedPaths,
  });
  const inspections = createInvocationInspectionService({
    db,
    reviewRoutes,
    reviewCheckpoints: checkpoints,
    workspaces,
    workSessions,
    extraProtectedPaths,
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
    extraProtectedPaths,
  });

  const configureExtRoute = (workSessionId: string, enrollmentId: string, transport: "scheduled_pull" | "https_webhook" = "scheduled_pull") =>
    reviewRoutes.configure({
      workSessionId,
      ownerPrincipalId: "owner-r8",
      ownerContextId: "owner-ctx-r8",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: transport,
      invocationMode: transport === "scheduled_pull" ? "scheduled_pull" : "event_push",
      contextPolicy: "isolated_invocation",
      enrollmentId,
      maxReviewRounds: 4,
    });

  // Enroll external reviewer with full review capabilities
  const enr1 = enrollments.create({
    ownerPrincipalId: "owner-r8",
    reviewerPrincipalId: "rev-r8",
    connectorIdentity: "chatgpt-r8",
    provider: "chatgpt",
    allowedWorkspaceIds: [ws.id],
    transport: "scheduled_pull",
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    issueCredential: true,
  });

  const reviewerConn = {
    authenticatedRole: "reviewer" as const,
    authenticatedPrincipalId: "rev-r8",
    connectorIdentity: "chatgpt-r8",
    externalEnrollmentId: enr1.id,
    invocationReviewerCatalog: true,
  };

  // Register an alive ACP worker for qualification availability checks
  const workerAgent = agents.register({
    name: "codex-r8-worker",
    url: "http://127.0.0.1:41999",
    role: "agent",
    capabilities: ["code_edit"],
    ttlSeconds: 300,
  });

  // =========================================================================
  // 1. R8-001, R8-002, R8-003, R8-007, R8-008:
  //    Full causal two-round correction-and-review workflow under non-default
  //    extraProtectedPaths -> authoritative RuntimeQualificationReceiptStore.record()
  // =========================================================================
  let firstInvId = "";
  let firstSubId = "";
  let secondInvId = "";
  let secondSubId = "";
  let twoRoundSessionId = "";
  const workerRunId = `run_r8_${randomUUID()}`;
  const workerExecCanon = canonicalizeExecutionIdentity({ agentId: workerAgent.id, model: "codex-r8" })!;
  const workerExecJson = workerExecCanon.identityJson;
  const workerExecSha = workerExecCanon.identitySha256;

  {
    const session = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner-r8",
      title: "R8 two-round qualification",
    });
    twoRoundSessionId = session.id;
    const route = configureExtRoute(session.id, enr1.id);

    // Persist authoritative dispatch-authority worker run & attempt
    const nowIso = new Date().toISOString();
    db.sqlite.prepare(`
      insert into acp_runs (run_id, agent_name, agent_id, workspace_session_id, work_session_id, status, created_at)
      values (?, ?, ?, ?, ?, 'running', ?)
    `).run(workerRunId, workerAgent.name, workerAgent.id, ws.id, session.id, nowIso);
    db.sqlite.prepare(`
      insert into acp_run_dispatch_attempts
        (dispatch_idempotency_key, run_id, agent_id, attempt_number, status, execution_identity_json, execution_identity_sha256, execution_identity_source, created_at, updated_at)
      values (?, ?, ?, 1, 'accepted', ?, ?, 'peer_acceptance', ?, ?)
    `).run(`idem_${workerRunId}_1`, workerRunId, workerAgent.id, workerExecJson, workerExecSha, nowIso, nowIso);

    // Round 1 submission
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src", "feature.ts"), "export const v = 1;\n", "utf8");
    const snap1 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub1 = await reviewWorkflow.submitForReview({
      workSessionId: session.id,
      diff: snap1.patch,
      diffSha256: createHash("sha256").update(snap1.patch).digest("hex"),
      snapshotKind: snap1.snapshotKind,
      snapshotRef: snap1.snapshotRef,
      changedFiles: snap1.files,
      message: "Round 1 implementation",
      producer: {
        runId: workerRunId,
        attemptNumber: 1,
        agentId: workerAgent.id,
        executionIdentitySha256: workerExecSha,
      },
    });
    firstSubId = sub1.submissionId;

    // Claim + inspect + settle Round 1 as changes_requested
    const claim1 = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
    });
    assert.equal(claim1.ok, true);
    if (!claim1.ok || claim1.status !== "claimed" || !claim1.invocation || !claim1.fencingToken) {
      throw new Error("Expected Round 1 claim");
    }
    firstInvId = claim1.invocation.id;
    assert.equal(claim1.invocation.requiresImmutableInspectionManifest, true, "R8-009: new invocation requires immutable manifest");

    const pkt1 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
      invocationId: firstInvId,
      fencingToken: claim1.fencingToken,
    });
    assert.equal(pkt1.ok, true);
    if (!pkt1.ok) throw new Error("Expected Round 1 packet");

    // R8-008: Verify persisted packet inspection receipt stores cloud_egress_policy_sha256!
    const inspRow1 = db.sqlite.prepare(
      "select cloud_egress_policy_sha256 as policySha from reviewer_invocation_inspections where id = ?",
    ).get(pkt1.inspectionReceiptId) as { policySha?: string } | undefined;
    assert.ok(inspRow1?.policySha && inspRow1.policySha.length === 64, "R8-008: inspection receipt MUST persist effective policy SHA-256");

    const settle1 = await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
      invocationId: firstInvId,
      fencingToken: claim1.fencingToken,
      packetSha256: pkt1.canonicalPacketSha256,
      verdict: "changes_requested",
      comments: "Please bump v to 2.",
      requiredActions: ["Update v to 2"],
    });
    assert.equal(settle1.ok, true, `Round 1 settle failed: ${!settle1.ok ? settle1.message : ""}`);

    // Worker consumes continuation atomically through the canonical submission boundary
    const pendingCont = continuations.listPending(session.id)[0];
    assert.ok(pendingCont, "Expected durable continuation after changes_requested");
    const claimedCont = continuations.claim(`live-worker:${session.id}:${workerRunId}:att1`, { id: pendingCont.id });
    assert.ok(claimedCont, "Expected worker to claim pending continuation before resubmission");
    db.sqlite.prepare("update continuations set status = 'dispatched', target = ?, delivered_at = ? where id = ?")
      .run(workerRunId, new Date().toISOString(), pendingCont.id);

    // Round 2 submission
    writeFileSync(join(repoDir, "src", "feature.ts"), "export const v = 2;\n", "utf8");
    const snap2Data = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    const sub2 = await reviewWorkflow.submitForReview({
      workSessionId: session.id,
      diff: snap2Data.patch,
      diffSha256: createHash("sha256").update(snap2Data.patch).digest("hex"),
      snapshotKind: snap2Data.snapshotKind,
      snapshotRef: snap2Data.snapshotRef,
      changedFiles: snap2Data.files,
      message: "Round 2 fix",
      producer: {
        runId: workerRunId,
        attemptNumber: 1,
        agentId: workerAgent.id,
        executionIdentitySha256: workerExecSha,
      },
      continuationBinding: {
        continuationId: pendingCont.id,
        feedbackId: pendingCont.reviewId,
        workSessionId: session.id,
        producerRunId: workerRunId,
        producerAttemptNumber: 1,
      },
    });
    secondSubId = sub2.submissionId;

    const claim2 = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
    });
    assert.equal(claim2.ok, true);
    if (!claim2.ok || claim2.status !== "claimed" || !claim2.invocation || !claim2.fencingToken || !claim2.snapshotRef) {
      throw new Error("Expected Round 2 claim");
    }
    secondInvId = claim2.invocation.id;

    const pkt2 = inspections.getPacket({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
      invocationId: secondInvId,
      fencingToken: claim2.fencingToken,
    });
    assert.equal(pkt2.ok, true);
    if (!pkt2.ok) throw new Error("Expected Round 2 packet");

    const snap2 = await inspections.readSnapshotFile({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
      invocationId: secondInvId,
      fencingToken: claim2.fencingToken,
      snapshotRef: claim2.snapshotRef,
      relativePath: "src/feature.ts",
    });
    assert.equal(snap2.ok, true);
    if (!snap2.ok) throw new Error("Expected Round 2 snapshot read");
    assert.equal(snap2.inspectionComplete, true);

    // R8-007: Non-default extraProtectedPaths MUST allow valid permissible approval!
    const settle2 = await settlements.submitReviewVerdict({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
      invocationId: secondInvId,
      fencingToken: claim2.fencingToken,
      packetSha256: pkt2.canonicalPacketSha256,
      verdict: "approve",
      comments: "Looks good now.",
    });
    assert.equal(settle2.ok, true, `R8-007: permissible approval under non-default egress policy failed: ${!settle2.ok ? settle2.message : ""}`);

    // R9-001 & R10-001..003: Record server-owned authoritative external execution
    // observations bound to an active qualification window and exact claim generation!
    const obsStore = new ExternalExecutionObservationStore(db);
    const qualWindowId = `qwin_r8_${randomUUID()}`;
    const winStartedAt = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(
      join(stateDir, "qualification-window.json"),
      JSON.stringify({
        version: 1,
        deploymentId: qualWindowId,
        candidateBuildId: "build-r8",
        candidateContentSha256: "8".repeat(64),
        requiredQualificationKinds: ["external_reviewer_round_trip"],
        authorization: { operatorConfirmed: true, confirmationId: "op-confirm-r8" },
        openedAt: winStartedAt,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        failureDisposition: "rollback",
        status: "active",
      }),
      "utf8",
    );
    const inv1Row = invocations.get(firstInvId)!;
    const inv2Row = invocations.get(secondInvId)!;
    const obs1 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: qualWindowId,
      invocationId: firstInvId,
      authenticatedObserverId: "operator-r8",
      observedExecutionStartedAt: inv1Row.pickedUpAt ?? winStartedAt,
      observedInvocationClaimedAt: inv1Row.pickedUpAt ?? winStartedAt,
      stateDir,
      expectedBuildId: "build-r8",
      expectedCandidateContentSha256: "8".repeat(64),
      executionMode: "deployment_qualification",
    });
    const obs2 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: qualWindowId,
      invocationId: secondInvId,
      authenticatedObserverId: "operator-r8",
      observedExecutionStartedAt: inv2Row.pickedUpAt ?? winStartedAt,
      observedInvocationClaimedAt: inv2Row.pickedUpAt ?? winStartedAt,
      stateDir,
      expectedBuildId: "build-r8",
      expectedCandidateContentSha256: "8".repeat(64),
      executionMode: "deployment_qualification",
    });

    // Now test R8-001, R8-002, R8-003 through the ACTUAL RuntimeQualificationReceiptStore.record()!
    const validEvidence = {
      enrollmentId: enr1.id,
      enrollmentGeneration: enr1.generation,
      transport: "scheduled_pull",
      firstInvocationId: firstInvId,
      firstSubmissionId: firstSubId,
      firstSettlementReceiptId: firstInvId,
      secondInvocationId: secondInvId,
      secondSubmissionId: secondSubId,
      secondSettlementReceiptId: secondInvId,
      workerExecutionIdentities: [
        {
          submissionId: firstSubId,
          runId: workerRunId,
          attemptNumber: 1,
          agentId: workerAgent.id,
          executionIdentitySha256: workerExecSha,
          identitySource: "peer_acceptance",
        },
        {
          submissionId: secondSubId,
          runId: workerRunId,
          attemptNumber: 1,
          agentId: workerAgent.id,
          executionIdentitySha256: workerExecSha,
          identitySource: "peer_acceptance",
        },
      ],
      browserAutomationUsed: false,
      executionOriginEvidence: {
        observationReceiptIds: [obs1.id, obs2.id],
      },
    };

    const qualSubject = resolveQualificationSubject({
      db,
      registry: agents,
      aliveWorkers: [{ id: workerAgent.id, name: workerAgent.name, capabilities: ["code_edit"] }],
      buildId: "build-r8",
      toolSurfaceVersion: "ts-r8",
      context: normalizeQualificationContext({
        stateDir,
        enrollmentId: enr1.id,
        requireExternalReviewerRoundTrip: true,
      }),
      kind: "external_reviewer_round_trip",
    });

    const baseReceiptInput = {
      kind: "external_reviewer_round_trip" as const,
      buildId: "build-r8",
      serverVersion: "1.0.4",
      toolSurfaceVersion: "ts-r8",
      subjectFingerprint: qualSubject.expectedSubjectFingerprint,
      status: "passed" as const,
      workSessionId: twoRoundSessionId,
      routeId: route.id,
    };

    // Negative 1: Fabricated invocation IDs -> REJECTED by store.record()
    assert.throws(
      () => receiptStore.record({
        ...baseReceiptInput,
        evidence: { ...validEvidence, firstInvocationId: "inv_fake_1", firstSettlementReceiptId: "inv_fake_1" },
      }),
      (e: unknown) => e instanceof QualificationEvidenceError,
      "R8-002: fabricated invocation IDs MUST be rejected by RuntimeQualificationReceiptStore.record()",
    );

    // Negative 2: Fabricated settlement identity -> REJECTED
    assert.throws(
      () => receiptStore.record({
        ...baseReceiptInput,
        evidence: { ...validEvidence, firstSettlementReceiptId: "set_fake_999" },
      }),
      /canonical invocation IDs/,
      "R8-001/002: fabricated settlement receipt ID MUST be rejected",
    );

    // Negative 3: Settlement belonging to a different invocation (swapped) -> REJECTED
    assert.throws(
      () => receiptStore.record({
        ...baseReceiptInput,
        evidence: { ...validEvidence, firstSettlementReceiptId: secondInvId, secondSettlementReceiptId: firstInvId },
      }),
      /canonical invocation IDs/,
      "R8-001: settlement belonging to different invocation MUST be rejected",
    );

    // Negative 4: Stale enrollment generation -> REJECTED
    assert.throws(
      () => receiptStore.record({
        ...baseReceiptInput,
        evidence: { ...validEvidence, enrollmentGeneration: enr1.generation + 1 },
      }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "enrollment_not_active_or_generation_mismatch",
      "R8-002: stale enrollment generation MUST be rejected",
    );

    // Negative 5: Invalid workflow sequence (reversed round 1 & round 2) -> REJECTED
    assert.throws(
      () => receiptStore.record({
        ...baseReceiptInput,
        evidence: {
          ...validEvidence,
          firstInvocationId: secondInvId,
          firstSubmissionId: secondSubId,
          firstSettlementReceiptId: secondInvId,
          secondInvocationId: firstInvId,
          secondSubmissionId: firstSubId,
          secondSettlementReceiptId: firstInvId,
        },
      }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "unexpected_settlement_verdict",
      "R8-003: reversed workflow sequence MUST be rejected",
    );

    // Negative 6: Unverified execution origin (scheduled_pull without controlled_observation) -> REJECTED
    assert.throws(
      () => receiptStore.record({
        ...baseReceiptInput,
        evidence: { ...validEvidence, executionOriginEvidence: undefined },
      }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "external_execution_origin_unverified",
      "R8-003: unverified external execution origin MUST NOT produce passing operational qualification",
    );

    // Negative 7: Unverified worker execution identity -> REJECTED
    assert.throws(
      () => receiptStore.record({
        ...baseReceiptInput,
        evidence: { ...validEvidence, workerExecutionIdentities: [{ agentId: "fake", runId: "run_fake" }] },
      }),
      (e: unknown) => e instanceof QualificationEvidenceError && e.code === "worker_execution_identity_unverified",
      "R8-003: fabricated worker execution identity MUST be rejected",
    );

    // Positive: Complete authoritative two-round execution -> ACCEPTED by store.record()!
    const directCheck = verifyExternalReviewerRoundTripEvidenceInDb(db.sqlite, validEvidence, {
      expectedBuildId: "build-r8",
      expectedCandidateContentSha256: "8".repeat(64),
      stateDir,
      executionMode: "deployment_qualification",
    });
    assert.equal(directCheck.ok, true, `R8-001/003: direct DB check failed: ${!directCheck.ok ? directCheck.reason : ""}`);
    if (directCheck.ok) {
      assert.equal(directCheck.executionOriginStatus, "operator_controlled");
    }

    const recorded = receiptStore.record({
      ...baseReceiptInput,
      evidence: validEvidence,
    });
    assert.ok(recorded.id, "R8-002: complete authoritative evidence MUST be accepted by store.record()");

    // R8-012: Operational qualification MUST mark external_reviewer_round_trip availableToExecute=true
    // AND state='qualified' now that the authoritative receipt is recorded!
    const opStatus = evaluateOperationalQualification({
      db,
      buildIdentity: { buildId: "build-r8", serverVersion: "1.0.4", workspaceAppBuildId: "app-r8" },
      toolSurfaceVersion: "ts-r8",
      stateDir,
      enrollmentId: enr1.id,
      requireExternalReviewerRoundTrip: true,
    } as Parameters<typeof evaluateOperationalQualification>[0]);
    const extItem = opStatus.items.find((i) => i.kind === "external_reviewer_round_trip");
    assert.ok(extItem);
    assert.equal(extItem.required, true);
    assert.equal(extItem.availableToExecute, true, "R8-012: configured active external target + alive worker MUST be availableToExecute=true");
    assert.equal(extItem.state, "qualified", "R8-012: recorded authoritative receipt MUST satisfy operational qualification");
  }

  // =========================================================================
  // 2. R8-004 & R8-005: Large-file (>200k chars and >512 KiB) complete-file
  //    redaction, fail-closed truncation, and multibyte UTF-8 byte pagination!
  // =========================================================================
  {
    const session = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner-r8",
      title: "R8 snapshot confidentiality & UTF-8 pagination",
    });
    configureExtRoute(session.id, enr1.id);

    // (a) 600 KiB file (>200k chars AND >512 KiB) with secret crossing boundaries
    // (b) Multibyte UTF-8 file (accented, CJK, emoji)
    const secretA = "sk-live-secret-token-crossing-boundary-1234567890abcdef";
    const chunkA = "A".repeat(250_000);
    const chunkB = "B".repeat(360_000);
    const largeSecretFile = `${chunkA}\nAPI_KEY=${secretA}\n${chunkB}\n`;
    const utf8Text = "Héllo 🌍 日本語テスト café 🚀🎉🧪 résumé 漢字 end!\n";
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(join(repoDir, "src", "large-secret.txt"), largeSecretFile, "utf8");
    writeFileSync(join(repoDir, "src", "utf8-doc.txt"), utf8Text, "utf8");

    const snapLarge = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    await reviewWorkflow.submitForReview({
      workSessionId: session.id,
      diff: snapLarge.patch,
      diffSha256: createHash("sha256").update(snapLarge.patch).digest("hex"),
      snapshotKind: snapLarge.snapshotKind,
      snapshotRef: snapLarge.snapshotRef,
      changedFiles: snapLarge.files,
      message: "Large & multibyte snapshot test",
    });

    const claim = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
    });
    assert.equal(claim.ok, true);
    if (!claim.ok || claim.status !== "claimed" || !claim.invocation || !claim.fencingToken || !claim.snapshotRef) {
      throw new Error("Expected snapshot test claim");
    }

    // R8-004: Read a page right across the secret in the >512 KiB file!
    const secretOffset = Buffer.byteLength(chunkA, "utf8") + 4;
    const page1 = await inspections.readSnapshotFile({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
      invocationId: claim.invocation.id,
      fencingToken: claim.fencingToken,
      snapshotRef: claim.snapshotRef,
      relativePath: "src/large-secret.txt",
      offset: secretOffset,
      limit: 30,
    });
    assert.equal(page1.ok, true);
    if (!page1.ok) throw new Error("Expected page1 ok");
    assert.equal(page1.omitted, true, "R8-004: >512 KiB file secret MUST be redacted via complete-file projection");
    assert.equal(page1.inspectionComplete, false, "R8-004: redacted file MUST NOT be approval-eligible");
    assert.equal(page1.content?.includes(secretA), false, "R8-004: secret MUST NEVER be disclosed unredacted");
    assert.equal(page1.content?.includes("crossing-boundary"), false, "R8-004: partial secret suffix MUST NOT leak across page boundary");

    // R8-004 negative: Mock checkpoint that returns truncated=true MUST fail closed!
    const truncatingCheckpoints = {
      ...checkpoints,
      readCompleteFile: undefined,
      async readFile() {
        return {
          snapshotKind: "git" as const,
          snapshotRef: claim.snapshotRef!,
          relativePath: "src/utf8-doc.txt",
          binary: false,
          truncated: true,
          totalBytes: 1000,
          content: "partial",
        };
      },
    };
    const strictInspections = createInvocationInspectionService({
      db,
      reviewRoutes,
      reviewCheckpoints: truncatingCheckpoints as unknown as typeof checkpoints,
      workspaces,
      workSessions,
      extraProtectedPaths,
    });
    const blockedRead = await strictInspections.readSnapshotFile({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
      invocationId: claim.invocation.id,
      fencingToken: claim.fencingToken,
      snapshotRef: claim.snapshotRef,
      relativePath: "src/utf8-doc.txt",
      offset: 0,
      limit: 10,
    });
    assert.equal(blockedRead.ok, true);
    if (blockedRead.ok) {
      assert.equal(blockedRead.inspectionComplete, false);
      assert.equal(blockedRead.content, undefined, "R8-004: truncated complete read MUST NOT return unsafe unredacted content");
      assert.equal(blockedRead.reason, "complete_cloud_projection_unavailable");
    }

    // R8-005: Paginate multibyte UTF-8 file in 7-byte pages using nextOffsetBytes!
    const utf8Session = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "owner-r8",
      title: "R8 UTF-8 clean pagination",
    });
    configureExtRoute(utf8Session.id, enr1.id);
    rmSync(join(repoDir, "src", "large-secret.txt"));
    writeFileSync(join(repoDir, "src", "utf8-clean.txt"), utf8Text, "utf8");
    const snapUtf8 = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    await reviewWorkflow.submitForReview({
      workSessionId: utf8Session.id,
      diff: snapUtf8.patch,
      diffSha256: createHash("sha256").update(snapUtf8.patch).digest("hex"),
      snapshotKind: snapUtf8.snapshotKind,
      snapshotRef: snapUtf8.snapshotRef,
      changedFiles: snapUtf8.files,
      message: "Clean UTF-8 file only",
    });
    claims.release({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
      invocationId: claim.invocation.id,
      fencingToken: claim.fencingToken,
    });
    const utf8Inv = invocations.listByWorkSession(utf8Session.id)[0]!;
    const utf8Claim = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
      invocationId: utf8Inv.id,
    });
    assert.equal(utf8Claim.ok, true);
    if (!utf8Claim.ok || utf8Claim.status !== "claimed" || !utf8Claim.fencingToken || !utf8Claim.snapshotRef) {
      throw new Error("Expected UTF-8 claim");
    }

    let cursor: number | undefined = 0;
    let reassembled = "";
    let pageCount = 0;
    let lastComplete = false;
    while (cursor !== undefined) {
      const pg = await inspections.readSnapshotFile({
        principalRole: "reviewer",
        authenticatedPrincipalId: "rev-r8",
        connectionContext: reviewerConn,
        invocationId: utf8Inv.id,
        fencingToken: utf8Claim.fencingToken,
        snapshotRef: utf8Claim.snapshotRef,
        relativePath: "src/utf8-clean.txt",
        offset: cursor,
        limit: 7,
      });
      assert.equal(pg.ok, true);
      if (!pg.ok) throw new Error("Expected UTF-8 page ok");
      assert.equal(pg.content?.includes("\uFFFD"), false, "R8-005: UTF-8 page MUST NOT split multibyte characters");
      reassembled += pg.content ?? "";
      lastComplete = pg.inspectionComplete;
      if (pg.nextOffsetBytes !== undefined) {
        assert.equal(pg.inspectionComplete, false, "R8-005: intermediate UTF-8 page MUST NOT report premature completeness");
        assert.ok(pg.nextOffsetBytes > cursor, "R8-005: pagination MUST strictly advance");
      }
      cursor = pg.nextOffsetBytes;
      pageCount++;
      assert.ok(pageCount < 50, "R8-005: pagination loop guard");
    }
    assert.equal(reassembled, utf8Text, "R8-005: reassembled UTF-8 pages MUST match exact canonical text");
    assert.equal(lastComplete, true, "R8-005: final UTF-8 page MUST complete byte-range coverage");

    // Direct unit check on tiny limit (< 4-byte emoji)
    const emojiSlice = sliceUtf8BytesSafe(Buffer.from("🚀ok", "utf8"), 0, 2);
    assert.equal(emojiSlice.content, "🚀");
    assert.equal(emojiSlice.returnedBytes, 4);
    assert.equal(emojiSlice.nextOffsetBytes, 4);
  }

  // =========================================================================
  // 3. R8-006, R8-007 (drift), R8-009 (mandatory manifest):
  //    Exhaustive verification_receipt enforcement, policy drift denial,
  //    and missing mandatory immutable manifest denial!
  // =========================================================================
  {
    const { manifest, manifestSha256 } = buildReviewInspectionManifest({
      submissionId: "sub_vr_1",
      reviewEpoch: 1,
      snapshotRef: "snap_vr_1",
      diffSha256: "diff_vr_1",
      packetSha256: "pkt_vr_1",
      changedFilePaths: ["src/a.ts"],
      extraProtectedPaths,
      verificationReceiptIds: ["mev_vr_1"],
    });
    const policySha = manifest.egressPolicySha256;
    const validReceipts = [
      {
        id: "insp_pkt",
        inspectionKind: "packet",
        packetSha256: "pkt_vr_1",
        cloudEgressPolicyVersion: "cloud-egress:v2",
        cloudEgressPolicySha256: policySha,
        omitted: false,
        incomplete: false,
      },
      {
        id: "insp_file",
        inspectionKind: "snapshot_file",
        snapshotRef: "snap_vr_1",
        relativePath: "src/a.ts",
        byteOffset: 0,
        byteLength: 10,
        totalBytes: 10,
        cloudEgressPolicyVersion: "cloud-egress:v2",
        cloudEgressPolicySha256: policySha,
        omitted: false,
        incomplete: false,
      },
    ];

    // R8-006 negative: missing verification_receipt -> DENIED!
    const missingVr = evaluateCanonicalInspectionEvidence({
      receipts: validReceipts,
      manifest,
      requiresImmutableInspectionManifest: true,
      db,
      expectedManifestSha256: manifestSha256,
      extraProtectedPaths,
    });
    assert.equal(missingVr.complete, false, "R8-006: unfulfilled verification_receipt MUST deny approval");
    assert.match(missingVr.reason, /verification_receipt_missing/);

    // Insert real mission contract + mission_evidence row (status='failed' first, then 'passed')
    const nowIso = new Date().toISOString();
    const vrSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r8", title: "VR test" });
    db.sqlite.prepare(`
      insert into mission_contracts (id, work_session_id, workspace_session_id, objective, desired_outcome, created_at, updated_at)
      values ('mc_vr_1', ?, ?, 'Verify', 'Verified', ?, ?)
    `).run(vrSess.id, ws.id, nowIso, nowIso);
    db.sqlite.prepare(`
      insert into mission_evidence (id, mission_id, submission_id, review_epoch, snapshot_ref, status, details_json, created_at)
      values ('mev_vr_1', 'mc_vr_1', 'sub_vr_1', 1, 'snap_vr_1', 'failed', '{}', ?)
    `).run(nowIso);

    const failedVr = evaluateCanonicalInspectionEvidence({
      receipts: validReceipts,
      manifest,
      requiresImmutableInspectionManifest: true,
      db,
      expectedManifestSha256: manifestSha256,
      extraProtectedPaths,
    });
    assert.equal(failedVr.complete, false, "R8-006: failed verification_receipt MUST deny approval");
    assert.match(failedVr.reason, /verification_receipt_not_passed/);

    // Update receipt to passed -> APPROVED!
    db.sqlite.prepare("update mission_evidence set status = 'passed' where id = 'mev_vr_1'").run();
    const passedVr = evaluateCanonicalInspectionEvidence({
      receipts: validReceipts,
      manifest,
      requiresImmutableInspectionManifest: true,
      db,
      expectedManifestSha256: manifestSha256,
      extraProtectedPaths,
    });
    assert.equal(passedVr.complete, true, `R8-006: valid passed verification_receipt should allow approval: ${!passedVr.complete ? passedVr.reason : ""}`);

    // R8-007 negative: Policy changed after admission/inspection -> DENIED!
    const policyDrifted = evaluateCanonicalInspectionEvidence({
      receipts: validReceipts,
      manifest,
      requiresImmutableInspectionManifest: true,
      db,
      expectedManifestSha256: manifestSha256,
      extraProtectedPaths: ["**/internal-secrets/**", "**/extra-secret/**"],
    });
    assert.equal(policyDrifted.complete, false, "R8-007: egress policy drift MUST deny approval");
    assert.match(policyDrifted.reason, /egress_policy_drift/);

    // R8-009 negative: Missing mandatory immutable manifest -> DENIED!
    const missingManifest = evaluateCanonicalInspectionEvidence({
      receipts: validReceipts,
      manifest: undefined,
      requiresImmutableInspectionManifest: true,
      db,
      expectedPacketSha256: "pkt_vr_1",
      expectedSnapshotRef: "snap_vr_1",
      requiredSnapshotFiles: ["src/a.ts"],
      extraProtectedPaths,
    });
    assert.equal(missingManifest.complete, false, "R8-009: missing mandatory immutable manifest MUST deny approval");
    assert.match(missingManifest.reason, /canonical_inspection_manifest_missing/);
  }

  // =========================================================================
  // 4. R8-010: Live production MCP HTTP `tools/list` schema equivalence!
  // =========================================================================
  {
    const httpStateDir = join(tmpRoot, "http-state");
    const baseHttpConfig = loadConfig({
      KONTROL_ALLOWED_ROOTS: tmpRoot,
      KONTROL_STATE_DIR: httpStateDir,
      KONTROL_AUTH_MODE: "tunnel",
      KONTROL_PUBLIC_BASE_URL: "https://kontrol.example.test",
      KONTROL_PORT: "0",
      KONTROL_HOST: "127.0.0.1",
      KONTROL_ALLOWED_HOSTS: "127.0.0.1,localhost",
      KONTROL_TUNNEL_REVIEWER_SECRET: "tunnel-secret-r8-1234",
      KONTROL_OAUTH_OWNER_TOKEN: "owner-oauth-r8-1234",
      KONTROL_ACP_AGENT_SECRET: "a".repeat(64),
      KONTROL_ACP_REVIEWER_SECRET: "b".repeat(64),
      KONTROL_ACP_ADAPTER_SECRET: "c".repeat(64),
    });
    const dualHttpConfig = {
      ...baseHttpConfig,
      publicMcp: {
        enabled: true as const,
        bindHost: "127.0.0.1",
        port: 0,
        edgeOAuthSurfaceMaxPerMinute: 60,
        edgeMcpMaxPerMinute: 240,
        edgeAuthorizeMaxAttemptsPerWindow: 20,
      },
    };
    const srv = await createServer(dualHttpConfig);
    const pubHttp = srv.publicApp!.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => pubHttp.once("listening", resolve));
    const pubPort = (pubHttp.address() as AddressInfo).port;
    try {
      const pubUrl = `http://127.0.0.1:${pubPort}/mcp`;
      const httpDb = openDatabase(httpStateDir);
      const httpEnrStore = new ExternalReviewerEnrollmentStore(httpDb);
      const hEnr = httpEnrStore.create({
        ownerPrincipalId: "owner-r8",
        reviewerPrincipalId: "rev-http-r8",
        connectorIdentity: "chatgpt-http-r8",
        provider: "chatgpt",
        allowedWorkspaceIds: [ws.id],
        transport: "scheduled_pull",
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
      });
      const exIssued = httpEnrStore.issueCredentialExchange(hEnr.id);
      assert.ok(exIssued?.exchangeHandle);
      const redeemed = httpEnrStore.redeemCredentialExchange(exIssued.exchangeHandle);
      assert.equal(redeemed.ok, true);
      if (!redeemed.ok) throw new Error("Expected redeem ok");
      httpDb.close();

      const authHeader = { authorization: `Bearer ${redeemed.credentialToken}` };
      const initRes = await postMcp(pubUrl, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "r8-schema-probe", version: "1.0" },
        },
      }, authHeader);
      assert.equal(initRes.status, 200);
      const sessionId = initRes.headers.get("mcp-session-id");
      assert.ok(sessionId);

      const listRes = await postMcp(pubUrl, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }, { ...authHeader, "mcp-session-id": sessionId });
      assert.equal(listRes.status, 200);
      const liveTools = ((listRes.json?.result as { tools?: Array<Record<string, unknown>> })?.tools ?? []);
      const liveByName = new Map(liveTools.map((t) => [String(t.name), t]));

      assert.equal(
        liveTools.length,
        REGISTERED_REVIEWER_TOOL_DESCRIPTORS.length,
        "R8-010: live tools/list tool count MUST match REGISTERED_REVIEWER_TOOL_DESCRIPTORS",
      );
      for (const expected of REGISTERED_REVIEWER_TOOL_DESCRIPTORS) {
        const actual = liveByName.get(expected.name);
        assert.ok(actual, `R8-010: live tools/list missing registered tool "${expected.name}"`);
        assert.deepEqual(
          canonicalizeSchema(actual.inputSchema),
          canonicalizeSchema(expected.inputSchema),
          `R8-010: live inputSchema for "${expected.name}" MUST exactly match qualification descriptor`,
        );
        if (actual.outputSchema) {
          assert.deepEqual(
            canonicalizeSchema(actual.outputSchema),
            canonicalizeSchema(expected.outputSchema),
            `R8-010: live outputSchema for "${expected.name}" MUST exactly match qualification descriptor`,
          );
        }
      }
    } finally {
      pubHttp.closeAllConnections?.();
      await new Promise<void>((resolve) => pubHttp.close(() => resolve()));
      await srv.close();
    }
  }

  // =========================================================================
  // 5. R8-011: Ambiguous multiple external enrollments + historical receipt
  //    cannot override configured target!
  // =========================================================================
  {
    const enr2 = enrollments.create({
      ownerPrincipalId: "owner-r8",
      reviewerPrincipalId: "rev-r8-2",
      connectorIdentity: "claude-r8-2",
      provider: "claude",
      allowedWorkspaceIds: [ws.id],
      transport: "scheduled_pull",
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });
    const ambSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r8", title: "Amb 2" });
    configureExtRoute(ambSess.id, enr2.id);

    // Without explicit enrollmentId -> ambiguous!
    const ambTarget = resolveExternalQualificationTarget({
      db,
      context: normalizeQualificationContext({ stateDir, workspaceSessionId: ws.id }),
    });
    assert.equal(ambTarget.status, "ambiguous", "R8-011: multiple enrollments MUST return structured ambiguity");
    if (ambTarget.status === "ambiguous") {
      assert.ok(ambTarget.candidateEnrollmentIds.includes(enr1.id));
      assert.ok(ambTarget.candidateEnrollmentIds.includes(enr2.id));
    }
    assert.throws(
      () => resolveQualificationSubject({
        db,
        registry: agents,
        aliveWorkers: [{ id: workerAgent.id, name: workerAgent.name }],
        buildId: "build-r8",
        toolSurfaceVersion: "ts-r8",
        context: normalizeQualificationContext({ stateDir, workspaceSessionId: ws.id }),
        kind: "external_reviewer_round_trip",
      }),
      (e: unknown) => e instanceof AmbiguousQualificationTargetError,
      "R8-011: resolveQualificationSubject MUST throw AmbiguousQualificationTargetError instead of picking latest row",
    );

    // Explicit configured target enr2 MUST NOT be overridden by historical receipt for enr1!
    const historicalReceipt = receiptStore.list("external_reviewer_round_trip", 1)[0];
    assert.ok(historicalReceipt);
    const explicitResolved = resolveQualificationSubject({
      db,
      registry: agents,
      aliveWorkers: [{ id: workerAgent.id, name: workerAgent.name }],
      buildId: "build-r8",
      toolSurfaceVersion: "ts-r8",
      context: normalizeQualificationContext({ stateDir, enrollmentId: enr2.id }),
      kind: "external_reviewer_round_trip",
      latestReceipt: historicalReceipt,
    });
    assert.equal(
      explicitResolved.subjectMaterial.enrollmentId,
      enr2.id,
      "R8-011: explicitly configured enrollment MUST take precedence over historical receipt",
    );
  }

  // =========================================================================
  // 6. R8-013: Revocation during async outbound preparation aborts before wire!
  // =========================================================================
  {
    const whEnr = enrollments.create({
      ownerPrincipalId: "owner-r8",
      reviewerPrincipalId: "rev-wh-r8",
      connectorIdentity: "wh-r8",
      provider: "claude",
      allowedWorkspaceIds: [ws.id],
      transport: "https_webhook",
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });
    const whSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r8", title: "WH revoc" });
    const whRoute = configureExtRoute(whSess.id, whEnr.id, "https_webhook");

    let wireTransmitted = false;
    const whAdapter = createHttpsWebhookTransport({
      allowedHosts: ["hooks.example.com"],
      allowLoopbackHttp: false,
      resolveTarget: async () => {
        // Simulate authority revocation occurring DURING async preparation!
        enrollments.revoke(whEnr.id);
        return {
          endpointUrl: "https://hooks.example.com/trigger",
          authHeader: "Bearer test-secret",
          providerAdapterId: "generic_webhook",
        };
      },
      fetchImpl: (async () => {
        wireTransmitted = true;
        return new Response(JSON.stringify({ executionId: "ex_should_never_happen" }), { status: 200 });
      }) as typeof fetch,
    });

    const whBroker = createReviewerInvocationBroker({
      db,
      invocations,
      dispatchOutbox: outbox,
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

    const dispatched = await whBroker.dispatch(whInv.id);
    assert.equal(wireTransmitted, false, "R8-013: revoked attempt MUST NEVER transmit on the wire");
    assert.equal(dispatched.outcome.status, "blocked_auth", "R8-013: revocation mid-preparation MUST return blocked_auth");
  }

  // =========================================================================
  // 7. R8-014: >500 older ineligible invocations + bounded continuation token!
  // =========================================================================
  {
    const otherRepoDir = join(tmpRoot, "other-repo");
    initGitRepo(otherRepoDir);
    const otherWs = (await workspaces.openWorkspace(otherRepoDir)).workspace;

    const scanEnr = enrollments.create({
      ownerPrincipalId: "owner-r8",
      reviewerPrincipalId: "rev-scan-r8",
      connectorIdentity: "scan-r8",
      provider: "chatgpt",
      allowedWorkspaceIds: [ws.id], // ONLY ws.id is allowed; otherWs.id is ineligible!
      transport: "scheduled_pull",
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });

    const ineligSess = workSessions.create({ workspaceSessionId: otherWs.id, submittedBy: "owner-r8", title: "Ineligible bulk" });
    const ineligRoute = configureExtRoute(ineligSess.id, scanEnr.id);

    // Bulk-insert 505 older ineligible invocations in one transaction
    const baseMs = Date.parse("2026-01-01T00:00:00.000Z");
    db.sqlite.transaction(() => {
      const stmt = db.sqlite.prepare(`
        insert into reviewer_invocations
          (id, route_id, route_epoch, resource_kind, resource_id, resource_revision, work_session_id, workspace_session_id,
           protocol, purpose, enrollment_id, invocation_mode, transport, context_policy, state, revision, claim_generation,
           recovery_attempts, created_at, updated_at)
        values (?, ?, ?, 'review', ?, 1, ?, ?, 'kontrol.review-browser-prompt.v1', 'review_loop', ?, 'scheduled_pull',
                'scheduled_pull', 'isolated_invocation', 'pending', 1, 0, 0, ?, ?)
      `);
      for (let i = 0; i < 505; i++) {
        const ts = new Date(baseMs + i * 1000).toISOString();
        stmt.run(
          `inv_inelig_${String(i).padStart(4, "0")}`,
          ineligRoute.id,
          ineligRoute.routeEpoch,
          `res_inelig_${i}`,
          ineligSess.id,
          otherWs.id,
          scanEnr.id,
          ts,
          ts,
        );
      }
    })();

    // Insert 1 newer eligible invocation in ws.id
    const eligSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r8", title: "Eligible after 505" });
    const eligRoute = configureExtRoute(eligSess.id, scanEnr.id);
    const { invocation: eligInv } = invocations.createOrGet({
      routeId: eligRoute.id,
      routeEpoch: eligRoute.routeEpoch,
      resourceKind: "consultation",
      resourceId: "msg_elig_506",
      workSessionId: eligSess.id,
      workspaceSessionId: ws.id,
      protocol: "kontrol.review-browser-prompt.v1",
      enrollmentId: scanEnr.id,
      invocationMode: "scheduled_pull",
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
    }, new Date(baseMs + 600_000));

    // First scan hits 500-row budget and returns continuationToken
    const scan1 = invocations.claimAtomic({
      enrollment: scanEnr,
      principalId: "rev-scan-r8",
      now: new Date(baseMs + 700_000),
    });
    assert.equal(scan1.claimed, false);
    if (scan1.claimed) throw new Error("Expected first scan to truncate");
    assert.equal(scan1.reason, "pickup_scan_incomplete");
    assert.equal(scan1.continuationAvailable, true);
    assert.ok(scan1.continuationToken, "R8-014: MUST return continuationToken when scan is incomplete");

    // Wrong enrollment cannot use another enrollment's continuationToken
    const wrongEnrScan = invocations.claimAtomic({
      enrollment: enr1,
      principalId: "rev-r8",
      continuationToken: scan1.continuationToken,
      now: new Date(baseMs + 700_000),
    });
    assert.equal(wrongEnrScan.claimed, false);
    if (!wrongEnrScan.claimed) {
      assert.equal(wrongEnrScan.reason, "invalid_continuation_token", "R8-014: continuation token MUST be enrollment-bound");
    }

    // Second scan with continuationToken acquires the eligible invocation!
    const scan2 = invocations.claimAtomic({
      enrollment: scanEnr,
      principalId: "rev-scan-r8",
      continuationToken: scan1.continuationToken,
      now: new Date(baseMs + 700_000),
    });
    assert.equal(scan2.claimed, true, "R8-014: second pickup with continuationToken MUST acquire eligible invocation");
    if (scan2.claimed) {
      assert.equal(scan2.invocation.id, eligInv.id);
    }
  }

  // =========================================================================
  // 8. R8-015: Claim renewal clamped to work_sessions.root_deadline_at!
  // =========================================================================
  {
    const dlSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-r8", title: "Deadline clamp" });
    const now = new Date();
    const rootDeadlineIso = new Date(now.getTime() + 90_000).toISOString();
    db.sqlite.prepare("update work_sessions set root_deadline_at = ? where id = ?").run(rootDeadlineIso, dlSess.id);
    configureExtRoute(dlSess.id, enr1.id);
    writeFileSync(join(repoDir, "src", "deadline.ts"), "export const dl = true;\n", "utf8");
    const snapDl = await checkpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
    await reviewWorkflow.submitForReview({
      workSessionId: dlSess.id,
      diff: snapDl.patch,
      diffSha256: createHash("sha256").update(snapDl.patch).digest("hex"),
      snapshotKind: snapDl.snapshotKind,
      snapshotRef: snapDl.snapshotRef,
      changedFiles: snapDl.files,
      message: "Deadline test",
    });

    const dlInv = invocations.listByWorkSession(dlSess.id)[0]!;
    const initClaim = claims.claim({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
      invocationId: dlInv.id,
      leaseMs: 600_000,
      now,
    });
    assert.equal(initClaim.ok, true);
    if (!initClaim.ok || initClaim.status !== "claimed" || !initClaim.fencingToken || !initClaim.leaseExpiresAt) {
      throw new Error("Expected initial deadline claim");
    }
    assert.ok(
      Date.parse(initClaim.leaseExpiresAt) <= Date.parse(rootDeadlineIso),
      "R8-015: initial claim MUST be clamped to root_deadline_at",
    );

    // Attempt renewal extending 10 minutes past root_deadline_at
    const renewed = claims.renew({
      principalRole: "reviewer",
      authenticatedPrincipalId: "rev-r8",
      connectionContext: reviewerConn,
      invocationId: dlInv.id,
      fencingToken: initClaim.fencingToken,
      leaseMs: 600_000,
      now: new Date(now.getTime() + 10_000),
    });
    assert.equal(renewed.ok, true);
    if (!renewed.ok) throw new Error("Expected renew ok");
    assert.ok(
      Date.parse(renewed.leaseExpiresAt) <= Date.parse(rootDeadlineIso),
      "R8-015: renewed invocation lease MUST remain clamped to root_deadline_at",
    );
    const handoffAfter = reviewRoutes.getHandoffById(dlInv.handoffId!);
    assert.ok(handoffAfter?.claimExpiresAt);
    assert.equal(
      handoffAfter.claimExpiresAt,
      renewed.leaseExpiresAt,
      "R8-015: canonical handoff lease MUST stay synchronized and clamped to root_deadline_at",
    );
  }

  // =========================================================================
  // 9. R8-016 (P2): Interrupted credential redemption recovery via rotation!
  // =========================================================================
  {
    const recEnr = enrollments.create({
      ownerPrincipalId: "owner-r8",
      reviewerPrincipalId: "rev-rec-r8",
      connectorIdentity: "rec-r8",
      provider: "chatgpt",
      allowedWorkspaceIds: [ws.id],
      transport: "scheduled_pull",
      capabilities: ["claim_review"],
    });
    const issued1 = enrollments.issueCredentialExchange(recEnr.id);
    assert.ok(issued1?.exchangeHandle);

    // Server consumes exchange handle, then caller loses token before local persistence
    const firstRedeem = enrollments.redeemCredentialExchange(issued1.exchangeHandle);
    assert.equal(firstRedeem.ok, true);
    if (!firstRedeem.ok) throw new Error("Expected first redeem ok");
    const lostToken = firstRedeem.credentialToken;

    // Replaying consumed exchange handle is rejected
    const replayRedeem = enrollments.redeemCredentialExchange(issued1.exchangeHandle);
    assert.equal(replayRedeem.ok, false, "R8-016: consumed exchange handle cannot be replayed");

    // Operator recovers via credential exchange re-issuance (rotates generation & invalidates old token)
    const recoveredExchange = enrollments.issueCredentialExchange(recEnr.id);
    assert.ok(recoveredExchange?.exchangeHandle, "R8-016: operator recovery MUST issue a fresh exchange handle");

    // Redeem fresh exchange handle -> old lost token is invalid, new token authenticates!
    const recoveredRedeem = enrollments.redeemCredentialExchange(recoveredExchange.exchangeHandle);
    assert.equal(recoveredRedeem.ok, true);
    if (!recoveredRedeem.ok) throw new Error("Expected recovered redeem ok");
    assert.equal(
      enrollments.authenticateCredential(lostToken),
      undefined,
      "R8-016: lost pre-recovery credential MUST be invalidated once recovered credential is redeemed",
    );
    const authed = enrollments.authenticateCredential(recoveredRedeem.credentialToken);
    assert.ok(authed && authed.id === recEnr.id);
  }

  db.close();
  console.log("round8-acceptance-matrix.test.ts: all K-WAKE-R8-001..016 acceptance matrix assertions passed");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
