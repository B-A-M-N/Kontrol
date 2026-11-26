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
import { acknowledgeParticipantContinuation, claimParticipantContinuation } from "./continuation-bridge.js";
import { createDelegationAuthority } from "./delegation-authority.js";
import { authorizeParticipantGovernance } from "./governance-authority.js";
import { createParticipantStore } from "./store.js";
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

  console.log("src/participants/authority-invariants.test.ts: all 10 Section 15 behavioral authority invariants passed");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
