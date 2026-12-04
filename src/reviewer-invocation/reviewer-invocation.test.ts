/**
 * Mandatory K-WAKE-017 regression suite for external reviewer enrollments,
 * transport-independent invocation broker, 6-stage lifecycle, snapshot-backed
 * inspection, MCP Events protocol, and security/recovery invariants.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createEventStore } from "../event-log.js";
import { createContinuationManager } from "../continuation.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { registerInvocationReviewerTools } from "../bridge/invocation-reviewer-tools.js";
import { INVOCATION_REVIEWER_TOOL_NAMES } from "../mcp/workspace-server.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { ReviewerTransportConfigRegistry } from "./transports.js";
import {
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
  buildMetadataOnlyEventPayload,
  signEventWebhookPayload,
} from "./event-subscriptions.js";
import {
  createEmailRelayTransport,
  createHttpsWebhookTransport,
  createMcpEventsTransport,
  createScheduledPullTransport,
} from "./transports.js";
import { maybeHandleMcpEventsRpc } from "../server/mcp-events-handler.js";
import { resolveTestGitIdentity } from "../test-git-identity.js";
import { deriveWebUiSubjectFingerprint } from "../qualification/runtime-qualification.js";
import { resolveReviewerAuthority } from "../mcp/reviewer-authority.js";
import { createReviewerInvocationDispatcher } from "./dispatcher.js";
import { MCP_REVIEWER_EVENT_CATALOG } from "./event-subscriptions.js";

const dir = mkdtempSync(join(tmpdir(), "kontrol-wake-test-"));
const stateDir = join(dir, "state");
const repoDir = join(dir, "repo");
mkdirSync(stateDir, { recursive: true });
mkdirSync(repoDir, { recursive: true });

const gitId = resolveTestGitIdentity();
const git = (...args: string[]) => execFileSync("git", args, {
  cwd: repoDir,
  encoding: "utf8",
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: gitId.name,
    GIT_AUTHOR_EMAIL: gitId.email,
    GIT_COMMITTER_NAME: gitId.name,
    GIT_COMMITTER_EMAIL: gitId.email,
  },
});

git("init", "-b", "main");
writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n");
writeFileSync(join(repoDir, ".env"), "SECRET_TOKEN=super-secret-value\n");
git("add", "app.ts", ".env");
git("commit", "-m", "init");

const db = openDatabase(stateDir);
try {
  const workspaceStore = new SqliteWorkspaceStore(db);
  const workSessions = createWorkSessionManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const eventStore = createEventStore(db);
  const continuationManager = createContinuationManager(db);
  const dispatchOutbox = createDispatchOutbox(db);
  const reviewRoutes = createReviewRouteStore(db);
  const reviewCheckpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(stateDir, "snapshots") });
  const wsA = workspaceStore.createSession({ id: "ws-allowed", root: repoDir });
  const wsB = workspaceStore.createSession({ id: "ws-foreign", root: repoDir });

  const workspaces = {
    getWorkspace: (id: string) => {
      if (id === wsA.id) return { id: wsA.id, root: repoDir, mode: "checkout" as const };
      if (id === wsB.id) return { id: wsB.id, root: repoDir, mode: "checkout" as const };
      throw new Error(`Unknown workspace: ${id}`);
    },
  } as never;

  const reviewWorkflow = createReviewWorkflowService({
    workSessions,
    eventStore,
    agentRegistry,
    continuationManager,
    db,
    workspaces,
    reviewCheckpoints,
    dispatchOutbox,
    reviewRoutes,
  });

  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const invocations = new ReviewerInvocationStore(db);
  const secrets = new SubscriptionSecretStore(stateDir);
  const subscriptions = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
    allowedCallbackHosts: ["127.0.0.1", "hooks.example.com"],
    allowLoopbackHttp: true,
    verifyCallback: async () => true,
  });

  // Create enrollment scoped strictly to ws-allowed
  const enrollment = enrollments.create({
    ownerPrincipalId: "owner-1",
    reviewerPrincipalId: "reviewer-scheduled-1",
    connectorIdentity: "chatgpt-scheduled",
    provider: "chatgpt",
    transport: "scheduled_pull",
    allowedWorkspaceIds: [wsA.id],
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });

  // Create work session + route with isolated_invocation & scheduled_pull
  const session = workSessions.create({
    workspaceSessionId: wsA.id,
    submittedBy: "owner-1",
    completionPolicy: "webui_approval_required",
  });
  const route = reviewRoutes.configure({
    workSessionId: session.id,
    ownerPrincipalId: "owner-1",
    ownerContextId: "owner-ctx-1",
    enabled: true,
    mode: "isolated_invocation",
    maxReviewRounds: 2,
    deliveryTransport: "manual",
    reviewerTransport: "scheduled_pull",
    invocationMode: "scheduled_pull",
    contextPolicy: "isolated_invocation",
    enrollmentId: enrollment.id,
  });

  // Worker submits round 1
  writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n");
  const commit1 = git("rev-parse", "HEAD").trim();
  const sub1 = await reviewWorkflow.submitForReview({
    workSessionId: session.id,
    message: "Round 1 change",
    diff: "--- a/app.ts\n+++ b/app.ts\n-export const v = 1;\n+export const v = 2;\n",
    snapshotKind: "git",
    snapshotRef: commit1,
    files: 1,
    additions: 1,
    removals: 1,
  });
  assert.ok(sub1.submissionId);
  const sessionInvs = invocations.listByWorkSession(session.id);
  assert.equal(sessionInvs.length, 1, "submission-service enqueues one transport-neutral invocation");
  const inv1 = sessionInvs[0]!;
  assert.equal(inv1.state, "pending");
  assert.equal(inv1.dispatchedAt, undefined, "scheduled_pull must not fabricate dispatchedAt");
  assert.equal(inv1.acceptedAt, undefined, "scheduled_pull must not fabricate acceptedAt");

  // ── 1. Duplicate webhook / trigger delivery -> one logical review ──
  const broker = createReviewerInvocationBroker({
    invocations,
    dispatchOutbox,
    transports: {
      scheduled_pull: createScheduledPullTransport(),
      email_relay: createEmailRelayTransport({
        sendEmail: async () => ({ deliveryId: "mail-1" }),
      }),
    },
  });
  const dup = broker.enqueue({
    routeId: route.id,
    routeEpoch: route.routeEpoch,
    handoffId: inv1.handoffId,
    workSessionId: session.id,
    workspaceSessionId: wsA.id,
    submissionId: sub1.submissionId,
    reviewEpoch: sub1.reviewEpoch,
    packetSha256: inv1.packetSha256,
    transport: "scheduled_pull",
    contextPolicy: "isolated_invocation",
    enrollmentId: enrollment.id,
  });
  assert.equal(dup.created, false);
  assert.equal(dup.invocation.id, inv1.id, "duplicate trigger returns existing logical invocation");

  // ── 2. Concurrent scheduled and event pickup -> one active claim ──
  const claimA = invocations.claimAtomic({ enrollment, principalId: "reviewer-scheduled-1", leaseMs: 60_000 });
  const claimB = invocations.claimAtomic({ enrollment, principalId: "reviewer-scheduled-1", invocationId: inv1.id, leaseMs: 60_000 });
  assert.equal(claimA.claimed, true);
  assert.equal(claimB.claimed, false);
  assert.equal(claimB.reason, "already_claimed");
  assert.equal(claimA.invocation.state, "picked_up");
  assert.ok(claimA.invocation.pickedUpAt);

  // Release claim so we can exercise MCP tools cleanly
  const released = invocations.releaseClaim(inv1.id, claimA.fencingToken);
  assert.equal(released?.state, "pending");

  // Helper to mount invocation reviewer MCP tools under a given role/principal
  async function connectTools(
    role: "reviewer" | "worker",
    principalId: string,
    connectorName = "chatgpt-scheduled",
    externalEnrollmentId?: string,
  ) {
    const server = new McpServer({ name: "test-wake", version: "1.0.0" });
    registerInvocationReviewerTools(server, {
      db,
      workspaces,
      workSessions,
      reviewCheckpoints,
      agentRegistry,
      eventStore,
      continuationManager,
      reviewWorkflow,
      dispatchOutbox,
      reviewRoutes,
      knownAgents: [],
      principalRole: role,
      principalId,
      connectionContext: {
        authenticatedRole: role,
        authenticatedPrincipalId: principalId,
        connectorIdentity: connectorName,
        ...(role === "reviewer" ? {
          authSource: "external_reviewer_token",
          externalEnrollmentId: externalEnrollmentId ?? enrollment.id,
          externalEnrollmentGeneration: enrollments.get(externalEnrollmentId ?? enrollment.id)?.generation ?? 1,
        } : {}),
      } as never,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: connectorName, version: "1.0.0" });
    await client.connect(clientTransport);
    return { client, close: async () => { await client.close(); await server.close(); } };
  }

  // Verify narrow invocation catalog contains only expected tools (no shell/write/policy/dispatch)
  assert.equal(INVOCATION_REVIEWER_TOOL_NAMES.has("bash"), false);
  assert.equal(INVOCATION_REVIEWER_TOOL_NAMES.has("provide_policy_approval"), false);
  assert.equal(INVOCATION_REVIEWER_TOOL_NAMES.has("submit_to_coding_agent"), false);
  assert.equal(INVOCATION_REVIEWER_TOOL_NAMES.has("claim_next_review"), true);

  // ── 6. Worker attempts reviewer pickup -> Forbidden ──
  const workerConn = await connectTools("worker", "worker-1");
  try {
    const res = await workerConn.client.callTool({ name: "claim_next_review", arguments: { enrollmentId: enrollment.id } });
    assert.equal(res.isError, true, "worker must be forbidden from claim_next_review");
  } finally {
    await workerConn.close();
  }

  // ── 7. Foreign workspace enumeration -> Forbidden ──
  const foreignSession = workSessions.create({
    workspaceSessionId: wsB.id,
    submittedBy: "owner-1",
    completionPolicy: "webui_approval_required",
  });
  const foreignInv = invocations.createOrGet({
    routeId: "route-foreign",
    routeEpoch: 1,
    handoffId: "handoff-foreign",
    workSessionId: foreignSession.id,
    workspaceSessionId: wsB.id,
    invocationMode: "scheduled_pull",
    transport: "scheduled_pull",
    contextPolicy: "isolated_invocation",
  }).invocation;
  const revConn = await connectTools("reviewer", "reviewer-scheduled-1");
  try {
    const foreignClaim = await revConn.client.callTool({
      name: "claim_review_invocation",
      arguments: { enrollmentId: enrollment.id, invocationId: foreignInv.id },
    });
    assert.equal(foreignClaim.isError, true, "foreign workspace invocation claim must be forbidden");

    // Claim authorized review via claim_next_review
    const claimedRes = await revConn.client.callTool({
      name: "claim_next_review",
      arguments: { enrollmentId: enrollment.id, clientMutationId: "cm-1" },
    });
    assert.notEqual(claimedRes.isError, true);
    const claimedData = claimedRes.structuredContent as Record<string, unknown>;
    assert.equal(claimedData.status, "claimed");
    assert.equal(claimedData.invocationId, inv1.id);
    const fencingToken = String(claimedData.fencingToken);
    const packetSha256 = String(claimedData.packetSha256);

    // Inspect packet -> transitions to inspecting (never settled!)
    const pktRes = await revConn.client.callTool({
      name: "get_review_packet",
      arguments: { enrollmentId: enrollment.id, invocationId: inv1.id, fencingToken },
    });
    assert.notEqual(pktRes.isError, true);
    assert.equal((pktRes.structuredContent as Record<string, unknown>).state, "inspecting");
    assert.equal(invocations.get(inv1.id)?.settledAt, undefined);

    // Snapshot-backed file read: exact snapshotRef verified, protected .env omitted!
    const snapOk = await revConn.client.callTool({
      name: "read_review_snapshot",
      arguments: {
        enrollmentId: enrollment.id,
        invocationId: inv1.id,
        fencingToken,
        snapshotRef: commit1,
        relativePath: "app.ts",
      },
    });
    assert.notEqual(snapOk.isError, true);
    assert.match(String((snapOk.structuredContent as Record<string, unknown>).content), /export const v = 1/);

    const snapBadRef = await revConn.client.callTool({
      name: "read_review_snapshot",
      arguments: {
        enrollmentId: enrollment.id,
        invocationId: inv1.id,
        fencingToken,
        snapshotRef: "0".repeat(40),
        relativePath: "app.ts",
      },
    });
    assert.equal(snapBadRef.isError, true, "mismatched snapshotRef must fail closed");

    // ── 10. Protected-path omission -> no automated approval ──
    const snapProtected = await revConn.client.callTool({
      name: "read_review_snapshot",
      arguments: {
        enrollmentId: enrollment.id,
        invocationId: inv1.id,
        fencingToken,
        snapshotRef: commit1,
        relativePath: ".env",
      },
    });
    assert.notEqual(snapProtected.isError, true);
    const protData = snapProtected.structuredContent as Record<string, unknown>;
    assert.equal(protData.omitted, true);
    assert.equal(protData.inspectionComplete, false);
    assert.equal(protData.content, undefined, "protected .env secret must never be returned");

    const blockedApprove = await revConn.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        enrollmentId: enrollment.id,
        invocationId: inv1.id,
        fencingToken,
        packetSha256,
        verdict: "approve",
        comments: "LGTM",
        inspectionComplete: false,
      },
    });
    assert.equal(blockedApprove.isError, true, "automated approval with inspectionComplete=false must be rejected");

    // ── 9. Incorrect packet hash -> settlement rejected ──
    const badHash = await revConn.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        enrollmentId: enrollment.id,
        invocationId: inv1.id,
        fencingToken,
        packetSha256: "0".repeat(64),
        verdict: "changes_requested",
        comments: "Fix it",
      },
    });
    assert.equal(badHash.isError, true, "incorrect packetSha256 must reject settlement");

    // ── 18. Round 1 changes_requested -> Round 2 fresh isolated_invocation preserves mission/workSession ──
    const round1Verdict = await revConn.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        enrollmentId: enrollment.id,
        invocationId: inv1.id,
        fencingToken,
        packetSha256,
        verdict: "changes_requested",
        comments: "Please bump v to 3",
        requiredActions: ["bump v to 3"],
      },
    });
    assert.notEqual(round1Verdict.isError, true, `expected round 1 changes_requested to succeed: ${JSON.stringify(round1Verdict)}`);
    assert.equal(invocations.get(inv1.id)?.state, "settled");
    assert.ok(invocations.get(inv1.id)?.settledAt);

    // No pending review now -> returns no_pending_review immediately
    const emptyClaim = await revConn.client.callTool({
      name: "claim_next_review",
      arguments: { enrollmentId: enrollment.id },
    });
    assert.equal((emptyClaim.structuredContent as Record<string, unknown>).status, "no_pending_review");

    // Worker submits Round 2 on the SAME workSession -> new invocation created for Round 2
    const sub2 = await reviewWorkflow.submitForReview({
      workSessionId: session.id,
      message: "Round 2 change",
      diff: "--- a/app.ts\n+++ b/app.ts\n-export const v = 2;\n+export const v = 3;\n",
      snapshotKind: "git",
      snapshotRef: commit1,
      files: 1,
      additions: 1,
      removals: 1,
    });
    const round2Invs = invocations.listByWorkSession(session.id);
    assert.equal(round2Invs.length, 2, "round 2 creates a distinct isolated invocation on the same durable thread");
    const inv2 = round2Invs.find((i) => i.id !== inv1.id)!;
    assert.equal(inv2.workSessionId, session.id);
    assert.equal(inv2.submissionId, sub2.submissionId);
    assert.equal(inv2.contextPolicy, "isolated_invocation");

    // ── 3. Expired lease -> stale reviewer cannot settle ──
    const claim2 = invocations.claimAtomic({
      enrollment,
      principalId: "reviewer-scheduled-1",
      invocationId: inv2.id,
      leaseMs: 1_000,
      now: new Date(Date.now() - 10_000),
    });
    assert.equal(claim2.claimed, true);
    const expiredSettle = await revConn.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        enrollmentId: enrollment.id,
        invocationId: inv2.id,
        fencingToken: claim2.fencingToken,
        packetSha256: inv2.packetSha256!,
        verdict: "approve",
        comments: "Late verdict",
      },
    });
    assert.equal(expiredSettle.isError, true, "expired lease must reject settlement");

    // ── 4. Superseded submission & 5. Route-epoch change -> old invocation fenced ──
    const fencedCount = invocations.fenceForRouteEpoch(route.id, route.routeEpoch + 1);
    assert.equal(fencedCount, 1);
    assert.equal(invocations.get(inv2.id)?.state, "superseded");

    // ── 8. Credential/enrollment revocation during review -> subsequent access denied ──
    enrollments.revoke(enrollment.id);
    const revokedClaim = await revConn.client.callTool({
      name: "claim_next_review",
      arguments: { enrollmentId: enrollment.id },
    });
    assert.equal(revokedClaim.isError, true, "revoked enrollment must deny subsequent access");
  } finally {
    await revConn.close();
  }

  // ── 11. Human-required policy gate / approval notice -> never settled via submit_review_verdict ──
  const activeEnr2 = enrollments.create({
    ownerPrincipalId: "owner-1",
    reviewerPrincipalId: "reviewer-2",
    connectorIdentity: "claude-routine",
    provider: "claude",
    transport: "https_webhook",
    allowedWorkspaceIds: [wsA.id],
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
  });
  const activeEnrEvents = enrollments.create({
    ownerPrincipalId: "owner-1",
    reviewerPrincipalId: "reviewer-2",
    connectorIdentity: "chatgpt-events",
    provider: "chatgpt",
    transport: "mcp_events",
    allowedWorkspaceIds: [wsA.id],
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
  });
  const approvalInv = invocations.createOrGet({
    routeId: route.id,
    routeEpoch: route.routeEpoch,
    workSessionId: session.id,
    workspaceSessionId: wsA.id,
    protocol: "kontrol.human-approval-notice.v1",
    purpose: "human_approval_notice",
    enrollmentId: activeEnr2.id,
    invocationMode: "event_push",
    transport: "https_webhook",
    contextPolicy: "isolated_invocation",
  }).invocation;
  const approvalClaim = invocations.claimAtomic({ enrollment: activeEnr2, principalId: "reviewer-2", invocationId: approvalInv.id });
  assert.equal(approvalClaim.claimed, true);
  const rev2Conn = await connectTools("reviewer", "reviewer-2", "claude-routine");
  try {
    const approveNoticeAttempt = await rev2Conn.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        enrollmentId: activeEnr2.id,
        invocationId: approvalInv.id,
        fencingToken: approvalClaim.fencingToken,
        packetSha256: "a".repeat(64),
        verdict: "approve",
        comments: "auto-approve human gate",
      },
    });
    assert.equal(approveNoticeAttempt.isError, true, "human approval notices must never become autonomous grants");
  } finally {
    await rev2Conn.close();
  }
  // K18-012/013: the route-replacement admission guard treats a picked_up
  // invocation as an unresolved provider execution. The verdict was refused,
  // so release the claim — the fixture leaves no in-flight execution behind.
  invocations.releaseClaim(approvalInv.id, approvalClaim.fencingToken);

  // ── 12. Restart before dispatch & 13. Restart after ambiguous delivery & 15. Provider quota exhaustion ──
  const whTcfg = new ReviewerTransportConfigRegistry(db).register({
    ownerPrincipalId: "owner-1",
    config: {
      kind: "https_webhook",
      providerAdapterId: "claude_routines",
      endpointRef: "https://hooks.example.com/routines/fire",
      credentialRef: "tcred_wh_test",
    },
  });
  db.sqlite.prepare("update external_reviewer_enrollments set transport_config_id = ? where id = ?").run(whTcfg.id, activeEnr2.id);
  const whRoute = createReviewRouteStore(db).configure({
    workSessionId: session.id,
    ownerPrincipalId: "owner-1",
    ownerContextId: "owner-1-ctx",
    enabled: true,
    mode: "isolated_invocation",
    deliveryTransport: "manual",
    reviewerTransport: "https_webhook",
    invocationMode: "event_push",
    contextPolicy: "isolated_invocation",
    enrollmentId: activeEnr2.id,
    maxReviewRounds: 3,
  });
  const quotaInv = invocations.createOrGet({
    routeId: whRoute.id,
    routeEpoch: whRoute.routeEpoch,
    resourceId: "res-quota",
    workSessionId: session.id,
    workspaceSessionId: wsA.id,
    enrollmentId: activeEnr2.id,
    invocationMode: "event_push",
    transport: "https_webhook",
    contextPolicy: "isolated_invocation",
  }).invocation;
  const quotaBroker = createReviewerInvocationBroker({
    db,
    invocations,
    dispatchOutbox,
    qualificationMode: true,
    transports: {
      https_webhook: createHttpsWebhookTransport({
        endpointUrl: "https://hooks.example.com/routines/fire",
        allowedHosts: ["hooks.example.com"],
        resolveAuthHeader: () => "Bearer test-secret",
        fetchImpl: async () => new Response("rate limited", { status: 429 }),
      }),
    },
  });
  const quotaRes = await quotaBroker.dispatch(quotaInv.id);
  assert.equal(quotaRes.invocation?.state, "blocked_quota", "HTTP 429 transitions to durable blocked_quota");

  const ambigInv = invocations.createOrGet({
    routeId: whRoute.id,
    routeEpoch: whRoute.routeEpoch,
    resourceId: "res-ambig",
    workSessionId: session.id,
    workspaceSessionId: wsA.id,
    enrollmentId: activeEnr2.id,
    invocationMode: "event_push",
    transport: "https_webhook",
    contextPolicy: "isolated_invocation",
  }).invocation;
  const ambigBroker = createReviewerInvocationBroker({
    db,
    invocations,
    dispatchOutbox,
    qualificationMode: true,
    transports: {
      https_webhook: createHttpsWebhookTransport({
        endpointUrl: "https://hooks.example.com/routines/fire",
        allowedHosts: ["hooks.example.com"],
        resolveAuthHeader: () => "Bearer test-secret",
        fetchImpl: async () => { throw new Error("socket hang up after send"); },
      }),
    },
  });
  await ambigBroker.dispatch(ambigInv.id);
  // Simulate restart: new ReviewerInvocationStore instance reads durable uncertain state
  const restartedStore = new ReviewerInvocationStore(db);
  assert.equal(restartedStore.get(ambigInv.id)?.state, "uncertain", "ambiguous delivery uncertainty survives restart");

  // ── 14. Cancel during active review -> invocation cancelled, no subsequent continuation ──
  const cancelSession = workSessions.create({
    workspaceSessionId: wsA.id,
    submittedBy: "owner-1",
    completionPolicy: "webui_approval_required",
  });
  const cancelInv = invocations.createOrGet({
    routeId: "route-cancel",
    routeEpoch: 1,
    workSessionId: cancelSession.id,
    workspaceSessionId: wsA.id,
    enrollmentId: activeEnr2.id,
    invocationMode: "scheduled_pull",
    transport: "scheduled_pull",
    contextPolicy: "isolated_invocation",
  }).invocation;
  workSessions.updateStatus(cancelSession.id, "cancelled");
  assert.equal(restartedStore.get(cancelInv.id)?.state, "cancelled", "cancelling work session atomically cancels active invocation");

  // ── 16. Watchdog expiry on unclaimed invocation ──
  const expInv = invocations.createOrGet({
    routeId: "route-exp",
    routeEpoch: 1,
    workSessionId: session.id,
    workspaceSessionId: wsA.id,
    enrollmentId: activeEnr2.id,
    invocationMode: "event_push",
    transport: "email_relay",
    contextPolicy: "isolated_invocation",
    pickupDeadlineAt: new Date(Date.now() - 1_000).toISOString(),
  }).invocation;
  const sweep = invocations.sweepExpiredWatchdogs();
  assert.ok(sweep.expiredIds.includes(expInv.id), "watchdog expires unclaimed invocation past deadline");

  // ── K-WAKE-009: MCP Events protocol (list, subscribe, signed metadata-only delivery, unsubscribe) ──
  const deliveredPayloads: Array<{ body: string; signature: string; timestamp: string; eventId: string }> = [];
  const subRes = await subscriptions.subscribe({
    principalId: "reviewer-2",
    connectorIdentity: "chatgpt-events",
    enrollmentId: activeEnrEvents.id,
    eventType: "review.requested",
    callbackUrl: "https://hooks.example.com/mcp-events",
    filter: { workspaceIds: [wsA.id] },
  });
  assert.equal(subRes.ok, true);

  // Disallowed host rejected
  const badHostSub = await subscriptions.subscribe({
    principalId: "reviewer-2",
    connectorIdentity: "chatgpt-events",
    enrollmentId: activeEnrEvents.id,
    eventType: "review.requested",
    callbackUrl: "https://evil.example.net/hook",
  });
  assert.equal(badHostSub.ok, false);

  const evSess = workSessions.create({ workspaceSessionId: wsA.id, submittedBy: "owner-1", title: "Events dispatch test" });
  const evRoute = createReviewRouteStore(db).configure({
    workSessionId: evSess.id,
    ownerPrincipalId: "owner-1",
    ownerContextId: "owner-1-ctx",
    enabled: true,
    mode: "isolated_invocation",
    deliveryTransport: "manual",
    reviewerTransport: "mcp_events",
    invocationMode: "event_push",
    contextPolicy: "isolated_invocation",
    enrollmentId: activeEnrEvents.id,
    maxReviewRounds: 3,
  });
  const eventInv = invocations.createOrGet({
    routeId: evRoute.id,
    routeEpoch: evRoute.routeEpoch,
    resourceId: "res-events",
    workSessionId: evSess.id,
    workspaceSessionId: wsA.id,
    submissionId: sub1.submissionId,
    reviewEpoch: 1,
    enrollmentId: activeEnrEvents.id,
    invocationMode: "event_push",
    transport: "mcp_events",
    contextPolicy: "isolated_invocation",
  }).invocation;
  const eventsTransport = createMcpEventsTransport({
    subscriptions,
    fetchImpl: async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      deliveredPayloads.push({
        body: String(init?.body ?? ""),
        signature: headers["x-kontrol-signature"] ?? "",
        timestamp: headers["x-kontrol-timestamp"] ?? "",
        eventId: headers["x-kontrol-event-id"] ?? "",
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  const evBroker = createReviewerInvocationBroker({
    db,
    invocations,
    dispatchOutbox,
    transports: { mcp_events: eventsTransport },
  });
  const evDispatch = await evBroker.dispatch(eventInv.id);
  assert.equal(evDispatch.invocation?.state, "accepted");
  assert.equal(evDispatch.invocation?.pickedUpAt, undefined, "HTTP 200 acceptance must NEVER set pickedUpAt");
  assert.equal(deliveredPayloads.length, 1);
  // Verify HMAC signature & metadata-only payload
  if (subRes.ok) {
    const secret = subscriptions.getSigningSecret(subRes.subscription.signingSecretRef)!;
    const expectedSig = `sha256=${signEventWebhookPayload(secret, deliveredPayloads[0]!.timestamp, deliveredPayloads[0]!.body, deliveredPayloads[0]!.eventId)}`;
    assert.equal(deliveredPayloads[0]!.signature, expectedSig);
    assert.ok(!deliveredPayloads[0]!.body.includes("SECRET_TOKEN"), "event payload must be metadata-only");
    assert.ok(!deliveredPayloads[0]!.body.includes("export const v"), "event payload must not include raw source/diff");
  }

  // Test HTTP RPC handler (`events/list`, `events/unsubscribe`)
  let capturedStatus = 0;
  let capturedBody: Record<string, unknown> = {};
  const fakeRes = {
    status(code: number) { capturedStatus = code; return this; },
    json(body: Record<string, unknown>) { capturedBody = body; return this; },
  } as never;
  const handledList = await maybeHandleMcpEventsRpc({
    deps: { db, config: { stateDir, webhooks: { enabled: true, allowedHosts: ["hooks.example.com"] } } } as never,
    req: { body: { jsonrpc: "2.0", id: 1, method: "events/list" } } as never,
    res: fakeRes,
    connectionContext: {
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "reviewer-2",
      connectorIdentity: "chatgpt-events",
      externalEnrollmentId: activeEnrEvents.id,
    } as never,
  });
  assert.equal(handledList, true);
  assert.equal(capturedStatus, 200);
  const listResult = capturedBody.result as { events: unknown[]; subscriptions: Array<Record<string, unknown>> };
  // O27/K-REV-031C: bind the count to the authoritative event catalog instead
  // of a stale literal (the catalog grew from 4 to 9 entries across k20..o28).
  assert.equal(listResult.events.length, MCP_REVIEWER_EVENT_CATALOG.length);
  assert.ok((listResult.events as Array<{ eventType?: string }>).every((entry) => typeof entry.eventType === "string"),
    "every catalog entry carries its eventType");
  assert.equal(listResult.subscriptions.length, 1);
  assert.equal(listResult.subscriptions[0]?.signingSecretRef, undefined, "signingSecretRef never exposed in events/list");

  // Idempotent unsubscribe
  if (subRes.ok) {
    const unsub1 = subscriptions.unsubscribe({ subscriptionId: subRes.subscription.id, principalId: "reviewer-2", connectorIdentity: "chatgpt-events" });
    const unsub2 = subscriptions.unsubscribe({ subscriptionId: subRes.subscription.id, principalId: "reviewer-2", connectorIdentity: "chatgpt-events" });
    assert.equal(unsub1.ok, true);
    assert.equal(unsub2.ok, true);
    if (unsub2.ok) assert.equal(unsub2.alreadyRevoked, true);
  }

  // ── K-WAKE-017: Qualification subject includes invocationMode / enrollmentGeneration / reviewerCatalogFingerprint ──
  const fpA = deriveWebUiSubjectFingerprint({
    buildId: "b1",
    toolSurfaceVersion: "1.0.4",
    provider: "chatgpt",
    invocationMode: "scheduled_pull",
    enrollmentGeneration: 1,
    reviewerCatalogFingerprint: "cat-1",
  });
  const fpB = deriveWebUiSubjectFingerprint({
    buildId: "b1",
    toolSurfaceVersion: "1.0.4",
    provider: "chatgpt",
    invocationMode: "event_push",
    enrollmentGeneration: 1,
    reviewerCatalogFingerprint: "cat-1",
  });
  assert.notEqual(fpA, fpB, "different invocation modes must partition qualification subjects");

  // ── K-WAKE-001: resolveReviewerAuthority recognizes external_enrollment without global recovery ──
  const extAuth = resolveReviewerAuthority({
    principalRole: "reviewer",
    connectionContext: {
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "reviewer-2",
      externalEnrollmentId: activeEnr2.id,
    },
  });
  assert.equal(extAuth.kind, "external_enrollment");
  if (extAuth.kind === "external_enrollment") {
    assert.equal(extAuth.enrollmentId, activeEnr2.id);
    assert.equal(extAuth.ownerContextId, `enrollment:${activeEnr2.id}`);
  }

  // ── K-WAKE-004: Outbox dispatcher drains reviewer.invocation.ready end-to-end ──
  const outboxTcfg = new ReviewerTransportConfigRegistry(db).register({
    ownerPrincipalId: "owner-1",
    config: {
      kind: "https_webhook",
      providerAdapterId: "claude_routines",
      endpointRef: "https://hooks.example.com/trigger",
      credentialRef: "tcred_outbox_drain",
    },
  });
  db.sqlite.prepare("update external_reviewer_enrollments set transport_config_id = ? where id = ?").run(outboxTcfg.id, activeEnr2.id);
  const outboxRoute = createReviewRouteStore(db).configure({
    workSessionId: session.id,
    ownerPrincipalId: "owner-1",
    ownerContextId: "owner-1-ctx",
    enabled: true,
    mode: "isolated_invocation",
    deliveryTransport: "manual",
    reviewerTransport: "https_webhook",
    invocationMode: "event_push",
    contextPolicy: "isolated_invocation",
    enrollmentId: activeEnr2.id,
    maxReviewRounds: 3,
  });
  const outboxBroker = createReviewerInvocationBroker({
    db,
    invocations,
    dispatchOutbox,
  });
  const outboxEnqueued = outboxBroker.enqueue({
    routeId: outboxRoute.id,
    routeEpoch: outboxRoute.routeEpoch,
    workSessionId: session.id,
    workspaceSessionId: wsA.id,
    enrollmentId: activeEnr2.id,
    transport: "https_webhook",
    contextPolicy: "isolated_invocation",
  });
  assert.equal(outboxEnqueued.outboxEnqueued, true);
  let drainedWebhookCalled = false;
  const invDispatcher = createReviewerInvocationDispatcher({
    db,
    outbox: dispatchOutbox,
    config: { stateDir, webhookAllowedHosts: ["hooks.example.com"] },
    qualificationMode: true,
    extraTransports: {
      https_webhook: createHttpsWebhookTransport({
        endpointUrl: "https://hooks.example.com/trigger",
        allowedHosts: ["hooks.example.com"],
        resolveAuthHeader: () => "Bearer token",
        fetchImpl: async () => {
          drainedWebhookCalled = true;
          return new Response(JSON.stringify({ executionId: "ext-run-42", sessionUrl: "https://hooks.example.com/runs/42" }), { status: 200 });
        },
      }),
    },
  });
  const tickRes = await invDispatcher.tick();
  assert.equal(drainedWebhookCalled, true);
  assert.ok(tickRes.processed >= 1);
  const drainedInv = invocations.get(outboxEnqueued.invocation.id);
  assert.equal(drainedInv?.state, "accepted");
  assert.equal(drainedInv?.externalExecutionId, "ext-run-42");
  assert.equal(drainedInv?.externalSessionUrl, "https://hooks.example.com/runs/42");
  await invDispatcher.stop();

  console.log("reviewer-invocation.test.ts: all K-WAKE-001..017 assertions passed");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
