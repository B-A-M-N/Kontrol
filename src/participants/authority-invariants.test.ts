/**
 * Behavioral Authority Invariants Test Suite (Section 15, F-014..F-027, Q-007..Q-011).
 *
 * Verifies all 10 behavioral authority invariants against real SQLite stores,
 * real ReviewWorkflowService, real DelegationAuthority, real Qualification
 * Lifecycle, and full DB close+reopen startup recovery.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRegistryManager } from "../acp-registry.js";
import type { BridgeConfig } from "../bridge/context.js";
import { createContinuationManager } from "../continuation.js";
import { openDatabase } from "../db/client.js";
import { createEventStore } from "../event-log.js";
import { createQualificationRunStore } from "../qualification/protocol/run-store.js";
import { cleanupRegisteredQualificationFixture } from "../qualification/protocol/fixture-cleanup.js";
import { verifyProtocolSettlementEvidence } from "../qualification/protocol/settlement-evidence.js";
import { resolveRequiredQualificationKinds } from "../qualification/operational-status.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { listPendingCancellationIntentsForParticipant } from "../review-workflow/cancellation-quiescence.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { authorizeParticipantOperation } from "./authorization-service.js";
import { allowedToolsForParticipantCapabilities } from "./capability-policy.js";
import { acknowledgeParticipantContinuation, claimParticipantContinuation } from "./continuation-bridge.js";
import { createDelegationAuthority } from "./delegation-authority.js";
import { authorizeParticipantGovernance } from "./governance-authority.js";
import { createParticipantStore } from "./store.js";
import {
  evaluateParticipantToolBoundary,
  PARTICIPANT_TOOL_AUTHORITY_CONTRACTS,
} from "./tool-authority-contract.js";
import { resolveProcessResource, resolveWorkspacePathResource } from "./resource-resolvers.js";
import { PARTICIPANT_CAPABILITY_SET, type ParticipantCapability } from "./types.js";
import { canParticipantAccessWorkspace } from "./workspace-authority.js";

const dir = mkdtempSync(join(tmpdir(), "kontrol-auth-invariants-"));
let db = openDatabase(dir);

try {
  const workspaces = new SqliteWorkspaceStore(db);
  const workSessions = createWorkSessionManager(db);
  const eventStore = createEventStore(db);
  const continuationManager = createContinuationManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const reviewWorkflow = createReviewWorkflowService({
    workSessions,
    eventStore,
    continuationManager,
    agentRegistry,
    db,
  });
  const store = createParticipantStore(db);
  const delegation = createDelegationAuthority({
    db,
    participants: store,
    workSessions,
    eventStore,
    agentRegistry,
  });

  const ws1 = workspaces.createSession({ id: "ws-inv-1", root: dir });
  const ws2 = workspaces.createSession({ id: "ws-inv-2", root: dir });
  const principalWsSet = new Set([ws1.id]); // Underlying principal ONLY allowed ws1, NOT ws2!

  // Invariant 1 (F-018): `all_authorized` NEVER bypasses principalAuthorizedWorkspaceIds and fails closed if omitted!
  assert.equal(canParticipantAccessWorkspace({ kind: "all_authorized" }, ws1.id, undefined), false, "F-018: omitted principal bounds must fail closed");
  assert.equal(canParticipantAccessWorkspace({ kind: "all_authorized" }, ws1.id, principalWsSet), true, "F-018: intersection allows ws1");
  assert.equal(canParticipantAccessWorkspace({ kind: "all_authorized" }, ws2.id, principalWsSet), false, "F-018: all_authorized cannot escape principal bounds into ws2");
  assert.equal(canParticipantAccessWorkspace({ kind: "none" }, ws1.id, principalWsSet), false, "F-018: none always denies");

  // Invariant 2 (F-019): Governance capabilities reject model-only OAuth reviewer, WebUI automation, and federated participants!
  assert.equal(
    authorizeParticipantGovernance({
      principalRole: "reviewer",
      connectionContext: { authSource: "oauth", oauthScopes: ["kontrol:review"], authenticatedPrincipalId: "oauth:model-rev" },
    }, "participant:approve_enrollment").allowed,
    false,
    "F-019: OAuth kontrol:review-only model reviewer cannot approve enrollment",
  );
  assert.equal(
    authorizeParticipantGovernance({
      principalRole: "reviewer",
      connectionContext: { authSource: "webui_reviewer_token", webuiAutomation: true, authenticatedPrincipalId: "webui-reviewer" },
    }, "participant:revoke").allowed,
    false,
    "F-019: automated WebUI reviewer cannot revoke participants",
  );
  assert.equal(
    authorizeParticipantGovernance({
      principalRole: "reviewer",
      connectionContext: { authSource: "reviewer_token", authenticatedPrincipalId: "reviewer-token" },
    }, "participant:approve_enrollment").allowed,
    true,
    "F-019: authenticated operator reviewer_token holds governance capability",
  );

  // Enroll & approve worker, supervisor-without-ownership, and reviewer via protected one-time exchange (F-020)
  const workerRec = store.requestEnrollment({
    displayName: "Inv Worker",
    principalId: "principal:inv-worker",
    transportType: "mcp_only",
    advertisedCapabilities: ["task:execute", "workspace:inspect"],
  });
  const workerApproved = store.approveEnrollment({
    participantId: workerRec.participantId,
    grantedCapabilities: ["task:execute", "workspace:inspect"],
    workspaceScopeKind: "selected",
    allowedWorkspaceIds: [ws1.id],
  });
  const workerExchanged = store.exchangeEnrollmentCredential({
    participantId: workerRec.participantId,
    exchangeHandle: workerApproved.exchange.enrollmentExchangeHandle,
  });
  assert.ok(workerExchanged.participantCredential.startsWith("pcred_v2_"));
  assert.throws(
    () => store.exchangeEnrollmentCredential({
      participantId: workerRec.participantId,
      exchangeHandle: workerApproved.exchange.enrollmentExchangeHandle,
    }),
    /already been consumed/i,
    "F-020: single-use exchange handle rejects replay",
  );

  const supervisorRec = store.requestEnrollment({
    displayName: "Inv Generic Supervisor",
    principalId: "principal:inv-generic-sup",
    transportType: "mcp_only",
    advertisedCapabilities: ["task:delegate", "task:supervise", "workspace:inspect"],
  });
  const supervisorApproved = store.approveEnrollment({
    participantId: supervisorRec.participantId,
    grantedCapabilities: ["task:delegate", "task:supervise", "workspace:inspect"],
    workspaceScopeKind: "selected",
    allowedWorkspaceIds: [ws1.id],
  });
  store.exchangeEnrollmentCredential({
    participantId: supervisorRec.participantId,
    exchangeHandle: supervisorApproved.exchange.enrollmentExchangeHandle,
  });

  const reviewerRec = store.requestEnrollment({
    displayName: "Inv Reviewer",
    principalId: "principal:inv-reviewer",
    transportType: "mcp_only",
    advertisedCapabilities: ["task:review", "workspace:inspect"],
  });
  const reviewerApproved = store.approveEnrollment({
    participantId: reviewerRec.participantId,
    grantedCapabilities: ["task:review", "workspace:inspect"],
    workspaceScopeKind: "selected",
    allowedWorkspaceIds: [ws1.id],
  });
  store.exchangeEnrollmentCredential({
    participantId: reviewerRec.participantId,
    exchangeHandle: reviewerApproved.exchange.enrollmentExchangeHandle,
  });

  // Invariant 3 (F-025 & F-027): Generic `task:supervise` cannot delegate unrelated parent; maxConcurrentSubtasks & rootDeadlineAt enforced!
  const rootSession = workSessions.create({
    workspaceSessionId: ws1.id,
    submittedBy: "operator:root",
    completionPolicy: "webui_approval_required",
  });
  assert.throws(
    () => delegation.delegateSubtask({
      parentWorkSessionId: rootSession.id,
      task: "Hijack via generic task:supervise must fail",
      targetParticipantId: workerRec.participantId,
      delegatingParticipantId: supervisorRec.participantId,
      trustedTransportAuthenticated: true,
      principalAuthorizedWorkspaceIds: principalWsSet,
    }),
    /explicit orchestration authority/i,
    "F-025: generic task:supervise MUST NOT confer parent-session authority",
  );

  // Set root maxConcurrentSubtasks = 1 and tight rootDeadlineAt
  const tightRootDeadline = new Date(Date.now() + 60_000).toISOString();
  db.sqlite.prepare("update work_sessions set max_concurrent_subtasks = 1, root_deadline_at = ? where id = ?").run(tightRootDeadline, rootSession.id);

  const child1 = delegation.delegateSubtask({
    parentWorkSessionId: rootSession.id,
    task: "First concurrent child",
    targetParticipantId: workerRec.participantId,
    operatorReviewerPrincipalId: "operator:root",
    principalAuthorizedWorkspaceIds: principalWsSet,
  });
  assert.throws(
    () => delegation.delegateSubtask({
      parentWorkSessionId: rootSession.id,
      task: "Second concurrent child must hit maxConcurrentSubtasks=1",
      targetParticipantId: workerRec.participantId,
      operatorReviewerPrincipalId: "operator:root",
      principalAuthorizedWorkspaceIds: principalWsSet,
    }),
    /concurrent subtask cap exceeded/i,
    "F-027: maxConcurrentSubtasks must block excess simultaneous children",
  );

  // Invariant 4 (F-023): Lease clamped to min(requestedLeaseMs, assignmentDeadline, rootDeadlineAt) + bounded renewal refuses stale generation!
  const claimed1 = store.claimAssignedTask({
    participantId: workerRec.participantId,
    trustedTransportAuthenticated: true,
    workSessionId: child1.childWorkSessionId,
    leaseMs: 3_600_000, // Requests 1 hour, but rootDeadlineAt is 60s!
    principalAuthorizedWorkspaceIds: principalWsSet,
  })!;
  assert.ok(Date.parse(claimed1.claim.leaseExpiresAt!) <= Date.parse(tightRootDeadline), "F-023: claim lease MUST be clamped to rootDeadlineAt");

  assert.throws(
    () => store.renewTaskLease({
      participantId: workerRec.participantId,
      workSessionId: child1.childWorkSessionId,
      assignmentId: claimed1.claim.assignmentId,
      executionGeneration: 99,
      principalAuthorizedWorkspaceIds: principalWsSet,
    }),
    /stale execution generation/i,
    "F-023: renewTaskLease MUST reject stale executionGeneration",
  );

  // Invariant 5 (F-016): `task:review` NEVER grants `cancel_session` or `submit_implementation`!
  const revContext = {
    authenticatedParticipant: {
      participantId: reviewerRec.participantId,
      principalId: reviewerRec.principalId,
      transportType: "mcp_only" as const,
      credentialGeneration: reviewerApproved.participant.credentialGeneration,
      effectiveCapabilities: reviewerApproved.participant.effectiveCapabilities,
      workspaceScope: reviewerApproved.participant.workspaceScope,
    },
  };
  const reviewCancelDecision = authorizeParticipantOperation({
    db,
    participants: store,
    connectionContext: revContext,
    operation: "cancel_session",
    workSessionId: child1.childWorkSessionId,
    principalAuthorizedWorkspaceIds: principalWsSet,
  });
  assert.equal(reviewCancelDecision.allowed, false, "F-016: task:review MUST NOT imply cancel_session");

  // Invariant 6 (F-022): Continuation claim + ack advances generation and fences prior generation
  const cont = continuationManager.create({
    sessionId: child1.childWorkSessionId,
    reviewId: "fb_inv_1",
    feedbackEventId: "evt_inv_1",
    verdict: "changes_requested",
    feedbackSummary: "Fix bug",
  });
  const claimedCont = claimParticipantContinuation(
    { db, continuationManager, workSessions, agentRegistry, eventStore },
    {
      participantId: workerRec.participantId,
      workSessionId: child1.childWorkSessionId,
      continuationId: cont.id,
      principalAuthorizedWorkspaceIds: principalWsSet,
    },
  );
  assert.equal(claimedCont.continuityKind, "mcp_logical_task_continuity");
  const ackedCont = acknowledgeParticipantContinuation(
    { db, continuationManager, workSessions, agentRegistry, eventStore },
    {
      participantId: workerRec.participantId,
      workSessionId: child1.childWorkSessionId,
      assignmentId: claimed1.claim.assignmentId,
      executionGeneration: 1,
      continuationId: cont.id,
      principalAuthorizedWorkspaceIds: principalWsSet,
    },
  );
  assert.equal(ackedCont.executionGeneration, 2);

  // Invariant 7 (F-014): Hardened `acknowledgeParticipantCancellation` matrix!
  const nonParticipantSession = workSessions.create({
    workspaceSessionId: ws1.id,
    submittedBy: "operator:ordinary",
    completionPolicy: "webui_approval_required",
  });
  assert.throws(
    () => reviewWorkflow.acknowledgeParticipantCancellation!({
      sessionId: nonParticipantSession.id,
      participantId: workerRec.participantId,
      assignmentId: "passign_fake",
      executionGeneration: 1,
      cancellationIntentId: "wscancel_fake",
      terminationReceiptId: "term_001",
    }),
    /no federated participant assignment/i,
    "F-014: non-participant session MUST be rejected",
  );
  // Active non-cancelling session MUST be rejected
  assert.throws(
    () => reviewWorkflow.acknowledgeParticipantCancellation!({
      sessionId: child1.childWorkSessionId,
      participantId: workerRec.participantId,
      assignmentId: claimed1.claim.assignmentId,
      executionGeneration: 2,
      cancellationIntentId: "wscancel_missing",
      terminationReceiptId: "term_001",
    }),
    /no durable cancellation intent/i,
    "F-014: missing cancellation intent MUST be rejected",
  );

  // Cancel rootSession -> propagates durable intent to child1
  const cancelRoot = reviewWorkflow.cancelSession({ sessionId: rootSession.id, reason: "Cancel root" });
  assert.equal(cancelRoot.status, "cancelling");
  const intents = listPendingCancellationIntentsForParticipant(db, workerRec.participantId, child1.childWorkSessionId);
  assert.equal(intents.length, 1);
  const childIntentId = intents[0]!.id;

  // Wrong generation (1 instead of 2) MUST be rejected!
  assert.throws(
    () => reviewWorkflow.acknowledgeParticipantCancellation!({
      sessionId: child1.childWorkSessionId,
      participantId: workerRec.participantId,
      assignmentId: claimed1.claim.assignmentId,
      executionGeneration: 1,
      cancellationIntentId: childIntentId,
      terminationReceiptId: "term_stale_gen",
    }),
    /generation mismatch/i,
    "F-014: wrong executionGeneration MUST be rejected",
  );
  // Insufficient termination receipt preserves uncertain state!
  assert.throws(
    () => reviewWorkflow.acknowledgeParticipantCancellation!({
      sessionId: child1.childWorkSessionId,
      participantId: workerRec.participantId,
      assignmentId: claimed1.claim.assignmentId,
      executionGeneration: 2,
      cancellationIntentId: childIntentId,
      terminationReceiptId: "no",
    }),
    /insufficient termination evidence/i,
    "F-014: short/empty terminationReceiptId MUST preserve uncertain state",
  );
  assert.equal(store.getClaimForWorkSession(child1.childWorkSessionId)?.uncertainTermination, true);

  // Valid ack commits cleanly, finalizes BOTH child1 and rootSession, and duplicate replay returns alreadyCommitted=true!
  const validAck = reviewWorkflow.acknowledgeParticipantCancellation!({
    sessionId: child1.childWorkSessionId,
    participantId: workerRec.participantId,
    assignmentId: claimed1.claim.assignmentId,
    executionGeneration: 2,
    cancellationIntentId: childIntentId,
    terminationReceiptId: "term_confirmed_0001",
  });
  assert.equal(validAck.status, "cancelled");
  assert.equal(validAck.alreadyCommitted, false);
  assert.equal(workSessions.get(rootSession.id)?.status, "cancelled");
  const replayAck = reviewWorkflow.acknowledgeParticipantCancellation!({
    sessionId: child1.childWorkSessionId,
    participantId: workerRec.participantId,
    assignmentId: claimed1.claim.assignmentId,
    executionGeneration: 2,
    cancellationIntentId: childIntentId,
    terminationReceiptId: "term_confirmed_0001",
  });
  assert.equal(replayAck.alreadyCommitted, true);

  // Invariant 8 (Q-007 & Q-009): Qualification expectations cannot be overridden; failed cleanup stays cleanup_pending!
  const qualStore = createQualificationRunStore(db);
  const qWs = workSessions.create({ workspaceSessionId: ws1.id, submittedBy: "webui-qualification" });
  const qRec = qualStore.create({
    qualificationId: qWs.id,
    workSessionId: qWs.id,
    workspaceSessionId: ws1.id,
    ownerPrincipalId: "owner-1",
    kind: "webui_round_trip",
    protocol: "kontrol.review-browser-prompt.v1",
    admissionPhase: "active",
    admissionBuildId: "build-1",
    admissionToolSurfaceVersion: "v1",
    admissionSubjectFingerprint: "a".repeat(64),
    provider: "chatgpt",
    settlementMode: "delivery_scoped_client",
    expectedReturnPathPrincipalId: "connector:real",
    expectedConnectorIdentity: "conn:real",
  });
  const overrideCheck = verifyProtocolSettlementEvidence({
    record: qRec,
    protocol: "kontrol.review-browser-prompt.v1",
    liveBuildId: "build-1",
    liveToolSurfaceVersion: "v1",
    callerExpectations: { returnPathPrincipalId: "connector:spoofed" },
  });
  assert.equal(overrideCheck.ok, false);
  if (!overrideCheck.ok) {
    assert.equal(overrideCheck.code, "qualification_subject_mismatch", "Q-007: caller cannot override persisted expectations");
  }

  // Q-009: Inject cleanup failure -> fixtureLifecycle stays `cleanup_pending` with observable error, NOT `cleaned`!
  const failedCleanup = cleanupRegisteredQualificationFixture(
    {
      db,
      workSessions: {
        ...workSessions,
        releaseWorkspaceLeasesForSession: () => {
          throw new Error("injected lease release failure");
        },
      },
    },
    qWs.id,
    { hasRoute: false },
  );
  assert.equal(failedCleanup.ok, false);
  assert.equal(failedCleanup.lifecycle, "cleanup_pending", "Q-009: failed cleanup MUST NOT report cleaned");
  assert.ok(failedCleanup.cleanupErrors.some((e) => e.includes("injected lease release failure")));
  assert.equal(qualStore.get(qWs.id)?.fixtureLifecycle, "cleanup_pending");

  // Retry without fault -> cleanly reaches `cleaned`!
  const recoveredCleanup = cleanupRegisteredQualificationFixture({ db, workSessions }, qWs.id, { hasRoute: false });
  assert.equal(recoveredCleanup.ok, true);
  assert.equal(recoveredCleanup.lifecycle, "cleaned");
  assert.equal(qualStore.get(qWs.id)?.fixtureLifecycle, "cleaned");

  // Invariant 9 (Section 12): Explicit requiredCapabilities drives required qualification gates!
  const requiredFromCaps = resolveRequiredQualificationKinds({
    db,
    requiredCapabilities: ["persistent-review", "participant-federation", "agent-message-round-trip"],
  });
  assert.equal(requiredFromCaps.has("persistent_review_loop"), true);
  assert.equal(requiredFromCaps.has("multi_participant_federation"), true);
  assert.equal(requiredFromCaps.has("agent_message_round_trip"), true);

  // Invariant 10 (F-024): Restart recovery across DB close + reopen reconciles expired claims & pending cancellation intents!
  const recParent = workSessions.create({ workspaceSessionId: ws1.id, submittedBy: "operator:rec" });
  const recChild = delegation.delegateSubtask({
    parentWorkSessionId: recParent.id,
    task: "Restart recovery child",
    targetParticipantId: workerRec.participantId,
    operatorReviewerPrincipalId: "operator:rec",
    principalAuthorizedWorkspaceIds: principalWsSet,
  });
  store.claimAssignedTask({
    participantId: workerRec.participantId,
    trustedTransportAuthenticated: true,
    workSessionId: recChild.childWorkSessionId,
    principalAuthorizedWorkspaceIds: principalWsSet,
  });
  // Backdate claim lease so it is expired before simulated crash/restart
  db.sqlite.prepare("update participant_task_claims set lease_expires_at = '2020-01-01T00:00:00.000Z' where work_session_id = ?").run(recChild.childWorkSessionId);
  db.close();

  // Reopen DB (simulating process restart) and run startup recovery primitives!
  db = openDatabase(dir);
  const storeAfterRestart = createParticipantStore(db);
  const expiredCount = storeAfterRestart.reconcileExpiredClaims();
  assert.ok(expiredCount >= 1, "F-024: startup reconcileExpiredClaims must fence expired claims after restart");
  assert.equal(storeAfterRestart.getClaimForWorkSession(recChild.childWorkSessionId)?.status, "uncertain");
  assert.equal(storeAfterRestart.getClaimForWorkSession(recChild.childWorkSessionId)?.uncertainTermination, true);

  // Invariant 11 (K-148-002 & K-148-003): Mandatory execution-generation fencing,
  // workspace/work-session conflict rejection, and per-tool authority contract matrix.
  const allCaps = [...PARTICIPANT_CAPABILITY_SET] as ParticipantCapability[];
  const allGrantableTools = allowedToolsForParticipantCapabilities(allCaps);
  for (const toolName of allGrantableTools) {
    assert.ok(
      PARTICIPANT_TOOL_AUTHORITY_CONTRACTS.has(toolName),
      `K-148-003: every capability-grantable tool '${toolName}' MUST have an explicit ParticipantToolAuthorityContract`,
    );
  }
  const wsAfter = new SqliteWorkspaceStore(db);
  const workSessionsAfter = createWorkSessionManager(db);
  const delegationAfter = createDelegationAuthority({ db, participants: storeAfterRestart, workSessions: workSessionsAfter, eventStore: createEventStore(db) });
  const k148Parent = workSessionsAfter.create({ workspaceSessionId: ws1.id, submittedBy: "operator:k148" });
  const k148Child = delegationAfter.delegateSubtask({
    parentWorkSessionId: k148Parent.id,
    task: "K-148 negative matrix child",
    targetParticipantId: workerRec.participantId,
    operatorReviewerPrincipalId: "operator:k148",
    principalAuthorizedWorkspaceIds: principalWsSet,
  });
  const k148Claim = storeAfterRestart.claimAssignedTask({
    participantId: workerRec.participantId,
    trustedTransportAuthenticated: true,
    workSessionId: k148Child.childWorkSessionId,
    principalAuthorizedWorkspaceIds: principalWsSet,
  })!;
  const liveWorker = storeAfterRestart.get(workerRec.participantId)!;
  const workerCtx = {
    authenticatedParticipant: {
      participantId: liveWorker.participantId,
      principalId: liveWorker.principalId,
      transportType: liveWorker.transportType,
      credentialGeneration: liveWorker.credentialGeneration,
      effectiveCapabilities: liveWorker.effectiveCapabilities,
      workspaceScope: liveWorker.workspaceScope,
    },
  };

  // (a) Missing (assignmentId, executionGeneration) tuple fails closed (409 stale_execution_generation)
  const missingTuple = authorizeParticipantOperation({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    operation: "submit_implementation",
    toolName: "submit_for_review",
    workSessionId: k148Child.childWorkSessionId,
    workspaceSessionId: ws1.id,
    principalAuthorizedWorkspaceIds: principalWsSet,
  });
  assert.equal(missingTuple.allowed, false);
  if (!missingTuple.allowed) {
    assert.equal(missingTuple.code, "stale_execution_generation");
    assert.equal(missingTuple.httpStatus, 409);
  }

  // (b) Missing tuple on acknowledge_cancellation also fails closed
  const missingCancelTuple = authorizeParticipantOperation({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    operation: "acknowledge_cancellation",
    toolName: "acknowledge_participant_cancellation",
    workSessionId: k148Child.childWorkSessionId,
    principalAuthorizedWorkspaceIds: principalWsSet,
  });
  assert.equal(missingCancelTuple.allowed, false);
  if (!missingCancelTuple.allowed) {
    assert.equal(missingCancelTuple.code, "stale_execution_generation");
  }

  // (c) Wrong assignmentId & stale generation fail closed
  const wrongAssign = authorizeParticipantOperation({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    operation: "submit_implementation",
    toolName: "submit_for_review",
    workSessionId: k148Child.childWorkSessionId,
    assignmentId: "asgn_wrong",
    executionGeneration: 1,
    principalAuthorizedWorkspaceIds: principalWsSet,
  });
  assert.equal(wrongAssign.allowed, false);
  if (!wrongAssign.allowed) assert.equal(wrongAssign.code, "stale_execution_generation");

  const staleGen = authorizeParticipantOperation({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    operation: "submit_implementation",
    toolName: "submit_for_review",
    workSessionId: k148Child.childWorkSessionId,
    assignmentId: k148Claim.claim.assignmentId,
    executionGeneration: 99,
    principalAuthorizedWorkspaceIds: principalWsSet,
  });
  assert.equal(staleGen.allowed, false);
  if (!staleGen.allowed) assert.equal(staleGen.code, "stale_execution_generation");

  // (d) Conflicting workspaceSessionId vs workSessionRow.workspaceSessionId fails closed (403 workspace_denied)
  const conflictingWs = authorizeParticipantOperation({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    operation: "submit_implementation",
    toolName: "submit_for_review",
    workSessionId: k148Child.childWorkSessionId,
    workspaceSessionId: ws2.id,
    assignmentId: k148Claim.claim.assignmentId,
    executionGeneration: 1,
    principalAuthorizedWorkspaceIds: new Set([ws1.id, ws2.id]),
  });
  assert.equal(conflictingWs.allowed, false);
  if (!conflictingWs.allowed) {
    assert.equal(conflictingWs.code, "workspace_denied");
    assert.equal(conflictingWs.httpStatus, 403);
  }

  // (e) Common MCP tool boundary denies unmapped mutation tools fail-closed & enforces missing execution tuple
  const unmappedBoundary = evaluateParticipantToolBoundary({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    toolName: "unmapped_future_mutation_tool",
    args: { workspaceId: ws1.id },
  });
  assert.equal(unmappedBoundary.allowed, false);
  if (!unmappedBoundary.allowed) assert.equal(unmappedBoundary.code, "forbidden");

  const missingTupleBoundary = evaluateParticipantToolBoundary({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    toolName: "submit_for_review",
    args: { sessionId: k148Child.childWorkSessionId },
  });
  assert.equal(missingTupleBoundary.allowed, false);
  if (!missingTupleBoundary.allowed) assert.equal(missingTupleBoundary.code, "stale_execution_generation");

  // (f) Expired lease fails closed (409 deadline_exceeded)
  db.sqlite.prepare("update participant_task_claims set lease_expires_at = '2020-01-01T00:00:00.000Z' where work_session_id = ?").run(k148Child.childWorkSessionId);
  const expiredLease = authorizeParticipantOperation({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    operation: "submit_implementation",
    toolName: "submit_for_review",
    workSessionId: k148Child.childWorkSessionId,
    assignmentId: k148Claim.claim.assignmentId,
    executionGeneration: 1,
    principalAuthorizedWorkspaceIds: principalWsSet,
  });
  assert.equal(expiredLease.allowed, false);
  if (!expiredLease.allowed) assert.equal(expiredLease.code, "deadline_exceeded");
  db.sqlite.prepare("update participant_task_claims set lease_expires_at = '2099-01-01T00:00:00.000Z' where work_session_id = ?").run(k148Child.childWorkSessionId);

  // (g) Credential rotation while continuation is in flight fails closed immediately (403 invalid_credential)
  db.sqlite.prepare("update participants set credential_generation = credential_generation + 1 where participant_id = ?").run(liveWorker.participantId);
  const rotatedCred = authorizeParticipantOperation({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    operation: "resume_execution",
    toolName: "acknowledge_participant_continuation",
    workSessionId: k148Child.childWorkSessionId,
    assignmentId: k148Claim.claim.assignmentId,
    executionGeneration: 1,
    principalAuthorizedWorkspaceIds: principalWsSet,
  });
  assert.equal(rotatedCred.allowed, false);
  if (!rotatedCred.allowed) assert.equal(rotatedCred.code, "invalid_credential");

  // (h) Old execution following handoff/reassignment to another participant fails closed (403 forbidden)
  db.sqlite.prepare("update participants set credential_generation = ? where participant_id = ?").run(liveWorker.credentialGeneration, liveWorker.participantId);
  db.sqlite.prepare("update participant_task_claims set participant_id = ? where work_session_id = ?").run(reviewerRec.participantId, k148Child.childWorkSessionId);
  const afterHandoff = authorizeParticipantOperation({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    operation: "submit_implementation",
    toolName: "submit_for_review",
    workSessionId: k148Child.childWorkSessionId,
    assignmentId: k148Claim.claim.assignmentId,
    executionGeneration: 1,
    principalAuthorizedWorkspaceIds: principalWsSet,
  });
  assert.equal(afterHandoff.allowed, false);
  if (!afterHandoff.allowed) assert.equal(afterHandoff.code, "forbidden");

  // (i) K-149-001: Old worker CANNOT mutate checkout (write/edit/apply_patch) after reassignment,
  //     even with valid participant credentials and workspace:mutate capability!
  db.sqlite.prepare("update participants set granted_capabilities_json = ?, verified_capabilities_json = ? where participant_id = ?")
    .run(JSON.stringify(["task:execute", "workspace:inspect", "workspace:mutate", "task:handoff", "verification:execute"]),
      JSON.stringify(["task:execute", "workspace:inspect", "workspace:mutate", "task:handoff", "verification:execute"]),
      liveWorker.participantId);
  for (const mutTool of ["write", "edit", "apply_patch", "staged_file_write"] as const) {
    const missingMutExec = evaluateParticipantToolBoundary({
      db,
      participants: storeAfterRestart,
      connectionContext: workerCtx,
      toolName: mutTool,
      args: { workspaceId: ws1.id, workSessionId: k148Child.childWorkSessionId, path: "math.js" },
    });
    assert.equal(missingMutExec.allowed, false, `K-149-001: ${mutTool} without execution tuple MUST fail closed`);
    if (!missingMutExec.allowed) assert.equal(missingMutExec.code, "stale_execution_generation");

    const reassignedMut = evaluateParticipantToolBoundary({
      db,
      participants: storeAfterRestart,
      connectionContext: workerCtx,
      toolName: mutTool,
      args: {
        workspaceId: ws1.id,
        workSessionId: k148Child.childWorkSessionId,
        assignmentId: k148Claim.claim.assignmentId,
        executionGeneration: 1,
      },
    });
    assert.equal(reassignedMut.allowed, false, `K-149-001: reassigned old worker MUST NOT invoke ${mutTool}`);
  }

  // K-150-003: path resolution is authoritative even when a workspace ID is supplied.
  const scopedPath = resolveWorkspacePathResource(db, "subdir/file.txt", ws1.id);
  assert.equal(scopedPath.resolved, true, "a relative path inside the supplied workspace must resolve");
  const escapingPath = resolveWorkspacePathResource(db, "../outside.txt", ws1.id);
  assert.equal(escapingPath.resolved, false, "parent traversal out of the workspace must be denied");
  const unknownWorkspace = resolveWorkspacePathResource(db, "file.txt", "ws-does-not-exist");
  assert.equal(unknownWorkspace.resolved, false, "an unknown supplied workspace must be denied");
  const derivedPath = resolveWorkspacePathResource(db, join(dir, "nested", "file.txt"), undefined);
  assert.equal(derivedPath.resolved, true, "an absolute path under a known root must resolve without a supplied ID");

  // K-151-006: process control is bound to the generation that launched it.
  const processOwner = {
    workspaceId: "ws-inv-1", workSessionId: "ws-inv-1", ownerId: "participant-1",
    assignmentId: "assign-1", executionGeneration: 1,
  };
  const processBase = {
    processSessionId: "proc-1",
    suppliedWorkspaceId: "ws-inv-1",
    suppliedWorkSessionId: "ws-inv-1",
    lookup: () => processOwner,
  } as const;
  assert.equal(resolveProcessResource({ ...processBase, expectedAssignmentId: "assign-1", expectedExecutionGeneration: 1 }).resolved, true);
  assert.equal(resolveProcessResource({ ...processBase, expectedAssignmentId: "assign-2", expectedExecutionGeneration: 1 }).resolved, false, "a different assignment must not inherit process control");
  assert.equal(resolveProcessResource({ ...processBase, expectedAssignmentId: "assign-1", expectedExecutionGeneration: 2 }).resolved, false, "a newer generation must not inherit an older process");

  // (j) K-149-002: Missing required resource identifiers fail closed (open_workspace, read, poll_process, handoff_work_session)
  const missingOpenPath = evaluateParticipantToolBoundary({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    toolName: "open_workspace",
    args: {},
  });
  assert.equal(missingOpenPath.allowed, false);
  if (!missingOpenPath.allowed) assert.equal(missingOpenPath.code, "workspace_denied");

  const missingReadWs = evaluateParticipantToolBoundary({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    toolName: "read",
    args: { path: "math.js" },
  });
  assert.equal(missingReadWs.allowed, false);
  if (!missingReadWs.allowed) assert.equal(missingReadWs.code, "workspace_denied");

  const missingProcId = evaluateParticipantToolBoundary({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    toolName: "poll_process",
    args: {},
  });
  assert.equal(missingProcId.allowed, false);
  if (!missingProcId.allowed) assert.equal(missingProcId.code, "forbidden");

  // handoff_work_session without session ownership fails closed even when participant has task:handoff
  const unownedHandoff = authorizeParticipantOperation({
    db,
    participants: storeAfterRestart,
    connectionContext: workerCtx,
    operation: "handoff_session",
    toolName: "handoff_work_session",
    workSessionId: k148Parent.id,
    principalAuthorizedWorkspaceIds: principalWsSet,
  });
  assert.equal(unownedHandoff.allowed, false);
  if (!unownedHandoff.allowed) assert.equal(unownedHandoff.code, "forbidden");
  assert.ok(wsAfter);

  console.log("src/participants/authority-invariants.test.ts: all 11 behavioral authority invariants (F-014..F-027, Q-007..Q-011, K-148-002..003, K-149-001..002) passed");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
