import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { acpRuns, workSessions, workspaceSessions } from "../db/schema.js";
import { eq } from "drizzle-orm";
import {
  classifyHistoricalWorkSessionRecovery,
  reconcileDeadHistoricalExecution,
  reconcileHistoricalParticipantFence,
} from "./historical-recovery.js";
import { hasActiveExternalParticipantExecution } from "../review-workflow/cancellation-quiescence.js";

const dir = mkdtempSync(join(tmpdir(), "kontrol-k-rev-065-"));
const handle = openDatabase(dir);
try {
  const now = new Date("2026-12-12T02:00:00.000Z");
  const wsId = "ws_hist_065";
  handle.db.insert(workspaceSessions).values({
    id: wsId,
    root: dir,
    createdAt: "2026-07-01T00:00:00.000Z",
    lastUsedAt: "2026-07-01T00:00:00.000Z",
  }).run();

  const seedSession = (id: string, status: string) => {
    handle.db.insert(workSessions).values({
      id,
      workspaceSessionId: wsId,
      title: "historical test task",
      submittedBy: "reviewer",
      status,
      reviewEpoch: 1,
      createdAt: "2026-07-22T00:00:00.000Z",
      updatedAt: "2026-07-22T00:00:00.000Z",
    }).run();
  };

  // 1. Legacy unbound expired running run (agent_id: null)
  seedSession("wsess_legacy_running", "in_progress");
  handle.db.insert(acpRuns).values({
    runId: "acp_run_legacy_1",
    agentId: null,
    agentName: "hermes-agent",
    workspaceSessionId: wsId,
    workSessionId: "wsess_legacy_running",
    remoteRunId: "hermes_dead_1",
    status: "running",
    workerLeaseUntil: "2026-07-22T00:23:22.062Z",
    createdAt: "2026-07-22T00:16:32.026Z",
  }).run();

  // 2. Active lease run (must be REFUSED)
  seedSession("wsess_active_lease", "in_progress");
  handle.db.insert(acpRuns).values({
    runId: "acp_run_active_lease",
    agentId: "agent_old_gone",
    agentName: "hermes-agent",
    workspaceSessionId: wsId,
    workSessionId: "wsess_active_lease",
    remoteRunId: "hermes_live_1",
    status: "running",
    workerLeaseUntil: "2026-12-12T03:00:00.000Z",
    createdAt: "2026-12-12T01:55:00.000Z",
  }).run();

  // 3. Live registered agent run (must be REFUSED)
  seedSession("wsess_live_agent", "in_progress");
  handle.db.insert(acpRuns).values({
    runId: "acp_run_live_agent",
    agentId: "agent_still_alive",
    agentName: "hermes-agent",
    workspaceSessionId: wsId,
    workSessionId: "wsess_live_agent",
    remoteRunId: "hermes_live_2",
    status: "running",
    workerLeaseUntil: "2026-10-18T05:30:39.592Z",
    createdAt: "2026-10-18T05:30:09.475Z",
  }).run();

  // 4. Historical dispatch_uncertain run with deregistered agent (must succeed when confirmed)
  seedSession("wsess_uncertain", "in_progress");
  handle.db.insert(acpRuns).values({
    runId: "acp_run_uncertain_1",
    agentId: "agent_canary_gone",
    agentName: "canary-fixture",
    workspaceSessionId: wsId,
    workSessionId: "wsess_uncertain",
    remoteRunId: null,
    status: "dispatch_uncertain",
    createdAt: "2026-11-04T17:23:55.622Z",
  }).run();

  // 5. Historical cancelling run with remote_run_id: null (must succeed when confirmed)
  seedSession("wsess_cancelling", "cancelling");
  handle.db.insert(acpRuns).values({
    runId: "acp_run_cancelling_1",
    agentId: "part_ephemeral_gone",
    agentName: "Qualify Worker fed",
    workspaceSessionId: wsId,
    workSessionId: "wsess_cancelling",
    remoteRunId: null,
    status: "cancelling",
    createdAt: "2026-11-24T22:26:17.625Z",
  }).run();

  const alive = new Set(["agent_still_alive"]);

  // Refuse without confirmNoLiveExecution
  const noConfirm = reconcileDeadHistoricalExecution({
    database: handle,
    workSessionId: "wsess_legacy_running",
    aliveAgentIds: alive,
    confirmNoLiveExecution: false,
    reason: "verified owned-processes empty",
    now,
  });
  assert.equal(noConfirm.ok, false);
  assert.match(noConfirm.reason ?? "", /confirmNoLiveExecution/);

  // Refuse when workerLeaseUntil is unexpired
  const activeLeaseRes = reconcileDeadHistoricalExecution({
    database: handle,
    workSessionId: "wsess_active_lease",
    aliveAgentIds: alive,
    confirmNoLiveExecution: true,
    reason: "attempting premature reconcile",
    now,
  });
  assert.equal(activeLeaseRes.ok, false);
  assert.match(activeLeaseRes.reason ?? "", /active worker lease/);

  // Refuse when agentId is still alive
  const liveAgentRes = reconcileDeadHistoricalExecution({
    database: handle,
    workSessionId: "wsess_live_agent",
    aliveAgentIds: alive,
    confirmNoLiveExecution: true,
    reason: "attempting live agent reconcile",
    now,
  });
  assert.equal(liveAgentRes.ok, false);
  assert.match(liveAgentRes.reason ?? "", /live registered agent/);

  // Succeed for legacy unbound expired running run
  assert.equal(classifyHistoricalWorkSessionRecovery(handle, "wsess_legacy_running")?.disposition, "recover_execution_ownership");
  const legacyRes = reconcileDeadHistoricalExecution({
    database: handle,
    workSessionId: "wsess_legacy_running",
    aliveAgentIds: alive,
    confirmNoLiveExecution: true,
    reason: "K-REV-065 verified owned-processes empty and lease expired",
    now,
  });
  assert.equal(legacyRes.ok, true);
  assert.deepEqual(legacyRes.reconciledRunIds, ["acp_run_legacy_1"]);
  const updatedLegacy = handle.db.select().from(acpRuns).where(eq(acpRuns.runId, "acp_run_legacy_1")).get();
  assert.equal(updatedLegacy?.status, "cancelled");
  assert.match(updatedLegacy?.errorMessage ?? "", /operator_reconciled_dead_execution/);

  // Succeed for historical dispatch_uncertain run
  assert.equal(classifyHistoricalWorkSessionRecovery(handle, "wsess_uncertain")?.disposition, "preserve_fence_requires_resolution");
  const uncertainRes = reconcileDeadHistoricalExecution({
    database: handle,
    workSessionId: "wsess_uncertain",
    aliveAgentIds: alive,
    confirmNoLiveExecution: true,
    reason: "K-REV-065 canary fixture deregistered; never replay",
    now,
  });
  assert.equal(uncertainRes.ok, true);
  assert.deepEqual(uncertainRes.reconciledRunIds, ["acp_run_uncertain_1"]);
  assert.equal(handle.db.select().from(acpRuns).where(eq(acpRuns.runId, "acp_run_uncertain_1")).get()?.status, "cancelled");

  // Succeed for historical cancelling run
  const cancellingRes = reconcileDeadHistoricalExecution({
    database: handle,
    workSessionId: "wsess_cancelling",
    aliveAgentIds: alive,
    confirmNoLiveExecution: true,
    reason: "K-REV-065 ephemeral federated worker gone",
    now,
  });
  assert.equal(cancellingRes.ok, true);
  assert.deepEqual(cancellingRes.reconciledRunIds, ["acp_run_cancelling_1"]);
  assert.equal(handle.db.select().from(acpRuns).where(eq(acpRuns.runId, "acp_run_cancelling_1")).get()?.status, "cancelled");

  // K-REV-079: Legacy participant claim (NULL assignment_id) + uncertain_termination + cancellation intent
  seedSession("wsess_legacy_participant", "cancelling");
  handle.sqlite.prepare(`
    insert into participants (participant_id, display_name, principal_id, transport_type, enrollment_status, created_at, updated_at, last_heartbeat_at)
    values (?, ?, 'principal_legacy', 'http_pull', 'revoked', ?, ?, ?)
  `).run("part_dead_legacy", "Qualify Worker legacy", "2026-11-24T22:00:00.000Z", "2026-11-24T22:26:00.000Z", "2026-11-24T22:26:00.000Z");
  handle.sqlite.prepare(`
    insert into participant_task_claims (
      work_session_id, participant_id, claim_token, status, claimed_at, lease_expires_at,
      created_at, updated_at, assignment_id, execution_generation, uncertain_termination
    ) values (?, ?, ?, 'uncertain', ?, ?, ?, ?, NULL, 1, 1)
  `).run(
    "wsess_legacy_participant",
    "part_dead_legacy",
    "tok_legacy_1",
    "2026-11-24T22:26:17.000Z",
    "2026-11-24T22:36:17.000Z",
    "2026-11-24T22:26:17.000Z",
    "2026-11-24T22:26:17.000Z",
  );
  handle.sqlite.prepare(`
    insert into work_session_cancellation_intents (
      id, parent_work_session_id, target_work_session_id, participant_id, reason, status, created_at, assignment_id, execution_generation
    ) values (?, ?, ?, ?, ?, 'dispatched', ?, NULL, NULL)
  `).run(
    "wscancel_legacy_1",
    "wsess_legacy_participant",
    "wsess_legacy_participant",
    "part_dead_legacy",
    "historical cancel",
    "2026-11-24T22:26:20.000Z",
  );
  handle.db.insert(acpRuns).values({
    runId: "acp_run_legacy_part_1",
    agentId: "part_dead_legacy",
    agentName: "Qualify Worker legacy",
    workspaceSessionId: wsId,
    workSessionId: "wsess_legacy_participant",
    status: "cancelling",
    createdAt: "2026-11-24T22:26:17.000Z",
  }).run();

  const partReport = classifyHistoricalWorkSessionRecovery(handle, "wsess_legacy_participant");
  assert.equal(partReport?.disposition, "preserve_fence_requires_resolution");
  assert.equal(partReport?.details.participantFenceActive, true);
  assert.equal(partReport?.details.legacyMissingAssignmentId, true);
  assert.equal(partReport?.details.cancellationIntentId, "wscancel_legacy_1");

  // Reconciling ACP run alone must explicitly report partialReconciliation=true
  const partialRes = reconcileDeadHistoricalExecution({
    database: handle,
    workSessionId: "wsess_legacy_participant",
    aliveAgentIds: alive,
    confirmNoLiveExecution: true,
    reason: "K-REV-079 partial ACP run cleanup",
    now,
  });
  assert.equal(partialRes.ok, true);
  assert.equal(partialRes.partialReconciliation, true, "must explicitly report partial reconciliation while participant fence remains");
  assert.equal(hasActiveExternalParticipantExecution(handle, "wsess_legacy_participant"), true);

  // Foreign participant refused
  const foreignRes = reconcileHistoricalParticipantFence({
    database: handle,
    workSessionId: "wsess_legacy_participant",
    participantId: "part_foreign",
    cancellationIntentId: "wscancel_legacy_1",
    evidenceClass: "operator_attestation",
    authorizationConfirmationId: "op-auth-foreign",
    confirmParticipantExecutionAbsent: true,
    absenceEvidence: "Confirmed revoked participant has zero remote tasks or active sessions",
    reason: "foreign test",
    now,
  });
  assert.equal(foreignRes.ok, false);
  assert.match(foreignRes.reason ?? "", /foreign participant/i);

  // Mismatched cancellation intent refused
  const badIntentRes = reconcileHistoricalParticipantFence({
    database: handle,
    workSessionId: "wsess_legacy_participant",
    participantId: "part_dead_legacy",
    cancellationIntentId: "wscancel_wrong",
    evidenceClass: "operator_attestation",
    authorizationConfirmationId: "op-auth-bad-intent",
    confirmParticipantExecutionAbsent: true,
    absenceEvidence: "Confirmed revoked participant has zero remote tasks or active sessions",
    reason: "bad intent test",
    now,
  });
  assert.equal(badIntentRes.ok, false);
  assert.match(badIntentRes.reason ?? "", /cancellationIntentId/i);

  // Contradictory observed_remote_termination without observedEvidenceRef refused (K-REV-084)
  const missingRefRes = reconcileHistoricalParticipantFence({
    database: handle,
    workSessionId: "wsess_legacy_participant",
    participantId: "part_dead_legacy",
    cancellationIntentId: "wscancel_legacy_1",
    evidenceClass: "observed_remote_termination",
    authorizationConfirmationId: "op-auth-no-ref",
    confirmParticipantExecutionAbsent: true,
    absenceEvidence: "Claimed observed termination without providing an external observation reference",
    reason: "contradictory evidence test",
    now,
  });
  assert.equal(missingRefRes.ok, false);
  assert.match(missingRefRes.reason ?? "", /observedEvidenceRef/i);

  // Missing authorizationConfirmationId refused (K-REV-084)
  const missingAuthRes = reconcileHistoricalParticipantFence({
    database: handle,
    workSessionId: "wsess_legacy_participant",
    participantId: "part_dead_legacy",
    cancellationIntentId: "wscancel_legacy_1",
    evidenceClass: "operator_attestation",
    authorizationConfirmationId: "",
    confirmParticipantExecutionAbsent: true,
    absenceEvidence: "Verified participant part_dead_legacy is revoked since 2026-11-24 with no remote host",
    reason: "missing auth test",
    now,
  });
  assert.equal(missingAuthRes.ok, false);
  assert.match(missingAuthRes.reason ?? "", /authorizationConfirmationId/i);

  // Missing confirmation / weak evidence refused
  const noEvidenceRes = reconcileHistoricalParticipantFence({
    database: handle,
    workSessionId: "wsess_legacy_participant",
    participantId: "part_dead_legacy",
    cancellationIntentId: "wscancel_legacy_1",
    evidenceClass: "operator_attestation",
    authorizationConfirmationId: "op-auth-weak",
    confirmParticipantExecutionAbsent: true,
    absenceEvidence: "gone",
    reason: "weak evidence",
    now,
  });
  assert.equal(noEvidenceRes.ok, false);
  assert.match(noEvidenceRes.reason ?? "", /absenceEvidence/i);

  // Valid legacy participant reconciliation via operator_attestation succeeds atomically
  // and persists COMPLETE recovery evidence in event_log WITHOUT fabricating participant receipts.
  const fullAbsenceEvidence = "Verified participant part_dead_legacy is revoked since 2026-11-24 with no remote host or active enrollment";
  const okPartRes = reconcileHistoricalParticipantFence({
    database: handle,
    workSessionId: "wsess_legacy_participant",
    participantId: "part_dead_legacy",
    cancellationIntentId: "wscancel_legacy_1",
    evidenceClass: "operator_attestation",
    authorizationConfirmationId: "op-auth-legacy-001",
    confirmParticipantExecutionAbsent: true,
    absenceEvidence: fullAbsenceEvidence,
    reason: "K-REV-084 legacy federation participant reconciled",
    operatorPrincipalId: "op-reviewer",
    now,
  });
  assert.equal(okPartRes.ok, true);
  assert.equal(okPartRes.alreadyReconciled, false);
  assert.equal(okPartRes.evidenceClass, "operator_attestation");
  assert.match(okPartRes.recoveryEventId ?? "", /^evt_part_recovery_/);
  assert.equal(hasActiveExternalParticipantExecution(handle, "wsess_legacy_participant"), false);

  // K-REV-084: Verify complete evidence persisted in event_log and NO fabricated participant receipt/ack
  const persistedEvent = handle.sqlite.prepare(
    "select id, payload from event_log where id = ?",
  ).get(okPartRes.recoveryEventId) as { id: string; payload: string } | undefined;
  assert.ok(persistedEvent, "complete recovery record must be persisted in event_log");
  const parsedEvent = JSON.parse(persistedEvent.payload) as Record<string, unknown>;
  assert.equal(parsedEvent.absenceEvidence, fullAbsenceEvidence, "full absenceEvidence must be persisted verbatim");
  assert.equal(parsedEvent.evidenceClass, "operator_attestation");
  assert.equal(parsedEvent.participantIssuedReceipt, false);
  assert.equal(parsedEvent.authorizationConfirmationId, "op-auth-legacy-001");
  assert.equal(parsedEvent.legacyMissingAssignmentId, true);

  const intentAfter = handle.sqlite.prepare(
    "select status, termination_receipt_id as receiptId, acknowledged_by_participant_id as ackBy from work_session_cancellation_intents where id = ?",
  ).get("wscancel_legacy_1") as { status: string; receiptId: string | null; ackBy: string | null };
  assert.equal(intentAfter.status, "completed");
  assert.equal(intentAfter.ackBy, null, "operator attestation must NEVER fabricate acknowledged_by_participant_id");
  assert.equal(intentAfter.receiptId, null, "operator attestation must NEVER fabricate participant termination_receipt_id");

  // Repeated recovery request is idempotent and returns the same persisted recoveryEventId
  const repeatPartRes = reconcileHistoricalParticipantFence({
    database: handle,
    workSessionId: "wsess_legacy_participant",
    participantId: "part_dead_legacy",
    cancellationIntentId: "wscancel_legacy_1",
    evidenceClass: "operator_attestation",
    authorizationConfirmationId: "op-auth-legacy-001",
    confirmParticipantExecutionAbsent: true,
    absenceEvidence: fullAbsenceEvidence,
    reason: "K-REV-084 repeat check",
    now,
  });
  assert.equal(repeatPartRes.ok, true);
  assert.equal(repeatPartRes.alreadyReconciled, true);
  assert.equal(repeatPartRes.recoveryEventId, okPartRes.recoveryEventId);

  // Live active participant claim with unexpired lease MUST be refused;
  // mismatched assignmentId on modern non-legacy claim MUST also be refused!
  seedSession("wsess_live_participant", "cancelling");
  handle.sqlite.prepare(`
    insert into participants (participant_id, display_name, principal_id, transport_type, enrollment_status, created_at, updated_at, last_heartbeat_at)
    values (?, ?, 'principal_live', 'http_pull', 'approved', ?, ?, ?)
  `).run("part_live_1", "Live Worker", "2026-12-12T01:55:00.000Z", "2026-12-12T01:59:00.000Z", "2026-12-12T01:59:00.000Z");
  handle.sqlite.prepare(`
    insert into participant_task_claims (
      work_session_id, participant_id, claim_token, status, claimed_at, lease_expires_at,
      created_at, updated_at, assignment_id, execution_generation, uncertain_termination
    ) values (?, ?, ?, 'executing', ?, ?, ?, ?, 'asgn_live_1', 1, 0)
  `).run(
    "wsess_live_participant",
    "part_live_1",
    "tok_live_1",
    "2026-12-12T01:55:00.000Z",
    "2026-12-12T03:00:00.000Z",
    "2026-12-12T01:55:00.000Z",
    "2026-12-12T01:55:00.000Z",
  );
  const wrongAssignmentRefused = reconcileHistoricalParticipantFence({
    database: handle,
    workSessionId: "wsess_live_participant",
    participantId: "part_live_1",
    assignmentId: "asgn_wrong",
    evidenceClass: "operator_attestation",
    authorizationConfirmationId: "op-auth-asgn",
    confirmParticipantExecutionAbsent: true,
    absenceEvidence: "Attempted reconciliation with wrong assignmentId must be rejected",
    reason: "wrong assignment",
    now,
  });
  assert.equal(wrongAssignmentRefused.ok, false);
  assert.match(wrongAssignmentRefused.reason ?? "", /assignmentId/i);

  const livePartRefused = reconcileHistoricalParticipantFence({
    database: handle,
    workSessionId: "wsess_live_participant",
    participantId: "part_live_1",
    assignmentId: "asgn_live_1",
    executionGeneration: 1,
    evidenceClass: "operator_attestation",
    authorizationConfirmationId: "op-auth-live",
    confirmParticipantExecutionAbsent: true,
    absenceEvidence: "Attempted reconciliation against active lease must be rejected",
    reason: "should refuse live lease",
    now,
  });
  assert.equal(livePartRefused.ok, false);
  assert.match(livePartRefused.reason ?? "", /active lease/i);

  // K-REV-084: Intent-vs-claim mismatches (participant, assignment, generation) MUST fail closed
  // and leave claim, cancellation intent, and event_log completely untouched!
  const seedMismatchCase = (
    suffix: string,
    claim: { participantId: string; assignmentId: string | null; gen: number },
    intent: { participantId: string | null; assignmentId: string | null; gen: number | null },
  ) => {
    const sid = `wsess_mismatch_${suffix}`;
    const intentId = `wscancel_mismatch_${suffix}`;
    seedSession(sid, "cancelling");
    handle.sqlite.prepare(`
      insert or ignore into participants (participant_id, display_name, principal_id, transport_type, enrollment_status, created_at, updated_at, last_heartbeat_at)
      values (?, ?, 'principal_mm', 'http_pull', 'revoked', ?, ?, ?)
    `).run(claim.participantId, `Worker ${suffix}`, "2026-11-24T22:00:00.000Z", "2026-11-24T22:26:00.000Z", "2026-11-24T22:26:00.000Z");
    handle.sqlite.prepare(`
      insert into participant_task_claims (
        work_session_id, participant_id, claim_token, status, claimed_at, lease_expires_at,
        created_at, updated_at, assignment_id, execution_generation, uncertain_termination
      ) values (?, ?, ?, 'uncertain', ?, ?, ?, ?, ?, ?, 1)
    `).run(
      sid, claim.participantId, `tok_${suffix}`,
      "2026-11-24T22:26:17.000Z", "2026-11-24T22:36:17.000Z",
      "2026-11-24T22:26:17.000Z", "2026-11-24T22:26:17.000Z",
      claim.assignmentId, claim.gen,
    );
    handle.sqlite.prepare(`
      insert into work_session_cancellation_intents (
        id, parent_work_session_id, target_work_session_id, participant_id, reason, status, created_at, assignment_id, execution_generation
      ) values (?, ?, ?, ?, 'mismatch cancel', 'dispatched', ?, ?, ?)
    `).run(intentId, sid, sid, intent.participantId, "2026-11-24T22:26:20.000Z", intent.assignmentId, intent.gen);
    return { sid, intentId };
  };

  const assertUntouched = (sid: string, intentId: string) => {
    const c = handle.sqlite.prepare("select status, uncertain_termination as u from participant_task_claims where work_session_id = ?").get(sid) as { status: string; u: number };
    const i = handle.sqlite.prepare("select status from work_session_cancellation_intents where id = ?").get(intentId) as { status: string };
    const e = handle.sqlite.prepare("select count(*) as cnt from event_log where session_id = ?").get(sid) as { cnt: number };
    assert.equal(c.status, "uncertain");
    assert.equal(c.u, 1);
    assert.equal(i.status, "dispatched");
    assert.equal(e.cnt, 0);
  };

  // 1) Intent participant differs from claim participant
  {
    const { sid, intentId } = seedMismatchCase(
      "part",
      { participantId: "part_claim_mm", assignmentId: "asgn_mm_1", gen: 2 },
      { participantId: "part_other_mm", assignmentId: "asgn_mm_1", gen: 2 },
    );
    const res = reconcileHistoricalParticipantFence({
      database: handle,
      workSessionId: sid,
      participantId: "part_claim_mm",
      assignmentId: "asgn_mm_1",
      executionGeneration: 2,
      cancellationIntentId: intentId,
      evidenceClass: "operator_attestation",
      authorizationConfirmationId: "op-auth-mm-1",
      confirmParticipantExecutionAbsent: true,
      absenceEvidence: "Independent verification for mismatched participant intent test",
      reason: "mismatch test",
      now,
    });
    assert.equal(res.ok, false);
    assert.match(res.reason ?? "", /does not match claim participant/i);
    assertUntouched(sid, intentId);
  }

  // 2) Intent assignment differs from claim assignment
  {
    const { sid, intentId } = seedMismatchCase(
      "asgn",
      { participantId: "part_claim_mm", assignmentId: "asgn_claim_mm", gen: 2 },
      { participantId: "part_claim_mm", assignmentId: "asgn_other_mm", gen: 2 },
    );
    const res = reconcileHistoricalParticipantFence({
      database: handle,
      workSessionId: sid,
      participantId: "part_claim_mm",
      assignmentId: "asgn_claim_mm",
      executionGeneration: 2,
      cancellationIntentId: intentId,
      evidenceClass: "operator_attestation",
      authorizationConfirmationId: "op-auth-mm-2",
      confirmParticipantExecutionAbsent: true,
      absenceEvidence: "Independent verification for mismatched assignment intent test",
      reason: "mismatch test",
      now,
    });
    assert.equal(res.ok, false);
    assert.match(res.reason ?? "", /does not match claim assignment/i);
    assertUntouched(sid, intentId);
  }

  // 3) Intent generation differs from claim generation
  {
    const { sid, intentId } = seedMismatchCase(
      "gen",
      { participantId: "part_claim_mm", assignmentId: "asgn_gen_mm", gen: 2 },
      { participantId: "part_claim_mm", assignmentId: "asgn_gen_mm", gen: 1 },
    );
    const res = reconcileHistoricalParticipantFence({
      database: handle,
      workSessionId: sid,
      participantId: "part_claim_mm",
      assignmentId: "asgn_gen_mm",
      executionGeneration: 2,
      cancellationIntentId: intentId,
      evidenceClass: "operator_attestation",
      authorizationConfirmationId: "op-auth-mm-3",
      confirmParticipantExecutionAbsent: true,
      absenceEvidence: "Independent verification for mismatched generation intent test",
      reason: "mismatch test",
      now,
    });
    assert.equal(res.ok, false);
    assert.match(res.reason ?? "", /does not match claim generation/i);
    assertUntouched(sid, intentId);
  }

  // 4) Missing caller executionGeneration for a modern claim (non-null assignment_id) refused
  {
    const { sid, intentId } = seedMismatchCase(
      "nogen",
      { participantId: "part_claim_mm", assignmentId: "asgn_nogen_mm", gen: 2 },
      { participantId: "part_claim_mm", assignmentId: "asgn_nogen_mm", gen: 2 },
    );
    const res = reconcileHistoricalParticipantFence({
      database: handle,
      workSessionId: sid,
      participantId: "part_claim_mm",
      assignmentId: "asgn_nogen_mm",
      cancellationIntentId: intentId,
      evidenceClass: "operator_attestation",
      authorizationConfirmationId: "op-auth-mm-4",
      confirmParticipantExecutionAbsent: true,
      absenceEvidence: "Independent verification omitting executionGeneration on modern claim",
      reason: "missing gen test",
      now,
    });
    assert.equal(res.ok, false);
    assert.match(res.reason ?? "", /requires explicit executionGeneration/i);
    assertUntouched(sid, intentId);
  }

  // 5) Replay from earlier assignment generation cannot satisfy a newer reconciliation
  {
    const { sid, intentId } = seedMismatchCase(
      "genreplay",
      { participantId: "part_claim_mm", assignmentId: "asgn_gen1", gen: 1 },
      { participantId: "part_claim_mm", assignmentId: "asgn_gen1", gen: 1 },
    );
    const first = reconcileHistoricalParticipantFence({
      database: handle,
      workSessionId: sid,
      participantId: "part_claim_mm",
      assignmentId: "asgn_gen1",
      executionGeneration: 1,
      cancellationIntentId: intentId,
      evidenceClass: "operator_attestation",
      authorizationConfirmationId: "op-auth-gen1",
      confirmParticipantExecutionAbsent: true,
      absenceEvidence: "Verified gen-1 participant execution absent",
      reason: "gen-1 recovery",
      now,
    });
    assert.equal(first.ok, true);
    // Simulate a newer assignment generation on the same session & participant (already cancelled without its own event)
    handle.sqlite.prepare(`
      update participant_task_claims
         set assignment_id = 'asgn_gen2', execution_generation = 2, status = 'cancelled', uncertain_termination = 0
       where work_session_id = ?
    `).run(sid);
    handle.sqlite.prepare(`
      update work_session_cancellation_intents
         set assignment_id = 'asgn_gen2', execution_generation = 2
       where id = ?
    `).run(intentId);
    const gen2 = reconcileHistoricalParticipantFence({
      database: handle,
      workSessionId: sid,
      participantId: "part_claim_mm",
      assignmentId: "asgn_gen2",
      executionGeneration: 2,
      cancellationIntentId: intentId,
      evidenceClass: "operator_attestation",
      authorizationConfirmationId: "op-auth-gen2",
      confirmParticipantExecutionAbsent: true,
      absenceEvidence: "Verified gen-2 participant execution absent",
      reason: "gen-2 recovery",
      now,
    });
    assert.equal(gen2.ok, true);
    assert.equal(gen2.alreadyReconciled, false, "gen-1 recovery event must NOT satisfy gen-2 idempotency check");
    assert.notEqual(gen2.recoveryEventId, first.recoveryEventId);
  }

  console.log("historical-reconciliation.test.ts: all assertions passed");
} finally {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
}
