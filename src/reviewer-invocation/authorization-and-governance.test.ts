/**
 * K-WAKE Round 2 — Authorization, Governance, Credential-Derived Catalog,
 * Actor Classification, and Server-Owned Inspection Completeness Contract Tests
 * (K-WAKE-R2-003, K-WAKE-R2-004, K-WAKE-R2-005, K-WAKE-R2-006).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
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
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createSupervisorRuns } from "../supervisor-runs.js";
import { createMcpServer, INVOCATION_REVIEWER_TOOL_NAMES, WEBUI_AUTOMATION_TOOL_NAMES } from "../mcp/workspace-server.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import { resolveTestGitIdentity } from "../test-git-identity.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { createEnrollmentGovernanceService } from "./enrollment-governance.js";
import { authorizeReviewerInvocationOperation } from "./authority.js";
import { ReviewerInvocationStore } from "./invocation-store.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-kwake-r2-authz-"));

async function connectClient(
  deps: Parameters<typeof createMcpServer>,
  connectionContext: ConnectionContext,
) {
  const args = [...deps] as Parameters<typeof createMcpServer>;
  args[13] = connectionContext;
  const server = createMcpServer(...args);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "kwake-r2-authz-test", version: "1.0.0" });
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
  const repoA = join(tmpRoot, "repo-a");
  const repoB = join(tmpRoot, "repo-b");
  const stateDir = join(tmpRoot, "state");
  const gitId = resolveTestGitIdentity();
  for (const dir of [repoA, repoB]) {
    execFileSync("git", ["init", "-q", dir]);
    execFileSync("git", ["config", "user.email", gitId.email], { cwd: dir });
    execFileSync("git", ["config", "user.name", gitId.name], { cwd: dir });
    writeFileSync(join(dir, "app.ts"), "export const x = 1;\n");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  }

  const config = loadConfig({
    KONTROL_OAUTH_OWNER_TOKEN: "synthetic-authorization-and-governance-owner",
    KONTROL_ALLOWED_ROOTS: `${repoA},${repoB}`,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_TUNNEL_REVIEWER_SECRET: "test-reviewer-secret",
  });
  const db = openDatabase(stateDir);
  const workspaces = new WorkspaceRegistry(config, new SqliteWorkspaceStore(db));
  const reviewCheckpoints = createReviewCheckpointManager();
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

  const wsA = (await workspaces.openWorkspace(repoA)).workspace;
  const wsB = (await workspaces.openWorkspace(repoB)).workspace;
  await reviewCheckpoints.initializeWorkspace({ workspaceId: wsA.id, root: wsA.root });

  const liveWaiters = { add: () => "w1", remove: () => false, has: () => false };
  const mcpArgs: Parameters<typeof createMcpServer> = [
    config, workspaces, reviewCheckpoints, processSessions, workSessions,
    agentRegistry, eventStore, continuationManager, dispatchOutbox,
    policyEngine, policyEnforcer, approvalRequests, missionLedger,
    undefined, reviewWorkflow, liveWaiters, undefined, supervisorRuns,
    undefined, undefined, db, undefined, undefined, undefined, undefined, reviewRoutes,
  ];

  // =========================================================================
  // 1. K-WAKE-R2-003: Owner-scoped enrollment governance & contradictory caps
  // =========================================================================
  const governance = createEnrollmentGovernanceService({ db, workspaces, reviewRoutes, eventStore });
  const ownerAConfig = {
    principalRole: "reviewer" as const,
    principalId: "owner-A",
    connectionContext: {
      authenticatedRole: "reviewer" as const,
      authSource: "reviewer_token" as const,
      authenticatedPrincipalId: "owner-A",
      connectorIdentity: "owner-A-conn",
    },
  };
  const ownerBConfig = {
    principalRole: "reviewer" as const,
    principalId: "owner-B",
    connectionContext: {
      authenticatedRole: "reviewer" as const,
      authSource: "reviewer_token" as const,
      authenticatedPrincipalId: "owner-B",
      connectorIdentity: "owner-B-conn",
    },
  };

  // Contradictory capability (`subscribe_events` on `scheduled_pull`) MUST fail closed
  const badCap = governance.createEnrollment(ownerAConfig, {
    reviewerPrincipalId: "ext-rev-1",
    connectorIdentity: "chatgpt-sched",
    provider: "chatgpt",
    transport: "scheduled_pull",
    allowedWorkspaceIds: [wsA.id],
    capabilities: ["claim_review", "subscribe_events"],
  });
  assert.equal(badCap.ok, false, "subscribe_events on scheduled_pull must be rejected");

  // Automated external reviewer cannot create enrollments
  const autoDenied = governance.createEnrollment({
    principalRole: "reviewer",
    principalId: "ext-rev-1",
    connectionContext: {
      authenticatedRole: "reviewer",
      authSource: "external_reviewer_token",
      authenticatedPrincipalId: "ext-rev-1",
      connectorIdentity: "chatgpt-sched",
      externalEnrollmentId: "enr_fake",
      invocationReviewerCatalog: true,
    },
  }, {
    reviewerPrincipalId: "ext-rev-2",
    connectorIdentity: "other",
    provider: "chatgpt",
    allowedWorkspaceIds: [wsA.id],
  });
  assert.equal(autoDenied.ok, false, "external invocation reviewer cannot govern enrollments");

  // Owner A creates an enrollment with a dedicated bearer credential
  const created = governance.createEnrollment(ownerAConfig, {
    reviewerPrincipalId: "ext-rev-1",
    connectorIdentity: "chatgpt-sched",
    provider: "chatgpt",
    transport: "scheduled_pull",
    allowedWorkspaceIds: [wsA.id],
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    issueCredential: true,
  });
  assert.equal(created.ok, true);
  assert.ok(created.data.exchangeHandle?.startsWith("krvx_"), "K-WAKE-R3-003: one-time out-of-band exchange handle issued (never raw krv_ token in MCP)");
  const redeemed = new ExternalReviewerEnrollmentStore(db).redeemCredentialExchange(created.data.exchangeHandle!);
  assert.equal(redeemed.ok, true, "out-of-band credential exchange redemption succeeds once");
  assert.ok(redeemed.credentialToken.startsWith("krv_"));
  const replayRedeem = new ExternalReviewerEnrollmentStore(db).redeemCredentialExchange(created.data.exchangeHandle!);
  assert.equal(replayRedeem.ok, false, "single-use exchange handle cannot be redeemed twice");
  const enrollmentA = redeemed.enrollment;
  assert.ok(enrollmentA.allowedProjectIds && enrollmentA.allowedProjectIds.length > 0, "durable project identity bound");

  // Owner B CANNOT revoke, pause, or rotate Owner A's enrollment
  const crossRevoke = governance.transitionStatus(ownerBConfig, { enrollmentId: enrollmentA.id, status: "revoked" });
  assert.equal(crossRevoke.ok, false, "Owner B must not revoke Owner A's enrollment");
  assert.equal(crossRevoke.code, "enrollment_owner_mismatch");

  const crossRotate = governance.rotateCredential(ownerBConfig, { enrollmentId: enrollmentA.id });
  assert.equal(crossRotate.ok, false, "Owner B must not rotate Owner A's credential");

  // Stale generation CAS fails
  const staleGen = governance.transitionStatus(ownerAConfig, {
    enrollmentId: enrollmentA.id,
    status: "paused",
    expectedGeneration: 99,
  });
  assert.equal(staleGen.ok, false, "stale expectedGeneration must fail CAS");

  // =========================================================================
  // 2. K-WAKE-R2-004: Centralized invocation authorization & fail-closed connector
  // =========================================================================
  const enrollments = new ExternalReviewerEnrollmentStore(db);
  // Missing connectorIdentity MUST fail closed
  const noConn = enrollments.authorize({
    enrollmentId: enrollmentA.id,
    authenticatedPrincipalId: "ext-rev-1",
    connectorIdentity: undefined,
    requiredCapability: "claim_review",
  });
  assert.equal(noConn.ok, false, "missing connectorIdentity must fail closed");
  assert.equal(noConn.reason, "connector_mismatch");

  // Create a work session, route, submission, and invocation
  const wsSess = workSessions.create({
    workspaceSessionId: wsA.id,
    submittedBy: "owner-A",
    title: "Test authz",
    completionPolicy: "webui_approval_required",
  });
  const route = reviewRoutes.configure({
    workSessionId: wsSess.id,
    ownerPrincipalId: "owner-A",
    ownerContextId: "owner-A-ctx",
    enabled: true,
    mode: "isolated_invocation",
    deliveryTransport: "manual",
    reviewerTransport: "scheduled_pull",
    invocationMode: "scheduled_pull",
    contextPolicy: "isolated_invocation",
    enrollmentId: enrollmentA.id,
    maxReviewRounds: 2,
  });
  writeFileSync(join(repoA, "app.ts"), "export const x = 2;\n");
  const snap = await reviewCheckpoints.reviewChanges({ workspaceId: wsA.id, root: wsA.root, since: "workspace_open" });
  await reviewWorkflow.submitForReview({
    workSessionId: wsSess.id,
    diff: snap.patch,
    diffSha256: createHash("sha256").update(snap.patch).digest("hex"),
    snapshotKind: snap.snapshotKind,
    snapshotRef: snap.snapshotRef,
    changedFiles: snap.files,
    message: "Update x to 2",
  });
  const invStore = new ReviewerInvocationStore(db);
  const invs = invStore.listByWorkSession(wsSess.id);
  assert.equal(invs.length, 1);
  const inv = invs[0]!;

  // Untrusted tool-arg enrollmentId cannot override server-authenticated enrollment
  const mismatchAuth = authorizeReviewerInvocationOperation({
    db,
    reviewRoutes,
    workspaces,
    principalRole: "reviewer",
    authenticatedPrincipalId: "ext-rev-1",
    connectionContext: {
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "ext-rev-1",
      connectorIdentity: "chatgpt-sched",
      externalEnrollmentId: enrollmentA.id,
    },
    requestedEnrollmentId: "enr_other",
    invocationId: inv.id,
    operation: "claim",
  });
  assert.equal(mismatchAuth.ok, false, "tool-arg enrollmentId mismatch must fail closed");
  assert.equal(mismatchAuth.code, "enrollment_mismatch");

  // report_review_blocker MUST require fencingToken (cannot block arbitrary invocation by ID!)
  const blockerNoToken = authorizeReviewerInvocationOperation({
    db,
    reviewRoutes,
    workspaces,
    principalRole: "reviewer",
    authenticatedPrincipalId: "ext-rev-1",
    connectionContext: {
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "ext-rev-1",
      connectorIdentity: "chatgpt-sched",
      externalEnrollmentId: enrollmentA.id,
    },
    invocationId: inv.id,
    operation: "report_blocker",
  });
  assert.equal(blockerNoToken.ok, false, "report_review_blocker without fencingToken must be denied");

  // =========================================================================
  // 3. K-WAKE-R2-005: Mutually exclusive credential-derived MCP catalog
  // =========================================================================
  const extClient = await connectClient(mcpArgs, {
    authenticatedRole: "reviewer",
    authSource: "external_reviewer_token",
    effectiveMcpProfile: "external_invocation_reviewer",
    authenticatedPrincipalId: "ext-rev-1",
    connectorIdentity: "chatgpt-sched",
    externalEnrollmentId: enrollmentA.id,
    transportSessionId: "ext-session-1",
    invocationReviewerCatalog: true,
    // Even if webuiAutomation were somehow set, mutually exclusive profile keeps invocation catalog intact
    webuiAutomation: true,
  });
  try {
    const listed = await extClient.client.listTools();
    const names = new Set(listed.tools.map((t) => t.name));
    assert.ok(names.has("claim_next_review"), "external_invocation_reviewer sees claim_next_review (not collided with WEBUI_AUTOMATION)");
    assert.ok(names.has("submit_review_verdict"), "external_invocation_reviewer sees submit_review_verdict");
    assert.ok(names.has("resolve_consultation"), "external_invocation_reviewer sees resolve_consultation");
    assert.ok(names.has("submit_invocation_supervisor_decision"), "external_invocation_reviewer sees submit_invocation_supervisor_decision");
    assert.ok(names.has("acknowledge_approval_notice"), "external_invocation_reviewer sees acknowledge_approval_notice");
    assert.equal(names.has("bash"), false, "external_invocation_reviewer MUST NOT see bash");
    assert.equal(names.has("enroll_external_reviewer"), false, "external_invocation_reviewer MUST NOT see enroll_external_reviewer");
    for (const n of names) {
      assert.ok(INVOCATION_REVIEWER_TOOL_NAMES.has(n), `unexpected tool ${n} in external reviewer catalog`);
    }
    assert.equal(WEBUI_AUTOMATION_TOOL_NAMES.has("claim_next_review"), false, "sanity: claim_next_review is not in browser-reviewer catalog");

    // =========================================================================
    // 4. K-WAKE-R2-006: Server-owned inspection completeness & automated actorKind
    // =========================================================================
    const claimRes = await extClient.client.callTool({
      name: "claim_next_review",
      arguments: { clientMutationId: "mut-authz-1" },
    });
    assert.equal(claimRes.isError, undefined, `claim_next_review failed: ${JSON.stringify(claimRes.content)}`);
    const claimed = claimRes.structuredContent as Record<string, unknown>;
    assert.equal(claimed.status, "claimed");
    const fencingToken = String(claimed.fencingToken);
    const packetSha256 = String(claimed.packetSha256);

    // Attempting to approve BEFORE calling get_review_packet MUST fail (server-owned inspection receipt required)
    const prematureApprove = await extClient.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        invocationId: inv.id,
        fencingToken,
        packetSha256,
        verdict: "approve",
        comments: "Rubber stamp without inspecting",
      },
    });
    assert.equal(prematureApprove.isError, true, "approval without server-observed packet inspection must be denied");

    // Call get_review_packet -> records server-owned inspection receipt
    const pktRes = await extClient.client.callTool({
      name: "get_review_packet",
      arguments: { invocationId: inv.id, fencingToken },
    });
    assert.equal(pktRes.isError, undefined);
    const pkt = pktRes.structuredContent as Record<string, unknown>;
    assert.equal(pkt.packetRepresentation, "cloud_redacted_external");
    assert.ok(typeof pkt.inspectionReceiptId === "string" && pkt.inspectionReceiptId.startsWith("insp_"));

    // Create an active supervisor run in worker_active phase -> automated external reviewer MUST be blocked
    // (proves actorKind is `external_invocation_reviewer`, NOT `authenticated_human_reviewer`!)
    const authzMission = missionLedger.createMission({
      workSessionId: wsSess.id,
      workspaceSessionId: wsA.id,
      objective: "Verify automated reviewer aperture",
      acceptanceCriteria: [{ description: "Passes review", priority: "required", verificationType: "manual_review" }],
    });
    const supRun = supervisorRuns.create({
      missionId: authzMission.id,
      workSessionId: wsSess.id,
      workspaceSessionId: wsA.id,
      decisionMode: "webui_guarded",
    });
    supervisorRuns.transition({
      id: supRun.id,
      expectedStatus: supRun.status,
      expectedRevision: supRun.revision,
      nextStatus: "evaluation_pending",
    });
    const bypassSup = await extClient.client.callTool({
      name: "submit_review_verdict",
      arguments: {
        invocationId: inv.id,
        fencingToken,
        packetSha256,
        verdict: "approve",
        comments: "Trying to bypass supervisor evaluation_pending",
      },
    });
    assert.equal(bypassSup.isError, true, "automated external reviewer must not bypass active supervisor run");

    // Pausing the enrollment atomically fences the active claim and canonical handoff!
    const paused = governance.transitionStatus(ownerAConfig, { enrollmentId: enrollmentA.id, status: "paused" });
    assert.equal(paused.ok, true);
    const fencedInv = invStore.get(inv.id)!;
    assert.equal(fencedInv.state, "pending", "pausing enrollment releases active invocation claim");
    assert.equal(fencedInv.claimFencingToken, undefined);
    const fencedHandoff = reviewRoutes.getHandoffById(inv.handoffId!)!;
    assert.equal(fencedHandoff.status, "ready", "pausing enrollment releases canonical handoff claim");
  } finally {
    await extClient.close();
  }

  db.close();
  console.log("authorization-and-governance.test.ts: all K-WAKE-R2-003..006 assertions passed");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
