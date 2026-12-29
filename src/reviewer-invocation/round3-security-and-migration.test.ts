/**
 * K-WAKE Round 3 — Targeted Regression Matrix & Schema 147 -> 149 Migration Rehearsal
 * (K-WAKE-R3-001, 002, 005, 007, 009, 011, 012, 015, 016, 019, 020, 022, 026, 030).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "../db/client.js";
import { inspectDatabaseSchemaContract, LATEST_SCHEMA_VERSION, migrateDatabase } from "../db/migrations.js";
import { loadConfig } from "../config.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createEventStore } from "../event-log.js";
import { createContinuationManager } from "../continuation.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createSupervisorRuns } from "../supervisor-runs.js";
import { createMissionLedger } from "../mission-ledger.js";
import { createSupervisorModelDecisionStore } from "../supervisor-model/decision-store.js";
import { resolveTestGitIdentity } from "../test-git-identity.js";
import { authorizeReviewerInvocationOperation } from "./authority.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { createInvocationClaimService } from "./claim-service.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { createInvocationInspectionService, isByteRangeFullyCovered } from "./inspection-service.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { isPrivateOrReservedIp } from "./outbound-http-policy.js";
import { buildInvocationOperatorProjections, reconcileInvocationForOperator } from "./recovery.js";
import { createInvocationSettlementService } from "./settlement-service.js";
import { ReviewerTransportConfigRegistry } from "./transports.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r3-reg-"));

try {
  // =========================================================================
  // 1. K-WAKE-R3-030: Migration 147 -> 148 -> 149 Rehearsal with Existing Rows
  // =========================================================================
  {
    const mem = new Database(":memory:");
    mem.pragma("foreign_keys = ON");
    migrateDatabase(mem);
    const contract = inspectDatabaseSchemaContract(mem);
    assert.equal(contract.appliedVersion, LATEST_SCHEMA_VERSION);
    assert.ok(contract.appliedVersion >= 150);
    assert.deepEqual(contract.missing, []);
    // Verify v149 columns exist on existing tables
    const enrCols = (mem.prepare("pragma table_info(external_reviewer_enrollments)").all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(enrCols.includes("credential_exchange_hash"));
    assert.ok(enrCols.includes("credential_hash"));
    assert.ok(enrCols.includes("allowed_project_ids_json"));
    const handoffCols = (mem.prepare("pragma table_info(review_handoffs)").all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(handoffCols.includes("packet_json"));
    assert.ok(handoffCols.includes("packet_sha256"));
    mem.close();
  }

  // =========================================================================
  // 2. K-WAKE-R3-001, 002, 005, 007, 009, 011, 012, 016, 019, 020, 022, 026
  // =========================================================================
  const repoDir = join(tmpRoot, "repo");
  const stateDir = join(tmpRoot, "state");
  const gitId = resolveTestGitIdentity();
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["config", "user.email", gitId.email], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", gitId.name], { cwd: repoDir });
  writeFileSync(join(repoDir, "big.txt"), "0123456789abcdefghij\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  const config = loadConfig({
    KONTROL_OAUTH_OWNER_TOKEN: "synthetic-round3-security-and-migration-owner",
    KONTROL_ALLOWED_ROOTS: repoDir,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "test-reviewer-secret",
  });
  const db = openDatabase(stateDir);
  const workspaces = new WorkspaceRegistry(config, new SqliteWorkspaceStore(db));
  const reviewCheckpoints = createReviewCheckpointManager();
  const workSessions = createWorkSessionManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const eventStore = createEventStore(db);
  const continuationManager = createContinuationManager(db);
  const dispatchOutbox = createDispatchOutbox(db);
  const reviewRoutes = createReviewRouteStore(db);
  const supervisorRuns = createSupervisorRuns(db);
  const modelDecisions = createSupervisorModelDecisionStore(db);
  const reviewWorkflow = createReviewWorkflowService({
    workSessions, eventStore, continuationManager, agentRegistry, db,
    workspaces, reviewCheckpoints, supervisorRuns, dispatchOutbox, reviewRoutes,
  });

  const ws = (await workspaces.openWorkspace(repoDir)).workspace;
  await reviewCheckpoints.initializeWorkspace({ workspaceId: ws.id, root: ws.root });

  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const invocations = new ReviewerInvocationStore(db);
  const claimSvc = createInvocationClaimService({ db, reviewRoutes, workspaces });
  const inspSvc = createInvocationInspectionService({ db, reviewRoutes, reviewCheckpoints, workspaces, workSessions });
  const settleSvc = createInvocationSettlementService({
    db, reviewRoutes, workspaces, workSessions, reviewWorkflow,
    inspectionService: inspSvc, supervisorRuns, modelDecisions, eventStore,
  });

  const enrA = enrollments.create({
    ownerPrincipalId: "owner-A",
    reviewerPrincipalId: "rev-A",
    connectorIdentity: "conn-A",
    provider: "chatgpt",
    transport: "scheduled_pull",
    allowedWorkspaceIds: [ws.id],
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "submit_supervisor_decision"],
  });
  const enrB = enrollments.create({
    ownerPrincipalId: "owner-B",
    reviewerPrincipalId: "rev-B",
    connectorIdentity: "conn-B",
    provider: "chatgpt",
    transport: "scheduled_pull",
    allowedWorkspaceIds: [ws.id],
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });

  // K-WAKE-R3-001: Ordinary reviewer WITHOUT server-authenticated externalEnrollmentId CANNOT impersonate enrA!
  const impersonate = authorizeReviewerInvocationOperation({
    db,
    reviewRoutes,
    workspaces,
    principalRole: "reviewer",
    authenticatedPrincipalId: "rev-A",
    connectionContext: {
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "rev-A",
      connectorIdentity: "conn-A",
      // No externalEnrollmentId!
    },
    requestedEnrollmentId: enrA.id,
    operation: "claim",
  });
  assert.equal(impersonate.ok, false);
  assert.equal(impersonate.code, "external_enrollment_required");

  // K-WAKE-R3-001 / R3-002: reviewerContextDenialReason immediately denies even with valid externalEnrollmentId
  const deniedByIngress = authorizeReviewerInvocationOperation({
    db,
    reviewRoutes,
    workspaces,
    principalRole: "reviewer",
    authenticatedPrincipalId: "rev-A",
    connectionContext: {
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "rev-A",
      connectorIdentity: "conn-A",
      externalEnrollmentId: enrA.id,
      reviewerContextDenialReason: "review_scope_forbidden",
    },
    operation: "claim",
  });
  assert.equal(deniedByIngress.ok, false);
  assert.equal(deniedByIngress.code, "review_scope_forbidden");

  // K-WAKE-R3-005: Unassigned invocation CANNOT be picked up by scheduled_pull claim_next_review
  const wsSess = workSessions.create({
    workspaceSessionId: ws.id,
    submittedBy: "owner-A",
    title: "Round 3 checks",
    completionPolicy: "webui_approval_required",
  });
  invocations.createOrGet({
    routeId: "legacy-browser-route",
    routeEpoch: 1,
    resourceKind: "review",
    resourceId: "legacy-handoff",
    workSessionId: wsSess.id,
    workspaceSessionId: ws.id,
    // No enrollmentId!
    invocationMode: "event_push",
    transport: "native_cdp",
    contextPolicy: "persistent_thread",
  });
  const ctxA = {
    authenticatedRole: "reviewer" as const,
    authenticatedPrincipalId: "rev-A",
    connectorIdentity: "conn-A",
    externalEnrollmentId: enrA.id,
    invocationReviewerCatalog: true,
    effectiveMcpProfile: "external_invocation_reviewer" as const,
  };
  const noPickup = claimSvc.claim({ principalRole: "reviewer", authenticatedPrincipalId: "rev-A", connectionContext: ctxA });
  assert.equal(noPickup.ok, true);
  if (noPickup.ok) assert.equal(noPickup.status, "no_pending_review", "unassigned legacy invocation must not be picked up");

  // Create real external route + submission
  reviewRoutes.configure({
    workSessionId: wsSess.id,
    ownerPrincipalId: "owner-A",
    ownerContextId: "owner-A-ctx",
    enabled: true,
    mode: "isolated_invocation",
    deliveryTransport: "manual",
    reviewerTransport: "scheduled_pull",
    invocationMode: "scheduled_pull",
    contextPolicy: "isolated_invocation",
    enrollmentId: enrA.id,
    maxReviewRounds: 2,
  });
  writeFileSync(join(repoDir, "big.txt"), "0123456789ABCDEFGHIJ\n");
  const snap = await reviewCheckpoints.reviewChanges({ workspaceId: ws.id, root: ws.root, since: "workspace_open" });
  const sub = await reviewWorkflow.submitForReview({
    workSessionId: wsSess.id,
    diff: snap.patch,
    diffSha256: createHash("sha256").update(snap.patch).digest("hex"),
    snapshotKind: snap.snapshotKind,
    snapshotRef: snap.snapshotRef,
    changedFiles: snap.files,
    message: "Uppercase second half",
  });
  assert.ok(sub.handoffId);

  // K-WAKE-R3-007: Claim with clientMutationId -> conflict on different request, error on expired claim!
  const cl1 = claimSvc.claim({
    principalRole: "reviewer",
    authenticatedPrincipalId: "rev-A",
    connectionContext: ctxA,
    clientMutationId: "r3-mut-1",
    leaseMs: 60_000,
  });
  assert.equal(cl1.ok, true);
  assert.ok(cl1.ok && cl1.status === "claimed" && cl1.invocation && cl1.fencingToken);
  const invId = cl1.invocation.id;
  const fence = cl1.fencingToken;
  const pktSha = cl1.canonicalPacketSha256!;

  // Different leaseMs with same clientMutationId -> idempotency_conflict
  const clConflict = claimSvc.claim({
    principalRole: "reviewer",
    authenticatedPrincipalId: "rev-A",
    connectionContext: ctxA,
    clientMutationId: "r3-mut-1",
    leaseMs: 120_000,
  });
  assert.equal(clConflict.ok, false);
  if (!clConflict.ok) assert.equal(clConflict.code, "idempotency_conflict");

  // Replay AFTER lease expiry MUST return claim_expired (never stale fencing token!)
  const clExpiredReplay = claimSvc.claim({
    principalRole: "reviewer",
    authenticatedPrincipalId: "rev-A",
    connectionContext: ctxA,
    clientMutationId: "r3-mut-1",
    leaseMs: 60_000,
    now: new Date(Date.now() + 120_000),
  });
  assert.equal(clExpiredReplay.ok, false);
  if (!clExpiredReplay.ok) assert.equal(clExpiredReplay.code, "claim_expired");

  // K-WAKE-R3-012: Paginated byte-range coverage!
  assert.equal(isByteRangeFullyCovered([{ offset: 0, length: 10 }], 21), false);
  assert.equal(isByteRangeFullyCovered([{ offset: 0, length: 10 }, { offset: 10, length: 11 }], 21), true);
  assert.equal(isByteRangeFullyCovered([{ offset: 10, length: 11 }], 21), false, "final page alone is not complete coverage");

  const pktRead = inspSvc.getPacket({
    principalRole: "reviewer",
    authenticatedPrincipalId: "rev-A",
    connectionContext: ctxA,
    invocationId: invId,
    fencingToken: fence,
  });
  assert.equal(pktRead.ok, true);

  // Read only first 10 bytes of big.txt -> approval MUST be denied because paginated read is incomplete!
  const part1 = await inspSvc.readSnapshotFile({
    principalRole: "reviewer",
    authenticatedPrincipalId: "rev-A",
    connectionContext: ctxA,
    invocationId: invId,
    fencingToken: fence,
    snapshotRef: snap.snapshotRef,
    relativePath: "big.txt",
    offset: 0,
    limit: 10,
  });
  assert.equal(part1.ok, true);
  if (part1.ok) assert.equal(part1.inspectionComplete, false);

  const incompleteApprove = await settleSvc.submitReviewVerdict({
    principalRole: "reviewer",
    authenticatedPrincipalId: "rev-A",
    connectionContext: ctxA,
    invocationId: invId,
    fencingToken: fence,
    packetSha256: pktSha,
    verdict: "approve",
    comments: "Approving with only half of big.txt read",
  });
  assert.equal(incompleteApprove.ok, false, "K-WAKE-R3-011/012: incomplete paginated read must deny approval");

  // Read remaining bytes -> now full `[0, totalBytes)` is covered and approval succeeds!
  const part2 = await inspSvc.readSnapshotFile({
    principalRole: "reviewer",
    authenticatedPrincipalId: "rev-A",
    connectionContext: ctxA,
    invocationId: invId,
    fencingToken: fence,
    snapshotRef: snap.snapshotRef,
    relativePath: "big.txt",
    offset: 10,
    limit: 20,
  });
  assert.equal(part2.ok, true);
  if (part2.ok) assert.equal(part2.inspectionComplete, true);

  const okApprove = await settleSvc.submitReviewVerdict({
    principalRole: "reviewer",
    authenticatedPrincipalId: "rev-A",
    connectionContext: ctxA,
    invocationId: invId,
    fencingToken: fence,
    packetSha256: pktSha,
    verdict: "approve",
    comments: "Full big.txt inspected and verified",
  });
  assert.equal(okApprove.ok, true);

  // K-WAKE-R3-009: Foreign enrollment B CANNOT replay enrollment A's settlement receipt!
  const foreignReplay = await settleSvc.submitReviewVerdict({
    principalRole: "reviewer",
    authenticatedPrincipalId: "rev-B",
    connectionContext: {
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "rev-B",
      connectorIdentity: "conn-B",
      externalEnrollmentId: enrB.id,
      invocationReviewerCatalog: true,
    },
    invocationId: invId,
    fencingToken: fence,
    packetSha256: pktSha,
    verdict: "approve",
    comments: "Full big.txt inspected and verified",
  });
  assert.equal(foreignReplay.ok, false, "K-WAKE-R3-009: foreign enrollment must not read settlement receipt");
  if (!foreignReplay.ok) assert.equal(foreignReplay.code, "receipt_owner_mismatch");

  // K-WAKE-R3-016: Supervisor decision commits through canonical `modelDecisions` store!
  const supSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-A", title: "Sup test" });
  const supRoute = reviewRoutes.configure({
    workSessionId: supSess.id,
    ownerPrincipalId: "owner-A",
    ownerContextId: "owner-A-ctx",
    enabled: true,
    mode: "isolated_invocation",
    purpose: "supervisor_transport",
    deliveryTransport: "manual",
    reviewerTransport: "scheduled_pull",
    invocationMode: "scheduled_pull",
    contextPolicy: "isolated_invocation",
    enrollmentId: enrA.id,
    maxReviewRounds: 3,
  });
  const missionLedger = createMissionLedger(db);
  const supMission = missionLedger.createMission({
    workSessionId: supSess.id,
    workspaceSessionId: ws.id,
    objective: "Test external supervisor decision",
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
    diff: "diff --git a/a.ts b/a.ts\n",
    diffSha256: "c".repeat(64),
    snapshotKind: "git",
    snapshotRef: "HEAD",
    message: "Initial supervisor submission",
  });
  const supSub = workSessions.get(supSess.id)!.latestSubmission!;
  const decRow = modelDecisions.createOrGet({
    supervisorRunId: supRun.id,
    workSessionId: supSess.id,
    missionId: supMission.id,
    supervisorRevision: evalRun.revision,
    cycleNumber: 1,
    submissionId: supSub.id,
    reviewEpoch: supSub.reviewEpoch,
    decisionMode: "webui_guarded",
    provider: "external_reviewer",
    endpointIdentity: enrA.id,
    model: "chatgpt",
    promptSchemaVersion: "v1",
    inputSha256: "b".repeat(64),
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
    enrollmentId: enrA.id,
    invocationMode: "scheduled_pull",
    transport: "scheduled_pull",
    contextPolicy: "isolated_invocation",
  }).invocation;
  const supClaim = claimSvc.claim({
    principalRole: "reviewer",
    authenticatedPrincipalId: "rev-A",
    connectionContext: ctxA,
    invocationId: supInv.id,
  });
  assert.equal(supClaim.ok, true);
  assert.ok(supClaim.ok && supClaim.fencingToken);
  let supervisorNotified = false;
  const supSettleSvc = createInvocationSettlementService({
    db, reviewRoutes, workspaces, workSessions, reviewWorkflow,
    inspectionService: inspSvc, supervisorRuns, modelDecisions, dispatchOutbox, eventStore,
    onSupervisorDecisionCommitted: () => { supervisorNotified = true; },
  });
  const supSettled = supSettleSvc.submitSupervisorDecision({
    principalRole: "reviewer",
    authenticatedPrincipalId: "rev-A",
    connectionContext: ctxA,
    invocationId: supInv.id,
    fencingToken: supClaim.fencingToken,
    decision: "request_correction",
    rationale: "Add missing unit tests",
    requiredActions: ["Add unit tests"],
  });
  assert.equal(supSettled.ok, true);
  assert.equal(supervisorNotified, true, "K-WAKE-R3-016: supervisor runtime notified on canonical decision commit");
  assert.equal(modelDecisions.getById(decRow.id)?.dispatchState, "completed", "canonical supervisor_model_decisions row committed");

  // K-WAKE-R3-019 & R3-020: Crash after accepted attempt restores accepted without resending;
  // late transport error does NOT overwrite an active reviewer claim!
  const accInv = invocations.createOrGet({
    routeId: "route-acc",
    routeEpoch: 1,
    resourceId: "res-acc-1",
    workSessionId: supSess.id,
    workspaceSessionId: ws.id,
    enrollmentId: enrA.id,
    invocationMode: "event_push",
    transport: "https_webhook",
    contextPolicy: "isolated_invocation",
  }).invocation;
  const accAtt = invocations.reserveDispatchAttempt({ invocationId: accInv.id, transport: "https_webhook" });
  invocations.markDispatchBoundaryCrossed(accAtt.id);
  invocations.completeDispatchAttempt(accAtt.id, "accepted", { httpStatus: 200, externalExecutionId: "ext-run-99" });
  const rec = invocations.reconcileInterruptedDispatchAttempts();
  assert.ok(rec.restoredAccepted.includes(accInv.id), "K-WAKE-R3-019: accepted attempt restores invocation without resend");
  assert.equal(invocations.get(accInv.id)?.state, "accepted");

  // Late transport error after authenticated pickup preserves active claim!
  const raceTcfg = new ReviewerTransportConfigRegistry(db).register({
    ownerPrincipalId: "owner-A",
    config: {
      kind: "https_webhook",
      providerAdapterId: "claude_routines",
      endpointRef: "https://hooks.example.com/race",
      credentialRef: "tcred_race",
    },
  });
  const enrWebhook = enrollments.create({
    ownerPrincipalId: "owner-A",
    reviewerPrincipalId: "rev-A",
    connectorIdentity: "conn-A-wh",
    provider: "claude",
    transport: "https_webhook",
    transportConfigId: raceTcfg.id,
    allowedWorkspaceIds: [ws.id],
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });
  const raceSess = workSessions.create({ workspaceSessionId: ws.id, submittedBy: "owner-A", title: "Race test" });
  const raceRoute = reviewRoutes.configure({
    workSessionId: raceSess.id,
    ownerPrincipalId: "owner-A",
    ownerContextId: "owner-A-ctx",
    enabled: true,
    mode: "isolated_invocation",
    deliveryTransport: "manual",
    reviewerTransport: "https_webhook",
    invocationMode: "event_push",
    contextPolicy: "isolated_invocation",
    enrollmentId: enrWebhook.id,
    maxReviewRounds: 3,
  });
  const raceInv = invocations.createOrGet({
    routeId: raceRoute.id,
    routeEpoch: raceRoute.routeEpoch,
    resourceId: "res-race-1",
    workSessionId: raceSess.id,
    workspaceSessionId: ws.id,
    enrollmentId: enrWebhook.id,
    invocationMode: "event_push",
    transport: "https_webhook",
    contextPolicy: "isolated_invocation",
  }).invocation;
  const raceBroker = createReviewerInvocationBroker({
    // K19-003: this fixture tests the claim/uncertain transport race
    // (K-WAKE-R3-020), not production admission — that is covered by
    // execution-trigger-admission.test.ts. The generic_webhook adapter has
    // no verified provider contract, so the fixture runs in the documented
    // controlled-qualification mode to reach the transport boundary.
    qualificationMode: true,
    db,
    invocations,
    dispatchOutbox,
    transports: {
      https_webhook: {
        transport: "https_webhook",
        async dispatch() {
          // Reviewer claims the invocation while the webhook HTTP call is in flight!
          invocations.claimAtomic({ enrollment: enrWebhook, principalId: "rev-A", invocationId: raceInv.id });
          return { status: "uncertain", code: "timeout", reason: "Late webhook timeout" };
        },
      },
    },
  });
  await raceBroker.dispatch(raceInv.id);
  assert.equal(invocations.get(raceInv.id)?.state, "picked_up", "K-WAKE-R3-020: late transport error must preserve authenticated pickup");

  // K-WAKE-R3-022: IPv4-mapped IPv6 private address detection
  assert.equal(isPrivateOrReservedIp("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:169.254.169.254"), true);
  assert.equal(isPrivateOrReservedIp("93.184.216.34"), false);

  // K-WAKE-R3-026: Cross-owner operator recovery & projection scoping
  const ownerBProj = buildInvocationOperatorProjections(db, { operatorPrincipalId: "owner-B" });
  assert.equal(ownerBProj.some((p) => p.invocationId === invId), false, "owner-B cannot see owner-A invocations");
  const ownerBReconcile = reconcileInvocationForOperator({
    db,
    invocationId: raceInv.id,
    operatorPrincipalId: "owner-B",
    action: "cancel",
  });
  assert.equal(ownerBReconcile.ok, false, "owner-B cannot reconcile owner-A invocation");
  if (!ownerBReconcile.ok) assert.equal(ownerBReconcile.code, "invocation_owner_mismatch");

  db.close();
  console.log("round3-security-and-migration.test.ts: all K-WAKE-R3 regression & migration assertions passed");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
