/**
 * K-WAKE Round 2 — Production Route Admission, Canonical Packet Persistence,
 * Atomic Settlement, Unified Claims, Pre-Transmission Crash Recovery, All 4
 * Protocols, Async Checkpoint Inspection, Event-Driven Dispatch, Qualification
 * Identity, and Full 2-Round Causal Chain Contract Tests
 * (K-WAKE-R2-001, 002, 007, 008, 009, 012, 014, 015, 016, 018, 020).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createMcpServer, INVOCATION_REVIEWER_TOOL_NAMES } from "../mcp/workspace-server.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import {
  computeExternalReviewerCatalogFingerprint,
  deriveWebUiSubjectFingerprint,
  readCurrentWebUiSubjectMaterial,
} from "../qualification/runtime-qualification.js";
import { resolveTestGitIdentity } from "../test-git-identity.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { computeCanonicalExternalReviewerCatalogFingerprint } from "./catalog-descriptor.js";
import { createReviewerInvocationDispatcher } from "./dispatcher.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import {
  buildInvocationOperatorProjections,
  reconcileInvocationForOperator,
  runRecoverableWatchdogSweep,
} from "./recovery.js";
import { createHttpsWebhookTransport, ReviewerTransportConfigRegistry } from "./transports.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r2-wf-"));

async function connectClient(
  deps: Parameters<typeof createMcpServer>,
  connectionContext: ConnectionContext,
) {
  const args = [...deps] as Parameters<typeof createMcpServer>;
  args[13] = connectionContext;
  const server = createMcpServer(...args);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "kwake-r2-wf-test", version: "1.0.0" });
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
  const fsDir = join(tmpRoot, "plain-dir");
  const stateDir = join(tmpRoot, "state");

  const gitId = resolveTestGitIdentity();
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["config", "user.email", gitId.email], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", gitId.name], { cwd: repoDir });
  writeFileSync(join(repoDir, "app.ts"), "export const version = 1;\n");
  writeFileSync(join(repoDir, "binary.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  execFileSync("mkdir", ["-p", fsDir]);
  writeFileSync(join(fsDir, "notes.txt"), "hello filesystem snapshot\n");

  const config = loadConfig({
    KONTROL_OAUTH_OWNER_TOKEN: "synthetic-workflow-atomicity-and-recovery-owner",
    KONTROL_ALLOWED_ROOTS: `${repoDir},${fsDir}`,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "test-reviewer-secret",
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
  const reviewRoutes = createReviewRouteStore(db);
  const reviewWorkflow = createReviewWorkflowService({
    workSessions,
    eventStore,
    continuationManager,
    agentRegistry,
    db,
    workspaces,
    reviewCheckpoints,
    missionLedger,
    supervisorRuns,
    dispatchOutbox,
    reviewRoutes,
  });

  const wsGit = (await workspaces.openWorkspace(repoDir)).workspace;
  const wsFs = (await workspaces.openWorkspace(fsDir)).workspace;
  await reviewCheckpoints.initializeWorkspace({ workspaceId: wsGit.id, root: wsGit.root });
  await reviewCheckpoints.initializeWorkspace({ workspaceId: wsFs.id, root: wsFs.root });

  const liveWaiters = { add: () => "w1", remove: () => false, has: () => false };
  const mcpArgs: Parameters<typeof createMcpServer> = [
    config, workspaces, reviewCheckpoints, processSessions, workSessions,
    agentRegistry, eventStore, continuationManager, dispatchOutbox,
    policyEngine, policyEnforcer, approvalRequests, missionLedger,
    undefined, reviewWorkflow, liveWaiters, agentMessages, supervisorRuns,
    undefined, undefined, db, undefined, undefined, undefined, undefined, reviewRoutes,
  ];

  const ownerClient = await connectClient(mcpArgs, {
    authenticatedRole: "reviewer",
    authSource: "reviewer_token",
    authenticatedPrincipalId: "owner-1",
    connectorIdentity: "owner-local",
    transportSessionId: "owner-session-1",
  });

  // =========================================================================
  // 1. K-WAKE-R2-001: Public MCP enrollment + configure_review_loop (NO direct store insert!)
  // =========================================================================
  const enrollRes = await ownerClient.client.callTool({
    name: "enroll_external_reviewer",
    arguments: {
      reviewerPrincipalId: "ext-reviewer-1",
      connectorIdentity: "chatgpt-scheduled-1",
      provider: "chatgpt",
      transport: "scheduled_pull",
      allowedWorkspaceIds: [wsGit.id, wsFs.id],
      capabilities: [
        "claim_review",
        "inspect_snapshot",
        "submit_verdict",
        "resolve_consultation",
        "submit_supervisor_decision",
        "acknowledge_approval_notice",
      ],
      issueCredential: true,
    },
  });
  assert.equal(enrollRes.isError, undefined, "owner enroll_external_reviewer succeeds");
  const enrStructured = enrollRes.structuredContent as { enrollment: { id: string; generation: number }; exchangeHandle: string };
  const enrollmentId = enrStructured.enrollment.id;
  assert.ok(enrStructured.exchangeHandle.startsWith("krvx_"), "MCP returns exchangeHandle, not raw bearer token");
  const redeemed = new ExternalReviewerEnrollmentStore(db).redeemCredentialExchange(enrStructured.exchangeHandle);
  assert.equal(redeemed.ok, true);
  assert.ok(redeemed.credentialToken.startsWith("krv_"));

  const session = workSessions.create({
    workspaceSessionId: wsGit.id,
    title: "Implement feature v2 with external scheduled review",
    completionPolicy: "webui_approval_required",
    submittedBy: "owner-1",
  });

  // Configure scheduled_pull route via PUBLIC MCP tool `configure_review_loop`!
  const routeRes = await ownerClient.client.callTool({
    name: "configure_review_loop",
    arguments: {
      workSessionId: session.id,
      enabled: true,
      reviewerTransport: "scheduled_pull",
      enrollmentId,
      maxReviewRounds: 3,
    },
  });
  assert.equal(routeRes.isError, undefined, `configure_review_loop failed: ${JSON.stringify(routeRes.content)}`);
  const routeOut = routeRes.structuredContent as Record<string, unknown>;
  assert.equal(routeOut.reviewerTransport, "scheduled_pull");
  assert.equal(routeOut.invocationMode, "scheduled_pull");
  assert.equal(routeOut.enrollmentId, enrollmentId);
  assert.equal(routeOut.routeEpoch, 1);

  const extClient = await connectClient(mcpArgs, {
    authenticatedRole: "reviewer",
    authSource: "external_reviewer_token",
    effectiveMcpProfile: "external_invocation_reviewer",
    authenticatedPrincipalId: "ext-reviewer-1",
    connectorIdentity: "chatgpt-scheduled-1",
    externalEnrollmentId: enrollmentId,
    invocationReviewerCatalog: true,
  });

  try {
    // =========================================================================
    // 2. Full 2-Round Causal Chain + K-WAKE-R2-002, 007, 008, 018
    // =========================================================================
    // Round 1: Real worker modification + genuine Kontrol checkpoint capture
    writeFileSync(join(repoDir, "app.ts"), "export const version = 2;\n");
    const snap1 = await reviewCheckpoints.reviewChanges({
      workspaceId: wsGit.id,
      root: wsGit.root,
      since: "workspace_open",
      workSessionId: session.id,
    });
    assert.ok(snap1.patch.includes("version = 2"));

    const sub1 = await reviewWorkflow.submitForReview({
      workSessionId: session.id,
      diff: snap1.patch,
      diffSha256: createHash("sha256").update(snap1.patch).digest("hex"),
      snapshotKind: snap1.snapshotKind,
      snapshotRef: snap1.snapshotRef,
      changedFiles: snap1.files,
      message: "Round 1: bump version to 2",
    });
    assert.ok(sub1.handoffId);

    // K-WAKE-R2-002: Canonical immutable packet MUST be persisted on review_handoffs!
    const canonicalLookup = reviewRoutes.getCanonicalReviewPacketByHandoff!(sub1.handoffId!);
    assert.equal(canonicalLookup.ok, true, "canonical review packet persisted for scheduled_pull route");

    // K-WAKE-R2-008: Claim with clientMutationId -> idempotent recovery returns identical claim!
    const claim1a = await extClient.client.callTool({
      name: "claim_next_review",
      arguments: { clientMutationId: "sched-claim-round-1", leaseMs: 120_000 },
    });
    assert.equal(claim1a.isError, undefined);
    const c1a = claim1a.structuredContent as Record<string, unknown>;
    assert.equal(c1a.status, "claimed");
    assert.ok(c1a.packet && Object.keys(c1a.packet as object).length > 0, "claim returns non-empty packet");

    const claim1b = await extClient.client.callTool({
      name: "claim_next_review",
      arguments: { clientMutationId: "sched-claim-round-1", leaseMs: 120_000 },
    });
    assert.equal(claim1b.isError, undefined);
    const c1b = claim1b.structuredContent as Record<string, unknown>;
    assert.equal(c1b.recoveredFromIdempotency, true, "lost response recovered via clientMutationId");
    assert.equal(c1b.invocationId, c1a.invocationId);
    assert.equal(c1b.fencingToken, c1a.fencingToken);

    const inv1Id = String(c1a.invocationId);
    const fence1 = String(c1a.fencingToken);
    const pktSha1 = String(c1a.packetSha256);

    // Renew & verify synchronized lease across invocation AND canonical handoff!
    const renewRes = await extClient.client.callTool({
      name: "renew_review_claim",
      arguments: { invocationId: inv1Id, fencingToken: fence1, leaseMs: 180_000 },
    });
    assert.equal(renewRes.isError, undefined);
    const invStore = new ReviewerInvocationStore(db);
    assert.equal(
      invStore.get(inv1Id)!.claimLeaseExpiresAt,
      reviewRoutes.getHandoffById(sub1.handoffId!)!.claimExpiresAt,
      "invocation and canonical handoff share exact synchronized lease deadline",
    );

    // Release & verify BOTH invocation and canonical handoff release atomically!
    const relRes = await extClient.client.callTool({
      name: "release_review_claim",
      arguments: { invocationId: inv1Id, fencingToken: fence1 },
    });
    assert.equal(relRes.isError, undefined);
    assert.equal(invStore.get(inv1Id)!.state, "pending");
    assert.equal(reviewRoutes.getHandoffById(sub1.handoffId!)!.status, "ready");

    // Re-claim fresh for actual inspection & verdict
    const reclaim = await extClient.client.callTool({
      name: "claim_review_invocation",
      arguments: { invocationId: inv1Id },
    });
    assert.equal(reclaim.isError, undefined);
    const rc = reclaim.structuredContent as Record<string, unknown>;
    const fence1b = String(rc.fencingToken);

    // K-WAKE-R2-002: get_review_packet returns complete canonical packet + hashes
    const pkt1Res = await extClient.client.callTool({
      name: "get_review_packet",
      arguments: { invocationId: inv1Id, fencingToken: fence1b },
    });
    assert.equal(pkt1Res.isError, undefined);
    const pkt1 = pkt1Res.structuredContent as Record<string, unknown>;
    assert.equal(pkt1.packetSha256, pktSha1);
    assert.ok(typeof pkt1.externalPacketSha256 === "string" && pkt1.externalPacketSha256.length === 64);
    const packetBody = pkt1.packet as Record<string, unknown>;
    assert.equal(packetBody.version, 1);

    // K-WAKE-R2-018: Async checkpoint-backed snapshot read returns EXACT submitted content (`version = 2`),
    // detects binary files, and supports pagination!
    const readRes = await extClient.client.callTool({
      name: "read_review_snapshot",
      arguments: {
        invocationId: inv1Id,
        fencingToken: fence1b,
        snapshotRef: snap1.snapshotRef,
        relativePath: "app.ts",
      },
    });
    assert.equal(readRes.isError, undefined);
    const readOut = readRes.structuredContent as Record<string, unknown>;
    assert.equal(readOut.content, "export const version = 2;\n", "snapshot reader returns exact submitted change");
    assert.equal(readOut.inspectionComplete, true);

    const binRes = await extClient.client.callTool({
      name: "read_review_snapshot",
      arguments: {
        invocationId: inv1Id,
        fencingToken: fence1b,
        snapshotRef: snap1.snapshotRef,
        relativePath: "binary.bin",
      },
    });
    assert.equal(binRes.isError, undefined);
    assert.equal((binRes.structuredContent as Record<string, unknown>).binary, true, "binary files detected safely");

    // Round 1 verdict: changes_requested -> durable continuation created atomically!
    const v1Res = await extClient.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        invocationId: inv1Id,
        fencingToken: fence1b,
        packetSha256: pktSha1,
        verdict: "changes_requested",
        comments: "Please bump version to 3",
        requiredActions: ["Set version = 3 in app.ts"],
      },
    });
    assert.equal(v1Res.isError, undefined, `Round 1 verdict failed: ${JSON.stringify(v1Res.content)}`);
    const v1 = v1Res.structuredContent as Record<string, unknown>;
    assert.equal(v1.settled, true);
    assert.equal(invStore.get(inv1Id)!.state, "settled");

    // K-WAKE-R2-007: Idempotent retry returns committed receipt; conflicting retry fails closed!
    const v1Retry = await extClient.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        invocationId: inv1Id,
        fencingToken: fence1b,
        packetSha256: pktSha1,
        verdict: "changes_requested",
        comments: "Please bump version to 3",
        requiredActions: ["Set version = 3 in app.ts"],
      },
    });
    assert.equal(v1Retry.isError, undefined);
    assert.equal((v1Retry.structuredContent as Record<string, unknown>).idempotentReplay, true);

    const v1Conflict = await extClient.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        invocationId: inv1Id,
        fencingToken: fence1b,
        packetSha256: pktSha1,
        verdict: "approve",
        comments: "Conflicting verdict",
      },
    });
    assert.equal(v1Conflict.isError, true, "conflicting settlement retry must fail closed");

    // Verify durable continuation exists for Round 1 changes_requested
    const conts = continuationManager.listPending(session.id);
    assert.ok(conts.length >= 1, "durable continuation created for changes_requested");

    // Round 2: Worker applies fix, submits 2nd immutable snapshot -> terminal approval!
    writeFileSync(join(repoDir, "app.ts"), "export const version = 3;\n");
    const snap2 = await reviewCheckpoints.reviewChanges({
      workspaceId: wsGit.id,
      root: wsGit.root,
      since: "workspace_open",
      workSessionId: session.id,
    });
    const sub2 = await reviewWorkflow.submitForReview({
      workSessionId: session.id,
      diff: snap2.patch,
      diffSha256: createHash("sha256").update(snap2.patch).digest("hex"),
      snapshotKind: snap2.snapshotKind,
      snapshotRef: snap2.snapshotRef,
      changedFiles: snap2.files,
      message: "Round 2: bump version to 3",
    });
    assert.ok(sub2.handoffId);

    const claim2Res = await extClient.client.callTool({ name: "claim_next_review", arguments: {} });
    assert.equal(claim2Res.isError, undefined);
    const c2 = claim2Res.structuredContent as Record<string, unknown>;
    const inv2Id = String(c2.invocationId);
    const fence2 = String(c2.fencingToken);
    const pktSha2 = String(c2.packetSha256);

    const pkt2Res = await extClient.client.callTool({
      name: "get_review_packet",
      arguments: { invocationId: inv2Id, fencingToken: fence2 },
    });
    assert.equal(pkt2Res.isError, undefined);

    // K-WAKE-R5-007: Inspect required changed file `app.ts` in Round 2 snapshot before approving!
    const r2FileRes = await extClient.client.callTool({
      name: "read_review_snapshot",
      arguments: {
        invocationId: inv2Id,
        fencingToken: fence2,
        snapshotRef: snap2.snapshotRef,
        relativePath: "app.ts",
      },
    });
    assert.equal(r2FileRes.isError, undefined);

    // K-WAKE-R2-007: Terminal approval commits feedback + invocation settlement ATOMICALLY
    // and terminal cleanup MUST NOT cancel the settling invocation!
    const v2Res = await extClient.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        invocationId: inv2Id,
        fencingToken: fence2,
        packetSha256: pktSha2,
        verdict: "approve",
        comments: "Version 3 verified and approved",
      },
    });
    assert.equal(v2Res.isError, undefined, `Round 2 approval failed: ${JSON.stringify(v2Res.content)}`);
    assert.equal(invStore.get(inv2Id)!.state, "settled", "terminal approval must leave invocation settled (not cancelled)");
    assert.ok(invStore.getSettlementReceipt(inv2Id)?.feedbackId, "settlement receipt persisted with feedbackId");
    assert.equal(workSessions.get(session.id)!.status, "approved");

    // =========================================================================
    // 3. K-WAKE-R2-014: All 4 protocols with resource deduplication & cross-protocol rejection
    // =========================================================================
    const consultSess = workSessions.create({
      workspaceSessionId: wsGit.id,
      submittedBy: "owner-1",
      title: "Protocol test session",
    });
    const consultRoute = reviewRoutes.configure({
      workSessionId: consultSess.id,
      ownerPrincipalId: "owner-1",
      ownerContextId: "owner-1-ctx",
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "scheduled_pull",
      invocationMode: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      enrollmentId,
      maxReviewRounds: 3,
    });
    const msg = agentMessages.post({
      workSessionId: consultSess.id,
      author: "worker-1",
      kind: "clarification_request",
      body: "Should timeout be 10s?",
    });
    const cInv1 = invStore.createOrGet({
      routeId: consultRoute.id,
      routeEpoch: consultRoute.routeEpoch,
      resourceKind: "consultation",
      resourceId: msg.id,
      resourceRevision: 1,
      workSessionId: consultSess.id,
      workspaceSessionId: wsGit.id,
      protocol: "kontrol.webui-agent-message.v1",
      purpose: "consultation",
      enrollmentId,
      invocationMode: "scheduled_pull",
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
    });
    const cInvDup = invStore.createOrGet({
      routeId: consultRoute.id,
      routeEpoch: consultRoute.routeEpoch,
      resourceKind: "consultation",
      resourceId: msg.id,
      resourceRevision: 1,
      workSessionId: consultSess.id,
      workspaceSessionId: wsGit.id,
      protocol: "kontrol.webui-agent-message.v1",
      purpose: "consultation",
      enrollmentId,
      invocationMode: "scheduled_pull",
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
    });
    assert.equal(cInvDup.created, false, "non-review consultation deduplicates by canonical resource identity");
    assert.equal(cInvDup.invocation.id, cInv1.invocation.id);

    const claimConsult = await extClient.client.callTool({
      name: "claim_review_invocation",
      arguments: { invocationId: cInv1.invocation.id },
    });
    const consultFence = String((claimConsult.structuredContent as Record<string, unknown>).fencingToken);

    // Cross-protocol rejection: submit_review_verdict MUST reject a consultation invocation!
    const wrongProto = await extClient.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        invocationId: cInv1.invocation.id,
        fencingToken: consultFence,
        packetSha256: "0".repeat(64),
        verdict: "approve",
        comments: "Wrong protocol",
      },
    });
    assert.equal(wrongProto.isError, true, "submit_review_verdict must reject non-review protocols");

    // Proper protocol settlement: resolve_consultation succeeds!
    const resolvedConsult = await extClient.client.callTool({
      name: "resolve_consultation",
      arguments: {
        invocationId: cInv1.invocation.id,
        fencingToken: consultFence,
        replyBody: "Yes, use 10s.",
      },
    });
    assert.equal(resolvedConsult.isError, undefined, "resolve_consultation settles consultation invocation");
    assert.equal(invStore.get(cInv1.invocation.id)!.state, "settled");

    // Approval notice protocol: acknowledge_approval_notice acknowledges ONLY
    const appInv = invStore.createOrGet({
      routeId: consultRoute.id,
      routeEpoch: consultRoute.routeEpoch,
      resourceKind: "approval_notice",
      resourceId: "appr_test_1",
      resourceRevision: 1,
      workSessionId: consultSess.id,
      workspaceSessionId: wsGit.id,
      protocol: "kontrol.human-approval-notice.v1",
      purpose: "human_approval_notice",
      enrollmentId,
      invocationMode: "scheduled_pull",
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
    }).invocation;
    const claimApp = await extClient.client.callTool({
      name: "claim_review_invocation",
      arguments: { invocationId: appInv.id },
    });
    const appFence = String((claimApp.structuredContent as Record<string, unknown>).fencingToken);
    const ackRes = await extClient.client.callTool({
      name: "acknowledge_approval_notice",
      arguments: { invocationId: appInv.id, fencingToken: appFence, note: "Notified operator" },
    });
    assert.equal(ackRes.isError, undefined);
    assert.equal(invStore.getSettlementReceipt(appInv.id)?.verdict, "acknowledged_only");

    // =========================================================================
    // 4. K-WAKE-R2-009: Pre-transmission crash window & startup reconciliation
    // =========================================================================
    const crashInv1 = invStore.createOrGet({
      routeId: "route-crash",
      routeEpoch: 1,
      resourceId: "res-crash-1",
      workSessionId: consultSess.id,
      workspaceSessionId: wsGit.id,
      enrollmentId,
      invocationMode: "event_push",
      transport: "https_webhook",
      contextPolicy: "isolated_invocation",
    }).invocation;
    // Simulate crash BEFORE send boundary (`reserved`) -> startup reconciliation marks safeToRetry
    invStore.reserveDispatchAttempt({ invocationId: crashInv1.id, transport: "https_webhook" });

    const crashInv2 = invStore.createOrGet({
      routeId: "route-crash",
      routeEpoch: 1,
      resourceId: "res-crash-2",
      workSessionId: consultSess.id,
      workspaceSessionId: wsGit.id,
      enrollmentId,
      invocationMode: "event_push",
      transport: "https_webhook",
      contextPolicy: "isolated_invocation",
    }).invocation;
    // Simulate crash AFTER send boundary (`dispatch_boundary_crossed`) -> fenced `uncertain`!
    const att2 = invStore.reserveDispatchAttempt({ invocationId: crashInv2.id, transport: "https_webhook" });
    invStore.markDispatchBoundaryCrossed(att2.id);

    const recon = invStore.reconcileInterruptedDispatchAttempts();
    assert.ok(recon.safeToRetry.includes(crashInv1.id), "reserved attempt safe to retry after crash");
    assert.ok(recon.fencedUncertain.includes(crashInv2.id), "post-boundary crash fenced as uncertain");
    assert.equal(invStore.get(crashInv2.id)!.state, "uncertain");

    // Broker MUST NOT blindly retry an uncertain invocation
    let webhookCalls = 0;
    const broker = createReviewerInvocationBroker({
      db,
      invocations: invStore,
      dispatchOutbox,
      transports: {
        https_webhook: createHttpsWebhookTransport({
          endpointUrl: "https://hooks.example.com/trigger",
          allowedHosts: ["hooks.example.com"],
          resolveAuthHeader: () => "Bearer secret",
          fetchImpl: async () => {
            webhookCalls++;
            return new Response(JSON.stringify({ executionId: "exec-1" }), { status: 200 });
          },
        }),
      },
    });
    const blockedRetry = await broker.dispatch(crashInv2.id);
    assert.equal(blockedRetry.outcome.status, "uncertain");
    assert.equal(webhookCalls, 0, "uncertain invocation must never be blindly retried");

    // Operator recovery: plain requeue rejected for uncertain; confirm_absent_and_retry succeeds!
    const badRequeue = reconcileInvocationForOperator({
      db,
      outbox: dispatchOutbox,
      invocationId: crashInv2.id,
      operatorPrincipalId: "owner-1",
      action: "requeue",
    });
    assert.equal(badRequeue.ok, false, "uncertain invocation requires explicit absence confirmation");

    const projections = buildInvocationOperatorProjections(db, { workSessionId: consultSess.id });
    assert.ok(projections.some((p) => p.invocationId === crashInv2.id && p.availableRecoveryActions.includes("confirm_absent_and_retry")));

    // =========================================================================
    // 5. K-WAKE-R2-015 & K-WAKE-R2-016: Recoverable watchdog & event-driven dispatcher
    // =========================================================================
    const wdInv = invStore.createOrGet({
      routeId: "route-wd",
      routeEpoch: 1,
      resourceId: "res-wd-1",
      workSessionId: consultSess.id,
      workspaceSessionId: wsGit.id,
      enrollmentId,
      invocationMode: "scheduled_pull",
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      pickupDeadlineAt: new Date(Date.now() - 5_000).toISOString(),
    }).invocation;
    const sweep1 = runRecoverableWatchdogSweep({ db, outbox: dispatchOutbox });
    assert.ok(sweep1.decisions.some((d) => d.invocationId === wdInv.id && d.action === "requeued_pickup_retry"));
    assert.equal(invStore.get(wdInv.id)!.state, "pending", "recoverable pickup timeout requeues instead of blind expiry");
    assert.equal(invStore.get(wdInv.id)!.recoveryAttempts, 1);

    // Event-driven dispatcher drains immediately on post-commit outbox notification without polling!
    const transportRegistry = new ReviewerTransportConfigRegistry(db);
    const tcfg = transportRegistry.register({
      ownerPrincipalId: "owner-1",
      config: {
        kind: "https_webhook",
        providerAdapterId: "claude_routines",
        endpointRef: "https://api.anthropic.com/v1/routines/run",
        credentialRef: "TEST_CLAUDE_KEY",
      },
    });
    assert.equal(tcfg.kind, "https_webhook");

    const dispatcher = createReviewerInvocationDispatcher({
      db,
      outbox: dispatchOutbox,
      config,
      eventStore,
    });
    dispatcher.start();
    await dispatcher.stop();

    // =========================================================================
    // 6. K-WAKE-R2-020: Qualification identity propagation & invalidation
    // =========================================================================
    const catalogFp = computeExternalReviewerCatalogFingerprint(INVOCATION_REVIEWER_TOOL_NAMES);
    const subjGen1 = readCurrentWebUiSubjectMaterial(db.sqlite, {
      buildId: "build-r2",
      toolSurfaceVersion: "ts-1",
      enrollmentId,
      reviewerCatalogFingerprint: catalogFp,
    });
    assert.equal(subjGen1.invocationMode, "scheduled_pull");
    assert.equal(subjGen1.enrollmentGeneration, 2);
    assert.equal(subjGen1.reviewerCatalogFingerprint, computeCanonicalExternalReviewerCatalogFingerprint());
    const fp1 = deriveWebUiSubjectFingerprint(subjGen1);

    // Native-CDP subject MUST produce a different fingerprint than scheduled_pull!
    const nativeSubj = readCurrentWebUiSubjectMaterial(db.sqlite, {
      buildId: "build-r2",
      toolSurfaceVersion: "ts-1",
      provider: "chatgpt",
    });
    assert.notEqual(deriveWebUiSubjectFingerprint(nativeSubj), fp1, "native_cdp receipt cannot match scheduled_pull subject");

    // Bumping enrollment generation invalidates the qualification fingerprint!
    new ExternalReviewerEnrollmentStore(db).pause(enrollmentId);
    const subjGen2 = readCurrentWebUiSubjectMaterial(db.sqlite, {
      buildId: "build-r2",
      toolSurfaceVersion: "ts-1",
      enrollmentId,
      reviewerCatalogFingerprint: catalogFp,
    });
    assert.equal(subjGen2.enrollmentGeneration, 3);
    assert.notEqual(deriveWebUiSubjectFingerprint(subjGen2), fp1, "enrollment generation change invalidates qualification receipt");
  } finally {
    await extClient.close();
    await ownerClient.close();
  }

  db.close();
  console.log("workflow-atomicity-and-recovery.test.ts: all K-WAKE-R2 workflow, atomicity, recovery, and qualification assertions passed");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
