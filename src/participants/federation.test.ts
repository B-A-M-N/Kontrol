/**
 * End-to-End Composed Verification for Federated MCP/ACP Participation (Section 14 & 15).
 *
 * Exercises real SQLite stores, real `registerParticipantTools` MCP tools with
 * transport-authenticated participant contexts (zero raw credentials in MCP tool
 * arguments/outputs — F-020), protected one-time credential exchange, real
 * `verifyParticipantCapabilities`, real `ReviewWorkflowService` (including
 * reviewer independence and parent->child cancellation propagation with exact
 * intent + receipt — F-014), real `peerAllowedToolNames` scoping, and strict
 * `multi_participant_federation` qualification receipt validation.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { createAgentRegistryManager } from "../acp-registry.js";
import type { BridgeConfig } from "../bridge/context.js";
import { createContinuationManager } from "../continuation.js";
import { openDatabase } from "../db/client.js";
import { createEventStore } from "../event-log.js";
import { peerAllowedToolNames } from "../peer/tool-profile.js";
import { RuntimeQualificationReceiptStore } from "../qualification/runtime-receipts.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { listPendingCancellationIntentsForParticipant } from "../review-workflow/cancellation-quiescence.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { verifyParticipantCapabilities } from "./capability-verifier.js";
import { createDelegationAuthority } from "./delegation-authority.js";
import { createParticipantStore } from "./store.js";
import { registerParticipantTools } from "./tools.js";
import type { ParticipantRecord } from "./types.js";

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text?: string }>;
}>;

function createToolHarness(config: BridgeConfig) {
  const handlers = new Map<string, ToolHandler>();
  const fakeServer = {
    registerTool(name: string, _def: unknown, handler: ToolHandler) {
      handlers.set(name, handler);
    },
    registerResource() {},
  } as unknown as McpServer;
  registerParticipantTools(fakeServer, config);
  return {
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const handler = handlers.get(name);
      assert.ok(handler, `Tool ${name} must be registered`);
      return handler(args);
    },
    names: () => [...handlers.keys()],
  };
}

// Start a local loopback HTTP server simulating a healthy registered local ACP agent.
const acpServer = createServer((req, res) => {
  if (req.url === "/health" || req.url === "/status") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, ready: true, acpVersion: 1, executionCapabilities: { sessionResume: true } }));
    return;
  }
  if (req.url?.startsWith("/runs/by-dispatch-id/")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "dispatch not found" } }));
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise<void>((resolve) => acpServer.listen(0, "127.0.0.1", () => resolve()));
const acpPort = (acpServer.address() as { port: number }).port;

const dir = mkdtempSync(join(tmpdir(), "kontrol-federation-e2e-"));
const wsRootDir = mkdtempSync(join(tmpdir(), "kontrol-federation-ws-"));
writeFileSync(join(wsRootDir, "fed.ts"), "// baseline\n");
const db = openDatabase(dir);

try {
  const workspaces = new SqliteWorkspaceStore(db);
  const workSessions = createWorkSessionManager(db);
  const eventStore = createEventStore(db);
  const continuationManager = createContinuationManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const reviewCheckpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(dir, "snapshots") });
  const wsAllowed = workspaces.createSession({ id: "ws-fed-alpha", root: wsRootDir });
  const wsForbidden = workspaces.createSession({ id: "ws-fed-beta", root: wsRootDir });
  const workspaceRegistryStub = {
    get: (id: string) => workspaces.getSession(id),
    getWorkspace: (id: string) => {
      const s = workspaces.getSession(id);
      return s ? { id: s.id, root: s.root, mode: "checkout" as const } : undefined;
    },
    listWorkspaces: () => [
      { id: wsAllowed.id, root: wsAllowed.root, mode: "checkout" as const },
      { id: wsForbidden.id, root: wsForbidden.root, mode: "checkout" as const },
    ],
    list: () => [],
  } as any;
  const reviewWorkflow = createReviewWorkflowService({
    workSessions,
    eventStore,
    continuationManager,
    agentRegistry,
    db,
    workspaces: workspaceRegistryStub,
    reviewCheckpoints,
  });
  const store = createParticipantStore(db);

  // Register a real local loopback ACP agent in the canonical registry
  const localAgent = agentRegistry.register({
    name: "hermes-local-fed",
    url: `http://127.0.0.1:${acpPort}`,
    role: "agent",
    capabilities: ["code", "acp", "session:resume"],
  });

  const baseBridgeConfig = (
    role: "reviewer" | "worker" | "client",
    principalId: string,
    participant?: ParticipantRecord,
    participantAuthError?: string,
  ): BridgeConfig => ({
    db,
    workspaces: workspaceRegistryStub,
    workSessions,
    reviewCheckpoints: {} as any,
    agentRegistry,
    eventStore,
    continuationManager,
    reviewWorkflow,
    knownAgents: [],
    principalRole: role,
    principalId,
    ...(participant || participantAuthError ? {
      connectionContext: {
        authenticatedRole: role,
        authSource: "anonymous",
        authenticatedPrincipalId: participant ? `participant:${participant.participantId}` : principalId,
        ...(participant ? {
          authenticatedParticipant: {
            participantId: participant.participantId,
            principalId: participant.principalId,
            transportType: participant.transportType,
            credentialGeneration: participant.credentialGeneration,
            ...(participant.acpAgentId ? { acpAgentId: participant.acpAgentId } : {}),
            ...(participant.peerId ? { peerId: participant.peerId } : {}),
            effectiveCapabilities: participant.effectiveCapabilities,
            workspaceScope: participant.workspaceScope,
          },
        } : {}),
        ...(participantAuthError ? { participantAuthError } : {}),
      },
    } : {}),
    serverConfig: {
      peer: {
        enabled: true,
        bindHost: "127.0.0.1",
        port: 9999,
        credentialFile: "/tmp/unused",
        maxActiveSessions: 4,
        maxClaimedJobs: 4,
        requestBytesLimit: 65536,
        allowedPeers: [
          {
            id: "peer-external-b",
            credentialId: "cred-b",
            credentialHash: "a".repeat(64),
            capabilities: ["workspace:inspect", "federation:participate"],
            grantedRoots: [dir],
          },
        ],
      },
    } as any,
  });

  const reviewerTools = createToolHarness(baseBridgeConfig("reviewer", "operator:human-1"));
  const workerTools = createToolHarness(baseBridgeConfig("worker", "peer:peer-external-b"));

  // 1. Peer tool-profile strictly gates federation tools and NEVER exposes operator admin tools.
  const withoutFed = peerAllowedToolNames(["workspace:inspect"]);
  assert.equal(withoutFed.has("request_participant_enrollment"), false);
  const withFed = peerAllowedToolNames(["workspace:inspect", "federation:participate"]);
  for (const expected of [
    "get_participation_capabilities",
    "request_participant_enrollment",
    "inspect_participant",
    "list_participants",
    "participant_heartbeat",
    "claim_assigned_task",
    "renew_participant_task_lease",
    "claim_participant_continuation",
    "acknowledge_participant_continuation",
    "delegate_subtask",
    "leave_participation",
    "acknowledge_participant_cancellation",
  ]) {
    assert.equal(withFed.has(expected), true, `federation:participate must expose ${expected}`);
  }
  for (const forbiddenAdmin of [
    "approve_participant_enrollment",
    "grant_participant_capabilities",
    "rotate_participant_credential",
    "revoke_participant",
    "provide_review_feedback",
    "submit_to_coding_agent",
  ]) {
    assert.equal(withFed.has(forbiddenAdmin), false, `peer profile MUST NEVER expose ${forbiddenAdmin}`);
  }

  // 2. Discover capabilities
  const capRes = await workerTools.call("get_participation_capabilities");
  assert.equal(capRes.isError, undefined);
  assert.equal(capRes.structuredContent?.federationProtocolVersion, 1);
  assert.equal((capRes.structuredContent?.enrollmentPolicy as any)?.operatorApprovalRequired, true);
  assert.equal((capRes.structuredContent?.enrollmentPolicy as any)?.outOfBandCredentialExchangeRequired, true);
  assert.equal((capRes.structuredContent?.enrollmentPolicy as any)?.arbitraryExternalUrlsPermitted, false);

  // 3. Participant A (local_acp delegator) requests enrollment -> pending, zero effective capabilities
  const enrollA = await reviewerTools.call("request_participant_enrollment", {
    displayName: "Hermes Coordinator",
    transportType: "local_acp",
    acpAgentId: localAgent.id,
    advertisedCapabilities: ["task:execute", "task:delegate", "session:resume"],
    requestedWorkspaceIds: [wsAllowed.id, wsForbidden.id],
  });
  assert.equal(enrollA.isError, undefined);
  const partA = enrollA.structuredContent!.participant as ParticipantRecord;
  assert.equal(partA.enrollmentStatus, "pending");
  assert.deepEqual(partA.effectiveCapabilities, []);
  assert.deepEqual(partA.allowedWorkspaceIds, []);

  // Worker principal CANNOT self-approve enrollment!
  const selfApproveDenied = await workerTools.call("approve_participant_enrollment", {
    participantId: partA.participantId,
    grantedCapabilities: ["task:execute", "task:delegate"],
  });
  assert.equal(selfApproveDenied.isError, true, "Non-operator MUST NOT approve enrollment");

  // Operator approves Participant A with positive loopback ACP probe verification & one-time exchange!
  const approveA = await reviewerTools.call("approve_participant_enrollment", {
    participantId: partA.participantId,
    grantedCapabilities: ["task:execute", "task:delegate", "session:resume"],
    allowedWorkspaceIds: [wsAllowed.id],
    verifyTransport: true,
  });
  assert.equal(approveA.isError, undefined, `Approve A failed: ${JSON.stringify(approveA)}`);
  assert.equal(approveA.structuredContent!.participantCredential, undefined, "F-020: raw credential MUST NOT be returned in MCP output");
  const exchangeA = approveA.structuredContent!.enrollmentExchange as { enrollmentExchangeHandle: string };
  const credA = store.exchangeEnrollmentCredential({
    participantId: partA.participantId,
    exchangeHandle: exchangeA.enrollmentExchangeHandle,
  }).participantCredential;
  assert.ok(credA.startsWith("pcred_v2_"));
  const approvedA = approveA.structuredContent!.participant as ParticipantRecord;
  assert.ok(approvedA.acpVerifiedAt, "local_acp participant must have positive ACP verification timestamp");
  assert.ok(approvedA.effectiveCapabilities.includes("session:resume"), "verified local_acp gets session:resume");

  // 4. Participant B (remote_peer worker) requests enrollment -> approved against configured peer registry
  const enrollB = await workerTools.call("request_participant_enrollment", {
    displayName: "Remote Peer Worker B",
    transportType: "remote_peer",
    peerId: "peer-external-b",
    advertisedCapabilities: ["task:execute", "session:resume", "workspace:inspect"],
  });
  const partB = enrollB.structuredContent!.participant as ParticipantRecord;
  const approveB = await reviewerTools.call("approve_participant_enrollment", {
    participantId: partB.participantId,
    grantedCapabilities: ["task:execute", "session:resume", "workspace:inspect"],
    allowedWorkspaceIds: [wsAllowed.id],
    verifyTransport: true,
  });
  assert.equal(approveB.isError, undefined);
  const exchangeB = approveB.structuredContent!.enrollmentExchange as { enrollmentExchangeHandle: string };
  store.exchangeEnrollmentCredential({
    participantId: partB.participantId,
    exchangeHandle: exchangeB.enrollmentExchangeHandle,
  });
  const approvedB = approveB.structuredContent!.participant as ParticipantRecord;
  assert.ok(approvedB.effectiveCapabilities.includes("task:execute"));
  assert.equal(approvedB.effectiveCapabilities.includes("session:resume"), false, "session:resume requires positive ACP session verification");

  // Unconfigured remote_peer MUST fail verification!
  const enrollBadPeer = await workerTools.call("request_participant_enrollment", {
    displayName: "Rogue External Peer",
    transportType: "remote_peer",
    peerId: "unconfigured-ssrf-peer",
    advertisedCapabilities: ["task:execute"],
  });
  const badPeerId = (enrollBadPeer.structuredContent!.participant as ParticipantRecord).participantId;
  const badApprove = await reviewerTools.call("approve_participant_enrollment", {
    participantId: badPeerId,
    grantedCapabilities: ["task:execute"],
    verifyTransport: true,
  });
  assert.equal(badApprove.isError, true, "Unconfigured remote_peer MUST fail verification");

  // 5. Participant C (mcp_only reviewer) requests enrollment -> approved with task:review
  const enrollC = await reviewerTools.call("request_participant_enrollment", {
    displayName: "Independent Reviewer C",
    transportType: "mcp_only",
    advertisedCapabilities: ["task:review", "workspace:inspect"],
  });
  const partC = enrollC.structuredContent!.participant as ParticipantRecord;
  const approveC = await reviewerTools.call("approve_participant_enrollment", {
    participantId: partC.participantId,
    grantedCapabilities: ["task:review", "workspace:inspect"],
    allowedWorkspaceIds: [wsAllowed.id],
    verifyTransport: true,
  });
  assert.equal(approveC.isError, undefined);
  const approvedC = approveC.structuredContent!.participant as ParticipantRecord;
  assert.ok(approvedC.effectiveCapabilities.includes("task:review"));

  // Transport-authenticated participant tool harnesses (no raw credentials in args!)
  const partATools = createToolHarness(baseBridgeConfig("client", approvedA.principalId, approvedA));
  const partBTools = createToolHarness(baseBridgeConfig("client", approvedB.principalId, approvedB));
  const badAuthPartTools = createToolHarness(baseBridgeConfig("client", approvedB.principalId, undefined, "invalid_credential"));

  // 6. Discovery projects both enrolled participants and local ACP agents
  const listRes = await reviewerTools.call("list_participants", { onlyAlive: true });
  assert.equal(listRes.isError, undefined);
  assert.equal((listRes.structuredContent!.participants as any[]).length, 3);
  assert.equal((listRes.structuredContent!.localAcpAgents as any[]).length, 1);

  // 7. Heartbeat renewal & transport auth error rejection
  const badHb = await badAuthPartTools.call("participant_heartbeat", {});
  assert.equal(badHb.isError, true);
  assert.equal(badHb.structuredContent?.errorCode, "invalid_credential");

  const goodHb = await partBTools.call("participant_heartbeat", { ttlSeconds: 300 });
  assert.equal(goodHb.isError, undefined);

  // 8. Authorized parent -> child delegation (A delegates to B inside wsAllowed)
  const enrollNone = await workerTools.call("request_participant_enrollment", {
    displayName: "No-Workspace Participant",
    transportType: "mcp_only",
    advertisedCapabilities: ["task:execute"],
  });
  const partNoneId = (enrollNone.structuredContent!.participant as ParticipantRecord).participantId;
  const approveNone = await reviewerTools.call("approve_participant_enrollment", {
    participantId: partNoneId,
    grantedCapabilities: ["task:execute"],
    allowedWorkspaceIds: [],
  });
  assert.equal((approveNone.structuredContent!.participant as ParticipantRecord).workspaceScope.kind, "none");

  const parentSession = workSessions.create({
    workspaceSessionId: wsAllowed.id,
    submittedBy: `participant:${partA.participantId}`,
    completionPolicy: "webui_approval_required",
  });
  const noneWsDel = await partATools.call("delegate_subtask", {
    parentWorkSessionId: parentSession.id,
    task: "Should be denied for workspaceScope=none",
    targetParticipantId: partNoneId,
  });
  assert.equal(noneWsDel.isError, true);
  assert.equal(noneWsDel.structuredContent?.errorCode, "workspace_denied");

  const unrelatedParent = workSessions.create({
    workspaceSessionId: wsAllowed.id,
    submittedBy: "operator:someone-else",
    completionPolicy: "webui_approval_required",
  });
  const unownedParentDel = await partATools.call("delegate_subtask", {
    parentWorkSessionId: unrelatedParent.id,
    task: "Cannot hijack unrelated parent session in same workspace",
    targetParticipantId: partB.participantId,
  });
  assert.equal(unownedParentDel.isError, true);
  assert.equal(unownedParentDel.structuredContent?.errorCode, "parent_authority_denied");

  const unauthDel = await partBTools.call("delegate_subtask", {
    parentWorkSessionId: parentSession.id,
    task: "Should fail without task:delegate",
    targetParticipantId: partA.participantId,
  });
  assert.equal(unauthDel.isError, true);
  assert.equal(unauthDel.structuredContent?.errorCode, "forbidden");

  const forbiddenParent = workSessions.create({
    workspaceSessionId: wsForbidden.id,
    submittedBy: `participant:${partA.participantId}`,
    completionPolicy: "webui_approval_required",
  });
  const crossWsDel = await partATools.call("delegate_subtask", {
    parentWorkSessionId: forbiddenParent.id,
    task: "Should fail workspace containment",
    targetParticipantId: partB.participantId,
  });
  assert.equal(crossWsDel.isError, true);
  assert.equal(crossWsDel.structuredContent?.errorCode, "workspace_denied");

  const fullLongTask = "Implement complete federated verification helper with full immutable task digest and strict workspace authorization checks across all review rounds.";
  const delRes = await partATools.call("delegate_subtask", {
    parentWorkSessionId: parentSession.id,
    task: fullLongTask,
    targetParticipantId: partB.participantId,
    completionPolicy: "agent_completion",
    clientMutationId: "del-idem-001",
    maxDepth: 1,
    maxSubtasks: 1,
  });
  assert.equal(delRes.isError, undefined, `Delegation failed: ${JSON.stringify(delRes)}`);
  assert.equal(delRes.structuredContent!.completionPolicy, "webui_approval_required");
  const childSessionId = delRes.structuredContent!.childWorkSessionId as string;
  assert.equal(delRes.structuredContent!.delegationDepth, 1);

  const delReplay = await partATools.call("delegate_subtask", {
    parentWorkSessionId: parentSession.id,
    task: fullLongTask,
    targetParticipantId: partB.participantId,
    clientMutationId: "del-idem-001",
  });
  assert.equal(delReplay.structuredContent!.childWorkSessionId, childSessionId);

  const depthOverflow = await partATools.call("delegate_subtask", {
    parentWorkSessionId: childSessionId,
    task: "Exceed depth ceiling",
    targetParticipantId: partB.participantId,
  });
  assert.equal(depthOverflow.isError, true);
  assert.equal(depthOverflow.structuredContent?.errorCode, "delegation_budget_exceeded");

  // 9. Participant B claims child work session via pull transport -> receives FULL immutable ParticipantExecutionEnvelope
  const claimB = await partBTools.call("claim_assigned_task", { workSessionId: childSessionId });
  assert.equal(claimB.isError, undefined);
  assert.equal(claimB.structuredContent?.claimed, true);
  const envelope = claimB.structuredContent?.envelope as any;
  assert.equal(envelope.task, fullLongTask);
  assert.equal(envelope.taskSha256, delRes.structuredContent!.taskSha256);
  assert.equal(envelope.continuityKind, "mcp_logical_task_continuity");

  const claimSteal = await partATools.call("claim_assigned_task", { workSessionId: childSessionId });
  assert.equal(claimSteal.isError, true);
  assert.equal(claimSteal.structuredContent?.errorCode, "forbidden");

  // 10. Multi-participant review loop on child session with continuation claim + ack
  const baseline = await reviewCheckpoints.reviewChanges({ workspaceId: wsAllowed.id, root: wsRootDir, since: "workspace_open", markReviewed: false });
  writeFileSync(join(wsRootDir, "fed.ts"), "// round 1\n");
  const snap1 = await reviewCheckpoints.reviewChangesAgainstSnapshot({ workspaceId: wsAllowed.id, root: wsRootDir, baseline: baseline.snapshot });
  const sub1 = await reviewWorkflow.submitForReview({
    workSessionId: childSessionId,
    diff: snap1.patch,
    changedFiles: snap1.files,
    message: "Initial federated implementation",
    snapshotKind: snap1.snapshotKind,
    snapshotRef: snap1.snapshotRef,
    snapshotCommit: snap1.snapshotRef,
  });

  await assert.rejects(
    () => reviewWorkflow.provideFeedback({
      sessionId: childSessionId,
      submissionId: sub1.submissionId,
      diffSha256: sub1.diffSha256,
      reviewEpoch: sub1.reviewEpoch,
      verdict: "approve",
      comments: "Self approval attempt",
      reviewerPrincipalId: partB.participantId,
      invocationOrigin: "authenticated_reviewer",
    }),
    /cannot review or approve its own assigned work session/i,
  );
  await assert.rejects(
    () => reviewWorkflow.provideFeedback({
      sessionId: childSessionId,
      submissionId: sub1.submissionId,
      diffSha256: sub1.diffSha256,
      reviewEpoch: sub1.reviewEpoch,
      verdict: "approve",
      comments: "Self approval via principalId attempt",
      reviewerPrincipalId: "peer:peer-external-b",
      invocationOrigin: "authenticated_reviewer",
    }),
    /cannot review or approve its own assigned work session/i,
  );

  const fb1 = await reviewWorkflow.provideFeedback({
    sessionId: childSessionId,
    submissionId: sub1.submissionId,
    diffSha256: sub1.diffSha256,
    reviewEpoch: sub1.reviewEpoch,
    verdict: "changes_requested",
    comments: "Add negative security checks",
    reviewerPrincipalId: partC.participantId,
    invocationOrigin: "authenticated_reviewer",
  });
  assert.equal(fb1.status, "changes_requested");
  assert.ok(fb1.continuationId);

  // Participant B claims and acknowledges the continuation (gen 1 -> 2)
  const contClaim = await partBTools.call("claim_participant_continuation", { workSessionId: childSessionId });
  assert.equal(contClaim.isError, undefined);
  const contAck = await partBTools.call("acknowledge_participant_continuation", {
    workSessionId: childSessionId,
    assignmentId: envelope.assignmentId,
    executionGeneration: 1,
    continuationId: fb1.continuationId,
  });
  assert.equal(contAck.isError, undefined);
  assert.equal(contAck.structuredContent?.executionGeneration, 2);

  writeFileSync(join(wsRootDir, "fed.ts"), "// round 2 verified\n");
  const snap2 = await reviewCheckpoints.reviewChangesAgainstSnapshot({ workspaceId: wsAllowed.id, root: wsRootDir, baseline: baseline.snapshot });
  const sub2 = await reviewWorkflow.submitForReview({
    workSessionId: childSessionId,
    diff: snap2.patch,
    changedFiles: snap2.files,
    message: [
      "## Conclusion",
      "Addressed review feedback in fed.ts and prepared Round 2 for approval.",
      "## Scope",
      "- fed.ts",
      "## Changes",
      "- `fed.ts`: Updated module to verified round-2 implementation — Address reviewer requested changes.",
      "## Verification",
      "- Automated suite: not_run",
      "## Remaining Issues",
      "- None",
      "## Limitations",
      "- None",
      "## Recommended Next Steps",
      "- Approve Round 2 submission.",
    ].join("\n"),
    snapshotKind: snap2.snapshotKind,
    snapshotRef: snap2.snapshotRef,
    snapshotCommit: snap2.snapshotRef,
    continuationBinding: {
      continuationId: fb1.continuationId!,
      feedbackId: fb1.feedbackId!,
      workSessionId: childSessionId,
      expectedClaimOwner: `participant:${partB.participantId}`,
      expectedStatus: ["dispatched"],
    },
  });
  const fb2 = await reviewWorkflow.provideFeedback({
    sessionId: childSessionId,
    submissionId: sub2.submissionId,
    diffSha256: sub2.diffSha256,
    reviewEpoch: sub2.reviewEpoch,
    verdict: "approve",
    comments: "Verified and approved",
    reviewerPrincipalId: partC.participantId,
    invocationOrigin: "authenticated_reviewer",
  });
  assert.equal(fb2.status, "approved");
  assert.equal(store.getClaimForWorkSession(childSessionId)?.status, "completed", "F-024: approval atomically completes claim");

  // 11. Cancellation propagation & quiescence (F-008, F-014)
  const cancelParent = workSessions.create({
    workspaceSessionId: wsAllowed.id,
    submittedBy: `participant:${partA.participantId}`,
    completionPolicy: "webui_approval_required",
  });
  const delCancel = await partATools.call("delegate_subtask", {
    parentWorkSessionId: cancelParent.id,
    task: "Child claimed before parent cancel",
    targetParticipantId: partB.participantId,
  });
  const cancelChildId = delCancel.structuredContent!.childWorkSessionId as string;
  const claimCancelChild = await partBTools.call("claim_assigned_task", { workSessionId: cancelChildId });
  const cancelEnv = claimCancelChild.structuredContent?.envelope as any;
  assert.equal(claimCancelChild.structuredContent?.claimed, true);

  const cancelOut = reviewWorkflow.cancelSession({ sessionId: cancelParent.id, reason: "Operator aborted parent" });
  assert.equal(cancelOut.status, "cancelling");
  assert.equal(workSessions.get(cancelChildId)?.status, "cancelling");

  const childIntents = listPendingCancellationIntentsForParticipant(db, partB.participantId, cancelChildId);
  assert.equal(childIntents.length, 1);

  const ackCancel = await partBTools.call("acknowledge_participant_cancellation", {
    workSessionId: cancelChildId,
    assignmentId: cancelEnv.assignmentId,
    executionGeneration: cancelEnv.executionGeneration,
    cancellationIntentId: childIntents[0]!.id,
    terminationReceiptId: "term_unit_fed_001",
    reason: "Stopped child execution cleanly",
  });
  assert.equal(ackCancel.isError, undefined);
  assert.equal(workSessions.get(cancelChildId)?.status, "cancelled");
  assert.equal(workSessions.get(cancelParent.id)?.status, "cancelled");
  assert.equal(store.getClaimForWorkSession(cancelChildId)?.status, "cancelled");

  // 11b. Expired active lease transitions to `uncertain`, blocking blind re-claim!
  const uncertainParent = workSessions.create({
    workspaceSessionId: wsAllowed.id,
    submittedBy: `participant:${partA.participantId}`,
    completionPolicy: "webui_approval_required",
  });
  const delUncertain = await partATools.call("delegate_subtask", {
    parentWorkSessionId: uncertainParent.id,
    task: "Lease-expiry fencing test",
    targetParticipantId: partB.participantId,
  });
  const uncertainChildId = delUncertain.structuredContent!.childWorkSessionId as string;
  await partBTools.call("claim_assigned_task", { workSessionId: uncertainChildId });
  db.sqlite.prepare("update participant_task_claims set lease_expires_at = '2020-01-01T00:00:00.000Z' where work_session_id = ?").run(uncertainChildId);
  const reclaimUncertain = await partBTools.call("claim_assigned_task", { workSessionId: uncertainChildId });
  assert.equal(reclaimUncertain.isError, true);
  assert.equal(reclaimUncertain.structuredContent?.errorCode, "execution_uncertain");
  assert.equal(store.getClaimForWorkSession(uncertainChildId)?.uncertainTermination, true);

  // 12. Revocation immediately blocks heartbeat, claim, and delegation
  const revokeB = await reviewerTools.call("revoke_participant", {
    participantId: partB.participantId,
    reason: "Operator rotated peer",
  });
  assert.equal(revokeB.isError, undefined);
  assert.equal((revokeB.structuredContent!.participant as ParticipantRecord).enrollmentStatus, "revoked");
  const postRevokeHb = await partBTools.call("participant_heartbeat", {});
  assert.equal(postRevokeHb.isError, true);
  assert.equal(postRevokeHb.structuredContent?.errorCode, "revoked");

  // 13. Graceful leave_participation works for approved participant A
  const leaveA = await partATools.call("leave_participation", { reason: "Shutting down cleanly" });
  assert.equal(leaveA.isError, undefined);
  assert.equal((leaveA.structuredContent!.participant as ParticipantRecord).enrollmentStatus, "revoked");

  // 14. Strict multi_participant_federation receipt validation
  const receipts = new RuntimeQualificationReceiptStore(db.db);
  const receipt = receipts.record({
    kind: "multi_participant_federation",
    buildId: "build-fed-test",
    serverVersion: "1.0.4",
    toolSurfaceVersion: "v1",
    subjectFingerprint: "f".repeat(64),
    status: "passed",
    assuranceClass: "live_server_issued",
    evidence: {
      workerParticipantId: partB.participantId,
      reviewerParticipantId: partC.participantId,
      parentWorkSessionId: parentSession.id,
      childWorkSessionId: childSessionId,
      firstSubmissionId: sub1.submissionId,
      secondSubmissionId: sub2.submissionId,
      selfApprovalRejected: true,
      unauthorizedDelegationRejected: true,
      revocationEnforced: true,
      cancellationPropagated: true,
    },
  });
  assert.equal(receipt.kind, "multi_participant_federation");
  assert.equal(receipt.status, "passed");

  assert.throws(() => receipts.record({
    kind: "multi_participant_federation",
    buildId: "build-fed-test",
    serverVersion: "1.0.4",
    toolSurfaceVersion: "v1",
    subjectFingerprint: "f".repeat(64),
    status: "passed",
    assuranceClass: "live_server_issued",
    evidence: {
      workerParticipantId: partB.participantId,
      reviewerParticipantId: partB.participantId,
      parentWorkSessionId: parentSession.id,
      childWorkSessionId: childSessionId,
      firstSubmissionId: sub1.submissionId,
      secondSubmissionId: sub2.submissionId,
      selfApprovalRejected: true,
      unauthorizedDelegationRejected: true,
      revocationEnforced: true,
      cancellationPropagated: true,
    },
  }), /distinct workerParticipantId and reviewerParticipantId/i);

  assert.equal(typeof verifyParticipantCapabilities, "function");
  assert.equal(typeof createDelegationAuthority, "function");

  console.log("src/participants/federation.test.ts: all Section 14 assertions passed");
} finally {
  db.close();
  acpServer.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(wsRootDir, { recursive: true, force: true });
}
