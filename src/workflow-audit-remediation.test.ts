/**
 * Comprehensive regression & adversarial verification suite for Kontrol's
 * workflow audit remediation (Phases 1–4):
 * - P1: inspect_supervised_work authorization & supervisor-instruction redaction
 *       through real createMcpServer() connections (same/foreign worker, owner
 *       client, foreign client, global/scoped reviewer, task:review & task:execute
 *       participants, peer, anonymous, stale participant credentials)
 * - P2: start_work_session admission (rejects worker, worker-control, PTY-review,
 *       peer, participant, anonymous, authSource-without-principal, foreign lease;
 *       truthful submittedBy)
 * - P2: complete authenticated reviewer attribution on continue_supervised_work
 *       and approve_supervised_work (persisted feedback AND durable events carry
 *       reviewerPrincipalId, reviewerOwnerContextId, actorKind, invocationOrigin)
 * - P2: direct-audit Git-repo deterministic source provenance across >1s delay
 *       + drift detection on 1-byte edit
 * - P2: Mission UI capability projection (inspection-only, transient transport
 *       failure preserving read-only packet, stale async response dropping,
 *       reconnect capability invalidation)
 * - Phase 2/4: unbound worker read/continuation isolation, read-only owner
 *       cannot consume continuations, get_work_session_snapshot worker denial
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "./mcp/workspace-server.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { WorkspaceRegistry } from "./workspaces.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { createAgentRegistryManager } from "./acp-registry.js";
import { createEventStore } from "./event-log.js";
import { createContinuationManager } from "./continuation.js";
import { createReviewWorkflowService } from "./review-workflow.js";
import { createMissionLedger } from "./mission-ledger.js";
import { createSupervisorRuns } from "./supervisor-runs.js";
import { defaultLiveWaiters } from "./bridge/shared.js";
import { createParticipantStore } from "./participants/store.js";
import { createGoalStore } from "./goal-store.js";
import { resolveTestGitIdentity } from "./test-git-identity.js";
import {
  fingerprintToolCatalog,
  TOOL_CATALOG_ACK_CAPABILITY,
  TOOL_CATALOG_ACK_METHOD,
} from "./mcp/tool-catalog-handshake.js";
import type { ConnectionContext } from "./mcp/connection-context.js";
import {
  invalidateMissionCapabilities,
  refreshMission,
} from "./ui/data/mission-hydrator.js";
import { setHydrationHost } from "./ui/data/hydration-host.js";
import { setServerToolHost } from "./ui/server-tool-call.js";
import type { WorkSessionViewState } from "./ui/session-view-types.js";

const tempRoot = mkdtempSync(join(tmpdir(), "kontrol-audit-remediation-"));
const wsRoot = join(tempRoot, "workspace");
const otherWsRoot = join(tempRoot, "other-workspace");
const gitWsRoot = join(tempRoot, "git-workspace");
const stateDir = join(tempRoot, "state");
mkdirSync(wsRoot, { recursive: true });
mkdirSync(otherWsRoot, { recursive: true });
mkdirSync(gitWsRoot, { recursive: true });
mkdirSync(stateDir, { recursive: true });
writeFileSync(join(wsRoot, "app.ts"), "export const v = 1;\n");
writeFileSync(join(otherWsRoot, "other.ts"), "export const o = 1;\n");
writeFileSync(join(gitWsRoot, "service.ts"), "export const answer = 42;\n");

// Initialize a real Git repo for Git-backed direct-audit provenance testing.
const gitIdentity = resolveTestGitIdentity();
execFileSync("git", ["init", "-q"], { cwd: gitWsRoot });
execFileSync("git", ["config", "user.name", gitIdentity.name], { cwd: gitWsRoot });
execFileSync("git", ["config", "user.email", gitIdentity.email], { cwd: gitWsRoot });
execFileSync("git", ["add", "service.ts"], { cwd: gitWsRoot });
execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "initial"], { cwd: gitWsRoot });

const config = loadConfig({
  KONTROL_CONFIG_DIR: join(tempRoot, "cfg"),
  KONTROL_ALLOWED_ROOTS: [wsRoot, otherWsRoot, gitWsRoot].join(","),
  KONTROL_STATE_DIR: stateDir,
  KONTROL_WORKTREE_ROOT: join(tempRoot, "worktrees"),
  KONTROL_AUTH_MODE: "tunnel",
  KONTROL_TUNNEL_REVIEWER_SECRET: "r".repeat(40),
  KONTROL_ACP_ENABLED: "true",
  KONTROL_POLICY_MODE: "allow",
  KONTROL_GOALS: "1",
  KONTROL_LOG_LEVEL: "error",
  KONTROL_TOOL_MODE: "full",
});

const db = openDatabase(stateDir);
const workspaces = new WorkspaceRegistry(config);
const reviewCheckpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(tempRoot, "snaps") });
const processSessions = new ProcessSessionManager({ childEnvironmentAllowlist: [] });
const workSessions = createWorkSessionManager(db);
const agentRegistry = createAgentRegistryManager(db);
const eventStore = createEventStore(db);
const continuationManager = createContinuationManager(db);
const missionLedger = createMissionLedger(db);
const supervisorRuns = createSupervisorRuns(db);
const goalStore = createGoalStore(db);
const reviewWorkflow = createReviewWorkflowService({
  workSessions,
  agentRegistry,
  continuationManager,
  eventStore,
  db,
  workspaces,
  reviewCheckpoints,
  missionLedger,
});

const opened = await workspaces.openWorkspace({ path: wsRoot, mode: "checkout" });
const workspaceId = opened.workspace.id;
const openedOther = await workspaces.openWorkspace({ path: otherWsRoot, mode: "checkout" });
const otherWorkspaceId = openedOther.workspace.id;
const openedGit = await workspaces.openWorkspace({ path: gitWsRoot, mode: "checkout" });
const gitWorkspaceId = openedGit.workspace.id;
const nowIso = new Date().toISOString();
for (const [id, root] of [[workspaceId, wsRoot], [otherWorkspaceId, otherWsRoot], [gitWorkspaceId, gitWsRoot]] as const) {
  db.sqlite.prepare(
    "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'checkout', 'false', ?, ?)",
  ).run(id, root, nowIso, nowIso);
}

// Seed real persisted federated participants (task:review and task:execute).
const participantStore = createParticipantStore(db);
const reviewReq = participantStore.requestEnrollment({
  displayName: "Review Participant",
  principalId: "participant:part_reviewer",
  transportType: "mcp_only",
  advertisedCapabilities: ["workspace:inspect", "task:review"],
});
participantStore.approveEnrollment({
  participantId: reviewReq.participantId,
  grantedCapabilities: ["workspace:inspect", "task:review"],
  workspaceScopeKind: "selected",
  allowedWorkspaceIds: [workspaceId],
});
const reviewParticipant = participantStore.get(reviewReq.participantId)!;
const executeReq = participantStore.requestEnrollment({
  displayName: "Execute Participant",
  principalId: "participant:part_executor",
  transportType: "mcp_only",
  advertisedCapabilities: ["workspace:inspect", "task:execute"],
});
participantStore.approveEnrollment({
  participantId: executeReq.participantId,
  grantedCapabilities: ["workspace:inspect", "task:execute"],
  workspaceScopeKind: "selected",
  allowedWorkspaceIds: [workspaceId],
});
const executeParticipant = participantStore.get(executeReq.participantId)!;

async function createProductionActor(
  name: string,
  connectionContext: ConnectionContext,
  options: { acknowledgeFullCatalog?: boolean } = {},
) {
  const server = createMcpServer(
    config,
    workspaces,
    reviewCheckpoints,
    processSessions,
    workSessions,
    agentRegistry,
    eventStore,
    continuationManager,
    undefined,
    undefined,
    undefined,
    undefined,
    missionLedger,
    connectionContext,
    reviewWorkflow,
    defaultLiveWaiters,
    undefined,
    supervisorRuns,
    undefined,
    undefined,
    db,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined,
    goalStore,
  );
  const client = new Client(
    { name, version: "1.0.0" },
    options.acknowledgeFullCatalog
      ? { capabilities: { extensions: { [TOOL_CATALOG_ACK_CAPABILITY]: { contractVersion: 1 } } } }
      : undefined,
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  if (options.acknowledgeFullCatalog) {
    const listed = await client.listTools();
    const fp = fingerprintToolCatalog({ tools: listed.tools })!;
    await client.notification({
      method: TOOL_CATALOG_ACK_METHOD,
      params: {
        contractVersion: 1,
        serverVersion: client.getServerVersion()!.version,
        hostCatalogSha256: fp.sha256,
        hostToolCount: fp.toolCount,
      },
    } as never);
  }
  return { server, client, connectionContext };
}

const actors: Array<{ server: ReturnType<typeof createMcpServer>; client: Client }> = [];
try {
  // Seed a mission-bearing work session owned by principal "native-reviewer-1".
  const snap = (await reviewCheckpoints.reviewChanges({ workspaceId, root: wsRoot, since: "workspace_open", markReviewed: false })).snapshot!;
  const missionSession = workSessions.create({
    workspaceSessionId: workspaceId,
    submittedBy: "native-reviewer-1",
    completionPolicy: "reviewer_approval_required",
    workflowMode: "kontrol_enforced",
    ownerContextId: "v2:principal:native-reviewer-1",
    principalId: "native-reviewer-1",
  });
  const mission = missionLedger.createMission({
    workSessionId: missionSession.id,
    workspaceSessionId: workspaceId,
    objective: "Verify mission authorization and native reviewer attribution",
    supervisorInstructions: "SUPERVISOR_ONLY_SECRET_INSTRUCTION",
    acceptanceCriteria: [
      { id: "c1", description: "Manual check", verificationType: "manual_review", priority: "required" },
    ],
    baselineKind: snap.kind,
    baselineRef: snap.ref,
  });
  await reviewWorkflow.submitForReview({
    workSessionId: missionSession.id,
    snapshotKind: snap.kind,
    snapshotRef: snap.ref,
    diff: "",
  });

  // ── 1. inspect_supervised_work full production authorization matrix ──
  const sameSessionWorker = await createProductionActor("same-worker", {
    authenticatedRole: "worker",
    authSource: "worker_token",
    effectiveMcpProfile: "worker",
    authenticatedPrincipalId: `worker-work-session:${missionSession.id}`,
    workSessionId: missionSession.id,
    workspaceSessionId: workspaceId,
    mcpSessionId: "mcp-same-worker",
  });
  const foreignSessionWorker = await createProductionActor("foreign-worker", {
    authenticatedRole: "worker",
    authSource: "worker_token",
    effectiveMcpProfile: "worker",
    authenticatedPrincipalId: "worker-work-session:wsess_other",
    workSessionId: "wsess_other",
    workspaceSessionId: otherWorkspaceId,
    mcpSessionId: "mcp-foreign-worker",
  });
  const unboundWorker = await createProductionActor("unbound-worker", {
    authenticatedRole: "worker",
    authSource: "worker_token",
    effectiveMcpProfile: "worker",
    authenticatedPrincipalId: "worker-work-session:unbound",
    mcpSessionId: "mcp-unbound-worker",
  });
  const workerControlActor = await createProductionActor("worker-control", {
    authenticatedRole: "worker",
    authSource: "worker_token",
    authenticatedPrincipalId: `worker-work-session:${missionSession.id}`,
    workSessionId: missionSession.id,
    workspaceSessionId: workspaceId,
    workerControlBinding: { kind: "acp", bindingId: "wc_1", runId: "run_1", attemptNumber: 1, agentId: "codex" },
    mcpSessionId: "mcp-worker-control",
  });
  const ptyReviewActor = await createProductionActor("pty-review", {
    authenticatedRole: "worker",
    authSource: "worker_token",
    authenticatedPrincipalId: `worker-work-session:${missionSession.id}`,
    workSessionId: missionSession.id,
    workspaceSessionId: workspaceId,
    agentPtyReviewBinding: { bindingId: "pty_1", processSessionId: "proc_1", processGeneration: 1 },
    mcpSessionId: "mcp-pty-review",
  });
  const foreignClient = await createProductionActor("foreign-client", {
    authenticatedRole: "client",
    authSource: "oauth",
    authenticatedPrincipalId: "foreign-principal",
    trustedOwnerContextId: "v2:principal:foreign-principal",
    mcpSessionId: "mcp-foreign-client",
  });
  const ownerClient = await createProductionActor("owner-client", {
    authenticatedRole: "client",
    authSource: "oauth",
    authenticatedPrincipalId: "native-reviewer-1",
    trustedOwnerContextId: "v2:principal:native-reviewer-1",
    mcpSessionId: "mcp-owner-client",
  });
  const readOnlyOwnerRecovery = await createProductionActor("owner-recovery", {
    authenticatedRole: "client",
    authSource: "oauth",
    authenticatedPrincipalId: "native-reviewer-1",
    trustedOwnerContextId: "v2:principal:other-tab-context",
    mcpSessionId: "mcp-owner-recovery",
  });
  const oauthWithoutPrincipal = await createProductionActor("oauth-no-principal", {
    authenticatedRole: "client",
    authSource: "oauth",
    mcpSessionId: "mcp-oauth-no-principal",
  });
  const scopedReviewer = await createProductionActor(
    "scoped-reviewer",
    {
      authenticatedRole: "reviewer",
      authSource: "oauth",
      authenticatedPrincipalId: "native-reviewer-1",
      trustedOwnerContextId: "v2:principal:native-reviewer-1",
      mcpSessionId: "mcp-scoped-reviewer",
    },
    { acknowledgeFullCatalog: true },
  );
  const globalReviewer = await createProductionActor(
    "global-reviewer",
    {
      authenticatedRole: "reviewer",
      authSource: "tunnel_reviewer",
      authenticatedPrincipalId: "global-tunnel-reviewer",
      globalRecoveryCapability: true,
      mcpSessionId: "mcp-global-reviewer",
    },
    { acknowledgeFullCatalog: true },
  );
  const reviewParticipantActor = await createProductionActor("review-participant", {
    authenticatedRole: "client",
    authenticatedPrincipalId: reviewParticipant.principalId,
    authenticatedParticipant: {
      participantId: reviewParticipant.participantId,
      principalId: reviewParticipant.principalId,
      transportType: reviewParticipant.transportType,
      credentialGeneration: reviewParticipant.credentialGeneration,
      effectiveCapabilities: reviewParticipant.effectiveCapabilities,
      workspaceScope: reviewParticipant.workspaceScope,
    },
    mcpSessionId: "mcp-part-rev",
  });
  const staleParticipantActor = await createProductionActor("stale-participant", {
    authenticatedRole: "client",
    authenticatedPrincipalId: reviewParticipant.principalId,
    authenticatedParticipant: {
      participantId: reviewParticipant.participantId,
      principalId: reviewParticipant.principalId,
      transportType: reviewParticipant.transportType,
      credentialGeneration: reviewParticipant.credentialGeneration + 99, // stale/mismatched generation!
      effectiveCapabilities: reviewParticipant.effectiveCapabilities,
      workspaceScope: reviewParticipant.workspaceScope,
    },
    mcpSessionId: "mcp-part-stale",
  });
  const executeParticipantActor = await createProductionActor("exec-participant", {
    authenticatedRole: "client",
    authenticatedPrincipalId: executeParticipant.principalId,
    authenticatedParticipant: {
      participantId: executeParticipant.participantId,
      principalId: executeParticipant.principalId,
      transportType: executeParticipant.transportType,
      credentialGeneration: executeParticipant.credentialGeneration,
      effectiveCapabilities: executeParticipant.effectiveCapabilities,
      workspaceScope: executeParticipant.workspaceScope,
    },
    mcpSessionId: "mcp-part-exec",
  });
  const peerActor = await createProductionActor("peer-actor", {
    authenticatedRole: "peer",
    authSource: "peer_token",
    authenticatedPrincipalId: "peer:p1",
    peerCapabilities: ["workspace:inspect"],
    peerGrantedRoots: [wsRoot],
    mcpSessionId: "mcp-peer",
  });
  const anonymousClient = await createProductionActor("anon-client", {
    authenticatedRole: "client",
    authSource: "anonymous",
    mcpSessionId: "mcp-anon",
  });

  actors.push(
    sameSessionWorker,
    foreignSessionWorker,
    unboundWorker,
    workerControlActor,
    ptyReviewActor,
    foreignClient,
    ownerClient,
    readOnlyOwnerRecovery,
    oauthWithoutPrincipal,
    scopedReviewer,
    globalReviewer,
    reviewParticipantActor,
    staleParticipantActor,
    executeParticipantActor,
    peerActor,
    anonymousClient,
  );

  // Every denied actor MUST be rejected and NEVER leak supervisorInstructions!
  for (const [label, actor] of [
    ["same-session worker", sameSessionWorker],
    ["foreign-session worker", foreignSessionWorker],
    ["unbound worker", unboundWorker],
    ["worker-control", workerControlActor],
    ["pty-review", ptyReviewActor],
    ["foreign client", foreignClient],
    ["task:review participant", reviewParticipantActor],
    ["stale participant", staleParticipantActor],
    ["task:execute participant", executeParticipantActor],
    ["peer", peerActor],
    ["anonymous client", anonymousClient],
  ] as const) {
    const res = await actor.client.callTool({
      name: "inspect_supervised_work",
      arguments: { workSessionId: missionSession.id },
    });
    assert.equal(res.isError, true, `${label} must NOT inspect supervised mission packet`);
    assert.doesNotMatch(JSON.stringify(res), /SUPERVISOR_ONLY_SECRET_INSTRUCTION/,
      `${label} must never receive supervisorInstructions`);
  }

  // Owner-scoped client: allowed summary with REDACTED supervisorInstructions and read-only capabilities; denied full.
  const ownerSummary = await ownerClient.client.callTool({
    name: "inspect_supervised_work",
    arguments: { workSessionId: missionSession.id, detail: "summary" },
  });
  assert.notEqual(ownerSummary.isError, true, "owner-scoped client can recover summary mission state");
  assert.doesNotMatch(JSON.stringify(ownerSummary), /SUPERVISOR_ONLY_SECRET_INSTRUCTION/,
    "owner summary must redact supervisor-only instructions");
  const ownerCaps = (ownerSummary.structuredContent as { capabilities?: { canInspect: boolean; canVerify: boolean; canContinue: boolean; canApprove: boolean } }).capabilities;
  assert.equal(ownerCaps?.canInspect, true);
  assert.equal(ownerCaps?.canVerify, false);
  assert.equal(ownerCaps?.canContinue, false);
  assert.equal(ownerCaps?.canApprove, false);

  const ownerFull = await ownerClient.client.callTool({
    name: "inspect_supervised_work",
    arguments: { workSessionId: missionSession.id, detail: "full" },
  });
  assert.equal(ownerFull.isError, true, "full-history mission inspection is reviewer-only");

  // Both scoped and global reviewers can inspect full packet with authoritative capabilities.
  for (const [label, rev] of [["scoped reviewer", scopedReviewer], ["global reviewer", globalReviewer]] as const) {
    const revFull = await rev.client.callTool({
      name: "inspect_supervised_work",
      arguments: { workSessionId: missionSession.id, detail: "full" },
    });
    assert.notEqual(revFull.isError, true, `${label} can inspect full mission packet`);
    const revCaps = (revFull.structuredContent as { capabilities?: { canInspect: boolean; canVerify: boolean; canContinue: boolean; canApprove: boolean } }).capabilities;
    assert.equal(revCaps?.canInspect, true);
    assert.equal(revCaps?.canVerify, true, `${label} with acknowledged full catalog has canVerify=true`);
    assert.equal(revCaps?.canContinue, true, `${label} with acknowledged full catalog has canContinue=true`);
    assert.equal(revCaps?.canApprove, true, `${label} with acknowledged full catalog has canApprove=true`);
  }

  // Unbound worker must fail closed on work-session read & snapshot tools.
  const unboundRead = await unboundWorker.client.callTool({
    name: "get_work_session",
    arguments: { sessionId: missionSession.id },
  });
  assert.equal(unboundRead.isError, true, "unbound worker connection must not read arbitrary work sessions");
  const workerSnap = await sameSessionWorker.client.callTool({
    name: "get_work_session_snapshot",
    arguments: { sessionId: missionSession.id },
  });
  assert.equal(workerSnap.isError, true, "worker must not invoke get_work_session_snapshot");

  // ── 2. start_work_session admission & truthful submittedBy ──
  const sessionsBefore = (db.sqlite.prepare("select count(*) as c from work_sessions").get() as { c: number }).c;
  for (const [label, actor] of [
    ["same-session worker", sameSessionWorker],
    ["foreign worker", foreignSessionWorker],
    ["worker-control", workerControlActor],
    ["pty-review", ptyReviewActor],
    ["peer", peerActor],
    ["task:review participant", reviewParticipantActor],
    ["task:execute participant", executeParticipantActor],
    ["anonymous client", anonymousClient],
    ["oauth without principal", oauthWithoutPrincipal],
  ] as const) {
    const res = await actor.client.callTool({
      name: "start_work_session",
      arguments: { workspaceId },
    });
    assert.equal(res.isError, true, `${label} must be rejected by start_work_session`);
  }
  const sessionsAfterDenials = (db.sqlite.prepare("select count(*) as c from work_sessions").get() as { c: number }).c;
  assert.equal(sessionsAfterDenials, sessionsBefore, "rejected start_work_session calls must create zero sessions");

  const createdByOwner = await scopedReviewer.client.callTool({
    name: "start_work_session",
    arguments: { workspaceId, title: "Authorized direct session" },
  });
  assert.notEqual(createdByOwner.isError, true, `authorized reviewer can call start_work_session: ${JSON.stringify(createdByOwner)}`);
  const createdSessionId = (createdByOwner.structuredContent as { sessionId: string }).sessionId;
  const createdSession = workSessions.get(createdSessionId)!;
  assert.equal(createdSession.submittedBy, "native-reviewer-1", "start_work_session must record truthful principal");
  assert.notEqual(createdSession.submittedBy, "cli");
  assert.notEqual(createdSession.submittedBy, "oauth");

  // ── 3. Native mission reviewer attribution (continue + approve) & durable events ──
  const contRes = await scopedReviewer.client.callTool({
    name: "continue_supervised_work",
    arguments: {
      workSessionId: missionSession.id,
      comments: "Address follow-up item.",
      findings: [{
        id: "f-native-1",
        severity: "high",
        scope: "in_scope",
        disposition: "blocking",
        category: "correctness",
        description: "Needs follow-up adjustment.",
        requiredAction: "Update app.ts",
      }],
      workOrder: {
        objectiveForThisTurn: "Complete follow-up",
        requiredFindingIds: ["f-native-1"],
        requiredActions: ["Update app.ts"],
        requiredVerification: ["Manual review"],
      },
    },
  });
  assert.notEqual(contRes.isError, true, `continue_supervised_work should succeed: ${JSON.stringify(contRes)}`);
  const contId = (contRes.structuredContent as { continuationId?: string }).continuationId!;
  assert.ok(contId, "continue_supervised_work must create a continuation");

  // Read-only owner-recovery client cannot consume a continuation via mark_continuation_consumed.
  const readOnlyConsume = await readOnlyOwnerRecovery.client.callTool({
    name: "mark_continuation_consumed",
    arguments: { continuationId: contId },
  });
  assert.equal(readOnlyConsume.isError, true, "read-only owner recovery cannot mutate/consume continuations");

  const contFeedback = workSessions.getLatestFeedback(missionSession.id)!;
  assert.equal(contFeedback.reviewerId, "native-reviewer-1",
    "continue_supervised_work must record authenticated reviewer principal");
  const contEvents = eventStore.getEventsForSession(missionSession.id).filter((e) => e.type === "review.feedback.provided");
  const lastContEvent = contEvents[contEvents.length - 1]!;
  assert.equal(lastContEvent.payload.reviewerPrincipalId, "native-reviewer-1");
  assert.equal(lastContEvent.payload.reviewerOwnerContextId, "v2:principal:native-reviewer-1");
  assert.equal(lastContEvent.payload.actorKind, "authenticated_human_reviewer");
  assert.equal(lastContEvent.payload.invocationOrigin, "internal_supervisor");

  // Resubmit and approve through native approve_supervised_work.
  const submitted2 = await reviewWorkflow.submitForReview({
    workSessionId: missionSession.id,
    snapshotKind: snap.kind,
    snapshotRef: snap.ref,
    diff: "",
  });
  const sub2 = workSessions.getLatestSubmission(missionSession.id)!;
  assert.equal(sub2.id, submitted2.submissionId);
  missionLedger.recordReviewerEvidence(mission.id, [{
    criterionId: "c1",
    submissionId: sub2.id,
    reviewEpoch: sub2.reviewEpoch,
    snapshotKind: snap.kind,
    snapshotRef: snap.ref,
    status: "passed",
  }, {
    findingId: "f-native-1",
    submissionId: sub2.id,
    reviewEpoch: sub2.reviewEpoch,
    snapshotKind: snap.kind,
    snapshotRef: snap.ref,
    status: "passed",
  }]);
  const approveRes = await scopedReviewer.client.callTool({
    name: "approve_supervised_work",
    arguments: {
      workSessionId: missionSession.id,
      findingUpdates: [{ id: "f-native-1", status: "claimed_resolved" }],
      comments: "Verified natively.",
    },
  });
  assert.notEqual(approveRes.isError, true, `approve_supervised_work should succeed: ${JSON.stringify(approveRes)}`);
  const approveFeedback = workSessions.getLatestFeedback(missionSession.id)!;
  assert.equal(approveFeedback.verdict, "approve");
  assert.equal(approveFeedback.reviewerId, "native-reviewer-1",
    "approve_supervised_work must record actual authenticated reviewer principal, NOT hardcoded 'webui'");
  assert.notEqual(approveFeedback.reviewerId, "webui");
  const allEvents = eventStore.getEventsForSession(missionSession.id);
  const approveFeedbackEvent = [...allEvents].reverse().find((e) => e.type === "review.feedback.provided")!;
  assert.equal(approveFeedbackEvent.payload.reviewerPrincipalId, "native-reviewer-1");
  assert.equal(approveFeedbackEvent.payload.actorKind, "authenticated_human_reviewer");
  assert.equal(approveFeedbackEvent.payload.invocationOrigin, "internal_supervisor");
  const approvedTerminalEvent = [...allEvents].reverse().find((e) => e.type === "agent.run.approved")!;
  assert.equal(approvedTerminalEvent.payload.reviewerPrincipalId, "native-reviewer-1");
  assert.equal(approvedTerminalEvent.payload.invocationOrigin, "internal_supervisor");

  // ── 4. Real Git-repo direct-audit deterministic source provenance across >1s delay ──
  {
    const begunGitAudit = await scopedReviewer.client.callTool({
      name: "begin_direct_audit",
      arguments: {
        workspaceId: gitWorkspaceId,
        task: "Audit service.ts in real Git repository",
        requiredComponents: ["service.ts"],
      },
    });
    assert.notEqual(begunGitAudit.isError, true, `Git begin_direct_audit must succeed: ${JSON.stringify(begunGitAudit)}`);
    const gitAuditSc = begunGitAudit.structuredContent as { sessionId: string; sourceKind: string; sourceRef: string };
    assert.equal(gitAuditSc.sourceKind, "git");
    assert.ok(gitAuditSc.sourceRef.length >= 40, "Git baseline ref must be an immutable commit SHA");

    // Wait >1 second so wall-clock timestamps tick over: unchanged Git working tree
    // MUST still produce the EXACT SAME immutable snapshot SHA!
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const readRes = await scopedReviewer.client.callTool({
      name: "read",
      arguments: { workspaceId: gitWorkspaceId, path: "service.ts" },
    });
    assert.notEqual(readRes.isError, true);

    const covRes = await scopedReviewer.client.callTool({
      name: "update_audit_coverage",
      arguments: {
        sessionId: gitAuditSc.sessionId,
        updates: [{ area: "service.ts", status: "inspected", evidenceReferences: ["service.ts:1"] }],
      },
    });
    assert.notEqual(covRes.isError, true, `Git audit coverage update must succeed: ${JSON.stringify(covRes)}`);

    const completeRes = await scopedReviewer.client.callTool({
      name: "complete_direct_audit",
      arguments: {
        sessionId: gitAuditSc.sessionId,
        reportSummary: "Inspected service.ts cleanly across time boundary.",
        findings: [],
      },
    });
    assert.notEqual(completeRes.isError, true,
      `Git direct audit must accept deterministic source-stamped inspection events across >1s delay: ${JSON.stringify(completeRes)}`);

    // Prove 1-byte source drift STILL produces a different Git snapshot SHA!
    writeFileSync(join(gitWsRoot, "service.ts"), "export const answer = 43;\n");
    const driftedSnap = await reviewCheckpoints.captureCurrentSnapshot!({ workspaceId: gitWorkspaceId, root: gitWsRoot });
    assert.notEqual(driftedSnap.ref, gitAuditSc.sourceRef,
      "1-byte working-tree edit must produce a distinct Git snapshot SHA");
  }

  // ── 5. Mission UI capability projection, transient transport errors & stale responses ──
  {
    let renderCount = 0;
    const inspectOnlyPacket = {
      mission: { id: mission.id, objective: "Inspect only" },
      criteria: [],
      criterionStates: [],
      findings: [],
      workOrders: [],
      evidence: [],
      completionReports: [],
      approval: { allowed: true, reasons: [] },
    };

    // 5a: Inspection-only connection (canInspect=true, canVerify/canContinue/canApprove=false).
    const inspectOnlyApp = {
      callServerTool: async () => ({
        isError: false,
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          packet: inspectOnlyPacket,
          capabilities: {
            missionExists: true,
            canInspect: true,
            canVerify: false,
            canContinue: false,
            canApprove: false,
            reason: "Inspection-only owner surface.",
          },
        },
      }),
    };
    setServerToolHost({ getApp: () => inspectOnlyApp as never, reconnect: async () => undefined });
    setHydrationHost({
      getApp: () => inspectOnlyApp as never,
      scheduleRender: () => { renderCount++; },
    } as never);
    const view = { workSessionId: missionSession.id, missionLoading: true } as unknown as WorkSessionViewState;
    await refreshMission(view);
    assert.ok(view.mission, "inspection-only connection keeps readable mission packet");
    assert.equal(view.missionCapabilities?.canInspect, true);
    assert.equal(view.missionCapabilities?.canVerify, false);
    assert.equal(view.missionCapabilities?.canContinue, false);
    assert.equal(view.missionCapabilities?.canApprove, false);
    assert.equal(view.missionControlsAvailable, false);

    // 5b: Transient transport error MUST preserve read-only view.mission while disabling mutation controls.
    const transportErrApp = {
      callServerTool: async () => { throw new Error("network timeout"); },
    };
    setServerToolHost({ getApp: () => transportErrApp as never, reconnect: async () => undefined });
    setHydrationHost({ getApp: () => transportErrApp as never, scheduleRender: () => { renderCount++; } } as never);
    await refreshMission(view);
    assert.ok(view.mission, "transient transport error must not wipe already-loaded read-only mission packet");
    assert.equal(view.missionErrorKind, "transport");
    assert.equal(view.missionControlsAvailable, false);

    // 5c: Stale async response after reconnect/invalidation or session switch MUST be dropped!
    let resolveSlow!: (v: unknown) => void;
    const slowApp = {
      callServerTool: () => new Promise((resolve) => { resolveSlow = resolve; }),
    };
    setServerToolHost({ getApp: () => slowApp as never, reconnect: async () => undefined });
    setHydrationHost({ getApp: () => slowApp as never, scheduleRender: () => { renderCount++; } } as never);
    const inFlight = refreshMission(view);
    invalidateMissionCapabilities(view, "Reconnected to new generation.");
    resolveSlow({
      isError: false,
      content: [{ type: "text", text: "stale" }],
      structuredContent: {
        packet: inspectOnlyPacket,
        capabilities: { missionExists: true, canInspect: true, canVerify: true, canContinue: true, canApprove: true },
      },
    });
    await inFlight;
    assert.equal(view.missionCapabilities?.canApprove, false,
      "stale async response must not restore pre-reconnect mutation capabilities");

    // 5d: Forbidden / unauthorized error clears view.mission and classifies errorKind.
    const forbiddenApp = {
      callServerTool: async () => ({
        isError: true,
        content: [{ type: "text", text: "Forbidden: tool 'inspect_supervised_work' is outside this connection's capability profile." }],
      }),
    };
    setServerToolHost({ getApp: () => forbiddenApp as never, reconnect: async () => undefined });
    setHydrationHost({ getApp: () => forbiddenApp as never, scheduleRender: () => { renderCount++; } } as never);
    await refreshMission(view);
    assert.equal(view.mission, undefined, "unauthorized mission access must clear stale mission panel state");
    assert.equal(view.missionErrorKind, "unauthorized");
    assert.equal(view.missionControlsAvailable, false);
    assert.match(view.missionControlsUnavailableReason ?? "", /Mission controls are unavailable on this connection surface/i);
    assert.ok(renderCount > 0);
  }

  // ── 6. Adversarial regression checks (ADV-01, ADV-02, ADV-03, ADV-05, ADV-06) ──
  {
    // ADV-01: Worker cannot self-acknowledge ACP run output, and worker reads
    // of get_acp_run_output must NOT advance reportDeliveryState.
    const advRunSession = workSessions.create({
      workspaceSessionId: workspaceId,
      submittedBy: "native-reviewer-1",
      principalId: "native-reviewer-1",
      ownerContextId: "v2:principal:native-reviewer-1",
      completionPolicy: "reviewer_approval_required",
    });
    const advRun = agentRegistry.createRun({
      agentName: "codex",
      workSessionId: advRunSession.id,
      workspaceSessionId: workspaceId,
      inputTask: "Implement feature",
    });
    const reportText = "Worker final report body";
    agentRegistry.updateRun(advRun.runId, {
      status: "completed",
      outputJson: JSON.stringify({ output: reportText }),
      outputPreview: reportText,
      reportDeliveryState: "execution_completed",
      reportDeliveredBytes: 0,
    });
    const advWorker = await createProductionActor("adv-worker-ack", {
      authenticatedRole: "worker",
      authSource: "worker_token",
      effectiveMcpProfile: "worker",
      authenticatedPrincipalId: `worker-work-session:${advRunSession.id}`,
      workSessionId: advRunSession.id,
      workspaceSessionId: workspaceId,
      mcpSessionId: "mcp-adv-worker-ack",
    });
    actors.push(advWorker);
    const readOut = await advWorker.client.callTool({
      name: "get_acp_run_output",
      arguments: { runId: advRun.runId, offset: 0, limit: 16384 },
    });
    assert.notEqual(readOut.isError, true, "worker can still inspect its own run output");
    const runAfterWorkerRead = agentRegistry.getRun(advRun.runId)!;
    assert.equal(runAfterWorkerRead.reportDeliveryState, "execution_completed",
      "ADV-01: worker get_acp_run_output must NOT advance reportDeliveryState to report_delivered");
    const sha = (readOut.structuredContent as { contentSha256: string }).contentSha256;
    const selfAck = await advWorker.client.callTool({
      name: "acknowledge_acp_run_output",
      arguments: { runId: advRun.runId, contentSha256: sha },
    });
    assert.equal(selfAck.isError, true, "ADV-01: worker must NOT self-acknowledge ACP run output");
    assert.equal(agentRegistry.getRun(advRun.runId)!.reportAcknowledgedSha256, undefined);

    // ADV-02: Worker cannot read another workspace's goal or project skills.
    goalStore.createGoal({ workspaceId: otherWorkspaceId, objective: "SECRET_OTHER_WORKSPACE_GOAL" });
    const crossGoal = await advWorker.client.callTool({
      name: "get_goal",
      arguments: { workspaceId: otherWorkspaceId },
    });
    assert.equal(crossGoal.isError, true, "ADV-02: worker must not read another workspace's goal");
    assert.doesNotMatch(JSON.stringify(crossGoal), /SECRET_OTHER_WORKSPACE_GOAL/);
    const crossSkills = await advWorker.client.callTool({
      name: "search_skills",
      arguments: { query: "", workspaceId: otherWorkspaceId },
    });
    assert.equal(crossSkills.isError, true, "ADV-02: worker must not search skills in another workspace");

    // ADV-03: Released or expired checkout lease must fail closed in assertWorkerSessionBinding.
    const leaseSession = workSessions.create({
      workspaceSessionId: workspaceId,
      submittedBy: "native-reviewer-1",
      principalId: "native-reviewer-1",
      ownerContextId: "v2:principal:native-reviewer-1",
      completionPolicy: "reviewer_approval_required",
    });
    const acquired = workSessions.acquireWorkspaceLease({
      canonicalRoot: wsRoot,
      workspaceSessionId: workspaceId,
      workSessionId: leaseSession.id,
      ttlMs: 60_000,
    });
    assert.equal(acquired.acquired, true);
    const leasedWorker = await createProductionActor("adv-leased-worker", {
      authenticatedRole: "worker",
      authSource: "worker_token",
      effectiveMcpProfile: "worker",
      authenticatedPrincipalId: `worker-work-session:${leaseSession.id}`,
      workSessionId: leaseSession.id,
      workspaceSessionId: workspaceId,
      workspaceLeaseNonce: acquired.lease!.leaseNonce,
      mcpSessionId: "mcp-adv-leased-worker",
    });
    actors.push(leasedWorker);
    // Release the lease -> worker holding stale nonce MUST fail closed on submit_for_review and update_audit_coverage!
    assert.equal(workSessions.releaseWorkspaceLeaseForSession(leaseSession.id, acquired.lease!.leaseNonce), true);
    const staleSubmit = await leasedWorker.client.callTool({
      name: "submit_for_review",
      arguments: { sessionId: leaseSession.id, message: "attempt after lease release" },
    });
    assert.equal(staleSubmit.isError, true, "ADV-03: worker with released lease must fail closed on submit_for_review");
    const staleCov = await leasedWorker.client.callTool({
      name: "update_audit_coverage",
      arguments: { sessionId: leaseSession.id, updates: [{ area: "app.ts", status: "in_progress" }] },
    });
    assert.equal(staleCov.isError, true, "ADV-03: worker with released lease must fail closed on update_audit_coverage");

    // ADV-06: begin_direct_audit rejects a workspace actively leased by a foreign principal,
    // and stateless callers (mcpSessionId omitted) do not share DEFAULT_WORKSPACE_SESSION_ID.
    const foreignLeaseSession = workSessions.create({
      workspaceSessionId: otherWorkspaceId,
      submittedBy: "other-owner",
      principalId: "other-owner",
      ownerContextId: "v2:principal:other-owner",
      completionPolicy: "reviewer_approval_required",
    });
    const otherLease = workSessions.acquireWorkspaceLease({
      canonicalRoot: otherWsRoot,
      workspaceSessionId: otherWorkspaceId,
      workSessionId: foreignLeaseSession.id,
      ttlMs: 60_000,
    });
    assert.equal(otherLease.acquired, true);
    const foreignLeaseAudit = await scopedReviewer.client.callTool({
      name: "begin_direct_audit",
      arguments: { workspaceId: otherWorkspaceId, task: "Audit leased by someone else" },
    });
    assert.equal(foreignLeaseAudit.isError, true, "ADV-06: begin_direct_audit must reject workspace leased by another principal");
    workSessions.releaseWorkspaceLeaseForSession(foreignLeaseSession.id, otherLease.lease!.leaseNonce);

    const statelessA = await createProductionActor("stateless-a", {
      authenticatedRole: "reviewer",
      authSource: "oauth",
      authenticatedPrincipalId: "stateless-principal-a",
      trustedOwnerContextId: "v2:principal:stateless-principal-a",
    });
    const statelessB = await createProductionActor("stateless-b", {
      authenticatedRole: "reviewer",
      authSource: "oauth",
      authenticatedPrincipalId: "stateless-principal-b",
      trustedOwnerContextId: "v2:principal:stateless-principal-b",
    });
    actors.push(statelessA, statelessB);
    const auditA = await statelessA.client.callTool({
      name: "begin_direct_audit",
      arguments: { workspaceId, task: "Stateless A audit", requiredComponents: ["app.ts"] },
    });
    const auditB = await statelessB.client.callTool({
      name: "begin_direct_audit",
      arguments: { workspaceId, task: "Stateless B audit", requiredComponents: ["app.ts"] },
    });
    assert.notEqual(auditA.isError, true);
    assert.notEqual(auditB.isError, true);
    const sidA = (auditA.structuredContent as { sessionId: string }).sessionId;
    const sidB = (auditB.structuredContent as { sessionId: string }).sessionId;
    assert.equal(workspaces.getCurrentWorkSessionId(workspaceId, "v2:principal:stateless-principal-a"), sidA,
      "ADV-06: stateless caller A keeps its own scoped active session");
    assert.equal(workspaces.getCurrentWorkSessionId(workspaceId, "v2:principal:stateless-principal-b"), sidB,
      "ADV-06: stateless caller B does not overwrite caller A's active session");

    // ADV-09: TOCTOU provenance mismatch must NOT stamp _kontrolSource, and
    // update_audit_coverage re-audit snapshot failure must fail closed.
    const toctouAudit = await scopedReviewer.client.callTool({
      name: "begin_direct_audit",
      arguments: { workspaceId, task: "TOCTOU provenance test", requiredComponents: ["app.ts"] },
    });
    assert.notEqual(toctouAudit.isError, true);
    const toctouSid = (toctouAudit.structuredContent as { sessionId: string }).sessionId;
    const origCapture = reviewCheckpoints.captureCurrentSnapshot!.bind(reviewCheckpoints);
    let captureCall = 0;
    reviewCheckpoints.captureCurrentSnapshot = async (input) => {
      captureCall += 1;
      const snap = await origCapture(input);
      return {
        ...snap,
        ref: `${snap.ref}-drift-${captureCall}`,
      };
    };
    try {
      const driftingRead = await scopedReviewer.client.callTool({
        name: "read",
        arguments: { workspaceId, path: "app.ts" },
      });
      assert.notEqual(driftingRead.isError, true);
      const driftingSource = (driftingRead.structuredContent as { _kontrolSource?: unknown } | undefined)?._kontrolSource;
      assert.equal(driftingSource, undefined,
        "ADV-09: read with mismatched before/after snapshot refs must NOT stamp _kontrolSource");
    } finally {
      reviewCheckpoints.captureCurrentSnapshot = origCapture;
    }

    // Multi-epoch re-audit failure in update_audit_coverage must fail closed (audit_source_unavailable)
    const failingCaptureAudit = await scopedReviewer.client.callTool({
      name: "begin_direct_audit",
      arguments: { workspaceId, task: "Re-audit capture fail closed", requiredComponents: ["app.ts"] },
    });
    assert.notEqual(failingCaptureAudit.isError, true);
    const failAuditSid = (failingCaptureAudit.structuredContent as { sessionId: string }).sessionId;
    db.sqlite.prepare("update work_sessions set status = 'changes_requested', review_epoch = ? where id = ?").run(2, failAuditSid);
    const origReviewChanges = reviewCheckpoints.reviewChanges.bind(reviewCheckpoints);
    reviewCheckpoints.reviewChanges = async () => {
      throw new Error("simulated re-audit snapshot failure");
    };
    try {
      const reauditFail = await scopedReviewer.client.callTool({
        name: "update_audit_coverage",
        arguments: {
          sessionId: failAuditSid,
          updates: [{ area: "app.ts", status: "inspected" }],
        },
      });
      assert.equal(reauditFail.isError, true, "ADV-09: update_audit_coverage must fail closed when re-audit snapshot capture throws");
      const reauditPayload = reauditFail.structuredContent as { auditCompleteness?: { blockingReasons?: string[] } } | undefined;
      assert.ok(reauditPayload?.auditCompleteness?.blockingReasons?.includes("audit_source_unavailable"),
        "ADV-09: blockingReasons must include audit_source_unavailable");
      assert.match(JSON.stringify(reauditFail.content), /audit_source_unavailable/);
      assert.equal(workSessions.get(failAuditSid)?.auditCoverage?.find((c) => c.area === "app.ts")?.status, "uninspected",
        "ADV-09: failed re-audit snapshot capture must not mutate coverage state");
    } finally {
      reviewCheckpoints.reviewChanges = origReviewChanges;
    }
    void toctouSid;
  }

  console.log("workflow-audit-remediation.test.ts: all assertions passed");
} finally {
  await Promise.all(actors.map(async ({ client, server }) => {
    await client.close();
    await server.close();
  }));
  await reviewCheckpoints.drain();
  workSessions.close();
  db.close();
  rmSync(tempRoot, { recursive: true, force: true });
}
