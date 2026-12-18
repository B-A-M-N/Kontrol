/**
 * K-REV-085: Comprehensive live cancellation fault-injection & invariant suite.
 *
 * Covers every required fail-closed scenario:
 *  1. Direct-child query fails -> remain `cancelling`, never terminalize.
 *  2. Parent-child query fails -> parent remains fenced in `cancelling`.
 *  3. Participant claim lookup fails -> do not assume no participant execution.
 *  4. Intent insert fails -> transaction rolls back; never pretend durable request succeeded.
 *  5. Intent enumeration fails -> never report an empty queue; throw retryable error.
 *  6. Participant claim update fails during finalizeCancellation -> roll back terminalization.
 *  7. Reconciliation partially fails -> preserve pending work, process independent intents, throw retryable error.
 *  8. Participant ACK arrives while correlated ACP run remains active -> remain `cancelling`.
 *  9. ACP event arrives from superseded attempt -> refuse to use it as current-attempt proof.
 * 10. Restart occurs during cancellation -> reconciliation resumes from durable state without duplicating or losing intents.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRegistryManager, type AgentRegistryManager } from "../acp-registry.js";
import { createContinuationManager, type ContinuationManager } from "../continuation.js";
import { openDatabase, type DatabaseHandle } from "../db/client.js";
import { createDispatchOutbox, type DispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore, type EventStore } from "../event-log.js";
import { createWorkSessionManager, type WorkSessionManager } from "../work-sessions.js";
import {
  listNonTerminalDirectChildren,
  listPendingCancellationIntentsForParticipant,
} from "./cancellation-quiescence.js";
import { createCancellationService } from "./cancellation-service.js";
import { WorkflowError } from "./types.js";

function seedWorkspace(db: DatabaseHandle, workspaceSessionId: string, root: string): void {
  const now = new Date().toISOString();
  db.sqlite.prepare(`
    insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at)
    values (?, ?, 'active', 'checkout', 'false', ?, ?)
    on conflict(id) do nothing
  `).run(workspaceSessionId, root, now, now);
}

function withFixture(fn: (ctx: {
  dir: string;
  dbPath: string;
  db: DatabaseHandle;
  workSessions: WorkSessionManager;
  eventStore: EventStore;
  continuationManager: ContinuationManager;
  agentRegistry: AgentRegistryManager;
  dispatchOutbox: DispatchOutbox;
  service: ReturnType<typeof createCancellationService>;
}) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "kontrol-cancel-fault-"));
  const dbPath = join(dir, "kontrol.sqlite");
  const db = openDatabase(dir);
  for (let i = 1; i <= 9; i += 1) seedWorkspace(db, `ws-f${i}`, dir);
  const workSessions = createWorkSessionManager(db);
  const eventStore = createEventStore(db);
  const continuationManager = createContinuationManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const dispatchOutbox = createDispatchOutbox(db);
  const service = createCancellationService({
    db,
    workSessions,
    eventStore,
    continuationManager,
    agentRegistry,
    dispatchOutbox,
  });
  try {
    fn({ dir, dbPath, db, workSessions, eventStore, continuationManager, agentRegistry, dispatchOutbox, service });
  } finally {
    workSessions.close();
    agentRegistry.close();
    eventStore.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Intercept `db.sqlite.prepare(sql)` to inject a simulated SQLite I/O or lock
 * failure whenever `predicate(sql)` matches. Restores the original method via
 * the returned cleanup callback.
 */
function injectPrepareFailure(
  db: DatabaseHandle,
  predicate: (sql: string) => boolean,
  errorMessage = "SQLITE_BUSY: database is locked (injected fault)",
): () => void {
  const sqlite = db.sqlite as unknown as { prepare: (sql: string) => unknown };
  const originalPrepare = sqlite.prepare.bind(sqlite);
  sqlite.prepare = (sql: string) => {
    if (predicate(sql)) {
      throw new Error(errorMessage);
    }
    return originalPrepare(sql);
  };
  return () => {
    sqlite.prepare = originalPrepare;
  };
}

function seedParticipantClaim(
  db: DatabaseHandle,
  input: {
    workSessionId: string;
    participantId: string;
    assignmentId: string;
    status: string;
    executionGeneration?: number;
    uncertainTermination?: number;
  },
): void {
  const now = new Date().toISOString();
  const leaseUntil = new Date(Date.now() + 300_000).toISOString();
  db.sqlite.prepare(`
    insert into participants (participant_id, display_name, principal_id, transport_type, enrollment_status, created_at, updated_at, last_heartbeat_at)
    values (?, ?, ?, 'http_pull', 'active', ?, ?, ?)
    on conflict(participant_id) do nothing
  `).run(input.participantId, `Participant ${input.participantId}`, `principal_${input.participantId}`, now, now, now);
  db.sqlite.prepare(`
    insert into participant_task_claims (
      work_session_id, participant_id, claim_token, status,
      claimed_at, lease_expires_at, created_at, updated_at,
      assignment_id, execution_generation, uncertain_termination
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.workSessionId,
    input.participantId,
    `tok_${input.assignmentId}`,
    input.status,
    now,
    leaseUntil,
    now,
    now,
    input.assignmentId,
    input.executionGeneration ?? 1,
    input.uncertainTermination ?? 0,
  );
}

// ---------------------------------------------------------------------------
// 1. Direct-child query fails -> remain `cancelling` (never terminalize)
// ---------------------------------------------------------------------------
withFixture(({ db, workSessions, eventStore, service }) => {
  const session = workSessions.create({ workspaceSessionId: "ws-f1", submittedBy: "owner" });
  workSessions.updateStatus(session.id, "cancelling");

  const restore = injectPrepareFailure(
    db,
    (sql) => sql.includes("from work_sessions where parent_work_session_id = ?"),
  );
  try {
    assert.throws(
      () => listNonTerminalDirectChildren(db, session.id),
      (err) => err instanceof WorkflowError && err.code === "server_error",
      "listNonTerminalDirectChildren must throw on DB failure instead of returning []",
    );
    assert.throws(
      () => service.finalizeCancellation({ sessionId: session.id, reason: "attempt finalize during DB error" }),
      (err) => err instanceof WorkflowError,
      "finalizeCancellation must fail closed when direct-child inspection fails",
    );
  } finally {
    restore();
  }

  assert.equal(workSessions.get(session.id)?.status, "cancelling", "session must remain cancelling after child-query fault");
  const cancelledEvents = eventStore.getEventsForSession(session.id).filter((e) => e.type === "agent.run.cancelled");
  assert.equal(cancelledEvents.length, 0, "no agent.run.cancelled event may be emitted when child query fails");
});

// ---------------------------------------------------------------------------
// 2. Parent-child query fails -> parent remains fenced in `cancelling`
// ---------------------------------------------------------------------------
withFixture(({ db, workSessions, eventStore, service }) => {
  const parent = workSessions.create({ workspaceSessionId: "ws-f2", submittedBy: "owner" });
  const child = workSessions.create({ workspaceSessionId: "ws-f2", submittedBy: "owner" });
  db.sqlite.prepare("update work_sessions set parent_work_session_id = ? where id = ?").run(parent.id, child.id);
  workSessions.updateStatus(parent.id, "cancelling");
  workSessions.updateStatus(child.id, "cancelling");

  // Allow child's own child-query to succeed, then fail parent's child-query.
  const sqlite = db.sqlite as unknown as { prepare: (sql: string) => unknown };
  const originalPrepare = sqlite.prepare.bind(sqlite);
  let childQueryCalls = 0;
  sqlite.prepare = (sql: string) => {
    if (sql.includes("from work_sessions where parent_work_session_id = ?")) {
      childQueryCalls += 1;
      // Calls 1 & 2 are for child (pre-tx + in-tx); call 3 is parent check in maybeFinalizeParentIfQuiesced.
      if (childQueryCalls >= 3) {
        throw new Error("SQLITE_IOERR: parent child-list fault");
      }
    }
    return originalPrepare(sql);
  };
  try {
    const childResult = service.finalizeCancellation({ sessionId: child.id, reason: "child stopped" });
    assert.equal(childResult.status, "cancelled");
  } finally {
    sqlite.prepare = originalPrepare;
  }

  assert.equal(workSessions.get(child.id)?.status, "cancelled");
  assert.equal(workSessions.get(parent.id)?.status, "cancelling", "parent must remain fenced in cancelling when parent-child query fails");
  const parentCancelEvents = eventStore.getEventsForSession(parent.id).filter((e) => e.type === "agent.run.cancelled");
  assert.equal(parentCancelEvents.length, 0, "parent must not emit agent.run.cancelled when child check failed");
});

// ---------------------------------------------------------------------------
// 3. Participant claim lookup fails -> do not assume no participant execution
// ---------------------------------------------------------------------------
withFixture(({ db, workSessions, service }) => {
  const session = workSessions.create({ workspaceSessionId: "ws-f3", submittedBy: "owner" });

  const restore = injectPrepareFailure(
    db,
    (sql) => sql.includes("from participant_task_claims"),
  );
  try {
    assert.throws(
      () => service.cancelSession({ sessionId: session.id, reason: "cancel during claim lookup fault" }),
      /SQLITE_BUSY/,
      "cancelSession must abort rather than silently assuming no external participant claim exists",
    );
  } finally {
    restore();
  }
  assert.notEqual(workSessions.get(session.id)?.status, "cancelled", "session must never finalize to cancelled on claim lookup fault");

  // Also verify finalizeCancellation stays fenced when claim lookup fails.
  workSessions.updateStatus(session.id, "cancelling");
  const restore2 = injectPrepareFailure(
    db,
    (sql) => sql.includes("from participant_task_claims"),
  );
  try {
    const res = service.finalizeCancellation({ sessionId: session.id, reason: "attempt finalize" });
    assert.equal(res.status, "cancelling", "finalizeCancellation must remain cancelling when participant claim lookup fails");
  } finally {
    restore2();
  }
  assert.equal(workSessions.get(session.id)?.status, "cancelling");
});

// ---------------------------------------------------------------------------
// 4. Intent insert fails -> do not proceed as though cancellation was durably requested
// ---------------------------------------------------------------------------
withFixture(({ db, workSessions, eventStore, service }) => {
  const session = workSessions.create({ workspaceSessionId: "ws-f4", submittedBy: "owner" });
  seedParticipantClaim(db, {
    workSessionId: session.id,
    participantId: "part_f4",
    assignmentId: "asgn_f4",
    status: "executing",
    executionGeneration: 1,
  });

  const restore = injectPrepareFailure(
    db,
    (sql) => sql.includes("insert into work_session_cancellation_intents"),
  );
  try {
    assert.throws(
      () => service.cancelSession({ sessionId: session.id, reason: "cancel during intent insert fault" }),
      /SQLITE_BUSY/,
      "cancelSession must roll back when durable cancellation intent insert fails",
    );
  } finally {
    restore();
  }

  assert.equal(workSessions.get(session.id)?.status, "in_progress", "work session status must roll back on intent insert failure");
  const claimRow = db.sqlite.prepare("select status from participant_task_claims where work_session_id = ?").get(session.id) as { status: string };
  assert.equal(claimRow.status, "executing", "participant claim status must roll back on intent insert failure");
  const reqEvents = eventStore.getEventsForSession(session.id).filter((e) => e.type === "agent.run.cancellation_requested");
  assert.equal(reqEvents.length, 0, "no cancellation_requested event may persist when transaction rolled back");
});

// ---------------------------------------------------------------------------
// 5. Intent enumeration fails -> do not report an empty queue
// ---------------------------------------------------------------------------
withFixture(({ db, service }) => {
  const restore = injectPrepareFailure(
    db,
    (sql) => sql.includes("from work_session_cancellation_intents"),
  );
  try {
    assert.throws(
      () => listPendingCancellationIntentsForParticipant(db, "part_f5"),
      (err) => err instanceof WorkflowError && err.code === "server_error" && err.httpStatus === 500,
      "listPendingCancellationIntentsForParticipant must throw retryable error on DB failure",
    );
    assert.throws(
      () => service.reconcileCancellationIntents(),
      (err) => err instanceof WorkflowError && err.code === "server_error" && err.httpStatus === 500,
      "reconcileCancellationIntents must throw retryable error when intent enumeration fails",
    );
  } finally {
    restore();
  }
});

// ---------------------------------------------------------------------------
// 6. Participant claim update fails during finalizeCancellation -> roll back terminalization
// ---------------------------------------------------------------------------
withFixture(({ db, workSessions, eventStore, service }) => {
  const session = workSessions.create({ workspaceSessionId: "ws-f6", submittedBy: "owner" });
  workSessions.updateStatus(session.id, "cancelling");

  const restore = injectPrepareFailure(
    db,
    (sql) => sql.includes("update participant_task_claims"),
  );
  try {
    assert.throws(
      () => service.finalizeCancellation({ sessionId: session.id, reason: "finalize during claim update fault" }),
      /SQLITE_BUSY/,
      "finalizeCancellation must throw when participant_task_claims update fails",
    );
  } finally {
    restore();
  }

  assert.equal(workSessions.get(session.id)?.status, "cancelling", "session must remain cancelling after rolled-back claim update");
  const cancelEvents = eventStore.getEventsForSession(session.id).filter((e) => e.type === "agent.run.cancelled");
  assert.equal(cancelEvents.length, 0, "no agent.run.cancelled event may be committed when transaction rolls back");
});

// ---------------------------------------------------------------------------
// 7. Reconciliation partially fails -> preserve pending work & emit retryable failure
// ---------------------------------------------------------------------------
withFixture(({ db, workSessions, service }) => {
  const parent = workSessions.create({ workspaceSessionId: "ws-f7", submittedBy: "owner" });
  const childFail = workSessions.create({ workspaceSessionId: "ws-f7", submittedBy: "owner" });
  const childOk = workSessions.create({ workspaceSessionId: "ws-f7", submittedBy: "owner" });
  db.sqlite.prepare("update work_sessions set parent_work_session_id = ? where id in (?, ?)").run(parent.id, childFail.id, childOk.id);
  workSessions.updateStatus(parent.id, "cancelling");

  const now = new Date().toISOString();
  db.sqlite.prepare(`
    insert into work_session_cancellation_intents (
      id, parent_work_session_id, target_work_session_id, reason, status, created_at
    ) values (?, ?, ?, ?, 'pending', ?), (?, ?, ?, ?, 'pending', ?)
  `).run(
    "wscancel_f7_fail", parent.id, childFail.id, "parent cancelled", now,
    "wscancel_f7_ok", parent.id, childOk.id, "parent cancelled", now,
  );

  // Inject a failure specifically when cancelling `childFail` (on its participant claim lookup).
  const sqlite = db.sqlite as unknown as { prepare: (sql: string) => Record<string, unknown> };
  const originalPrepare = sqlite.prepare.bind(sqlite);
  sqlite.prepare = (sql: string) => {
    const stmt = originalPrepare(sql);
    if (sql.includes("from participant_task_claims")) {
      const origGet = (stmt.get as (...args: unknown[]) => unknown).bind(stmt);
      return new Proxy(stmt, {
        get(target, prop) {
          if (prop === "get") {
            return (...args: unknown[]) => {
              if (args[0] === childFail.id) {
                throw new Error("SQLITE_BUSY: transient fault on childFail");
              }
              return origGet(...args);
            };
          }
          const val = target[prop as string];
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
    }
    return stmt;
  };
  try {
    assert.throws(
      () => service.reconcileCancellationIntents(parent.id),
      (err) => err instanceof WorkflowError && /partially failed/i.test(err.message),
      "reconcileCancellationIntents must report partial failure explicitly",
    );
  } finally {
    sqlite.prepare = originalPrepare;
  }

  // childOk succeeded, childFail's intent remains pending, parent remains cancelling.
  assert.equal(workSessions.get(childOk.id)?.status, "cancelled", "independent child intent should still progress");
  assert.equal(workSessions.get(childFail.id)?.status, "in_progress", "failed child must not be marked cancelled");
  assert.equal(workSessions.get(parent.id)?.status, "cancelling", "parent must remain cancelling while failed child is pending");
  const pendingIntent = db.sqlite.prepare("select status from work_session_cancellation_intents where id = ?").get("wscancel_f7_fail") as { status: string };
  assert.equal(pendingIntent.status, "pending", "failed child intent must remain pending for retry");

  // Retry reconciliation without the injected fault -> completes cleanly and finalizes parent.
  const retried = service.reconcileCancellationIntents(parent.id);
  assert.ok(retried >= 1);
  assert.equal(workSessions.get(childFail.id)?.status, "cancelled");
  assert.equal(workSessions.get(parent.id)?.status, "cancelled");
});

// ---------------------------------------------------------------------------
// 8. Participant ACK arrives while correlated ACP run remains active -> remain `cancelling`
// ---------------------------------------------------------------------------
withFixture(({ db, workSessions, agentRegistry, eventStore, service }) => {
  const session = workSessions.create({ workspaceSessionId: "ws-f8", submittedBy: "owner" });
  seedParticipantClaim(db, {
    workSessionId: session.id,
    participantId: "part_f8",
    assignmentId: "asgn_f8",
    status: "executing",
    executionGeneration: 1,
  });
  const run = agentRegistry.createRun({
    agentName: "crush-f8",
    workspaceSessionId: "ws-f8",
    workSessionId: session.id,
    status: "running",
    remoteRunId: "remote_f8",
    attemptNumber: 1,
  });
  agentRegistry.beginDispatchAttempt({ key: "disp_f8_a1", runId: run.runId, attemptNumber: 1 });
  agentRegistry.updateDispatchAttempt("disp_f8_a1", { status: "accepted", remoteRunId: "remote_f8" });

  const cancelled = service.cancelSession({ sessionId: session.id, reason: "mixed participant + ACP cancel" });
  assert.equal(cancelled.status, "cancelling");

  const intents = listPendingCancellationIntentsForParticipant(db, "part_f8", session.id);
  assert.equal(intents.length, 1);

  // Participant confirms termination, but correlated ACP run is STILL active/cancelling!
  const ack = service.acknowledgeParticipantCancellation({
    sessionId: session.id,
    participantId: "part_f8",
    assignmentId: "asgn_f8",
    executionGeneration: 1,
    cancellationIntentId: intents[0]!.id,
    terminationReceiptId: "receipt_f8_ok",
  });
  assert.equal(ack.alreadyCommitted, false);
  assert.equal(ack.status, "cancelling", "session MUST remain cancelling while correlated ACP run is still live");
  assert.equal(workSessions.get(session.id)?.status, "cancelling");
  assert.equal(
    eventStore.getEventsForSession(session.id).filter((e) => e.type === "agent.run.cancelled").length,
    0,
    "no agent.run.cancelled event may be emitted while correlated ACP run is still active",
  );

  // Once the exact current-attempt ACP cancellation event arrives, finalization succeeds.
  const finalized = service.finalizeCancellation({
    sessionId: session.id,
    reason: "adapter confirmed stop",
    adapterEvent: {
      id: "evt_f8_cancel",
      runId: run.runId,
      remoteRunId: "remote_f8",
      attemptNumber: 1,
      dispatchIdempotencyKey: "disp_f8_a1",
    },
  });
  assert.equal(finalized.status, "cancelled");
  assert.equal(workSessions.get(session.id)?.status, "cancelled");
});

// ---------------------------------------------------------------------------
// 9. ACP event arrives from superseded attempt -> cannot serve as current-attempt proof
// ---------------------------------------------------------------------------
withFixture(({ workSessions, agentRegistry, eventStore, service }) => {
  const session = workSessions.create({ workspaceSessionId: "ws-f9", submittedBy: "owner" });
  const run = agentRegistry.createRun({
    agentName: "crush-f9",
    workspaceSessionId: "ws-f9",
    workSessionId: session.id,
    status: "cancelling",
    remoteRunId: "remote_f9_a2",
    attemptNumber: 2,
  });
  agentRegistry.beginDispatchAttempt({ key: "disp_f9_a2", runId: run.runId, attemptNumber: 2 });
  agentRegistry.updateDispatchAttempt("disp_f9_a2", { status: "accepted", remoteRunId: "remote_f9_a2" });
  workSessions.updateStatus(session.id, "cancelling");

  const staleAttemptResult = service.finalizeCancellation({
    sessionId: session.id,
    reason: "superseded attempt cancelled",
    adapterEvent: {
      id: "evt_f9_stale_a1",
      runId: run.runId,
      remoteRunId: "remote_f9_a2",
      attemptNumber: 1,
      dispatchIdempotencyKey: "disp_f9_a1",
    },
  });
  assert.equal(staleAttemptResult.status, "cancelling", "superseded attempt event must NOT finalize session");
  assert.equal(workSessions.get(session.id)?.status, "cancelling");
  assert.equal(eventStore.getEventById("evt_f9_stale_a1"), undefined);
  assert.equal(eventStore.getEventsForSession(session.id).filter((e) => e.type === "agent.run.cancelled").length, 0);
});

// ---------------------------------------------------------------------------
// 10. Restart occurs during cancellation -> resumes from durable state cleanly
// ---------------------------------------------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "kontrol-cancel-restart-"));
  let parentId = "";
  let childId = "";
  let intentId = "";

  // Process 1: initiate cancellation with an active federated child; simulate crash/restart before ack.
  {
    const db1 = openDatabase(dir);
    seedWorkspace(db1, "ws-f10", dir);
    const ws1 = createWorkSessionManager(db1);
    const ev1 = createEventStore(db1);
    const cm1 = createContinuationManager(db1);
    const ar1 = createAgentRegistryManager(db1);
    const out1 = createDispatchOutbox(db1);
    const svc1 = createCancellationService({
      db: db1,
      workSessions: ws1,
      eventStore: ev1,
      continuationManager: cm1,
      agentRegistry: ar1,
      dispatchOutbox: out1,
    });
    const parent = ws1.create({ workspaceSessionId: "ws-f10", submittedBy: "owner" });
    const child = ws1.create({ workspaceSessionId: "ws-f10", submittedBy: "owner" });
    parentId = parent.id;
    childId = child.id;
    db1.sqlite.prepare("update work_sessions set parent_work_session_id = ? where id = ?").run(parentId, childId);
    seedParticipantClaim(db1, {
      workSessionId: childId,
      participantId: "part_f10",
      assignmentId: "asgn_f10",
      status: "executing",
      executionGeneration: 1,
    });

    const cancelRes = svc1.cancelSession({ sessionId: parentId, reason: "restart durability test" });
    assert.equal(cancelRes.status, "cancelling");
    assert.equal(ws1.get(childId)?.status, "cancelling");

    const intentsBefore = listPendingCancellationIntentsForParticipant(db1, "part_f10", childId);
    assert.equal(intentsBefore.length, 1);
    intentId = intentsBefore[0]!.id;

    ws1.close();
    ar1.close();
    ev1.close();
    db1.close();
  }

  // Process 2 (fresh instance after restart): reconcile without duplicating intents, then ack child -> parent finalizes.
  {
    const db2 = openDatabase(dir);
    const ws2 = createWorkSessionManager(db2);
    const ev2 = createEventStore(db2);
    const cm2 = createContinuationManager(db2);
    const ar2 = createAgentRegistryManager(db2);
    const out2 = createDispatchOutbox(db2);
    const svc2 = createCancellationService({
      db: db2,
      workSessions: ws2,
      eventStore: ev2,
      continuationManager: cm2,
      agentRegistry: ar2,
      dispatchOutbox: out2,
    });

    svc2.reconcileCancellationIntents();
    const intentsAfterRestart = listPendingCancellationIntentsForParticipant(db2, "part_f10", childId);
    assert.equal(intentsAfterRestart.length, 1, "reconcile after restart must not duplicate or lose intents");
    assert.equal(intentsAfterRestart[0]!.id, intentId, "intent identity must remain stable across restart");
    assert.equal(ws2.get(parentId)?.status, "cancelling");
    assert.equal(ws2.get(childId)?.status, "cancelling");

    const ack = svc2.acknowledgeParticipantCancellation({
      sessionId: childId,
      participantId: "part_f10",
      assignmentId: "asgn_f10",
      executionGeneration: 1,
      cancellationIntentId: intentId,
      terminationReceiptId: "receipt_f10_post_restart",
    });
    assert.equal(ack.status, "cancelled");
    assert.equal(ws2.get(childId)?.status, "cancelled");
    assert.equal(ws2.get(parentId)?.status, "cancelled", "parent must finalize once child quiesces after restart");

    ws2.close();
    ar2.close();
    ev2.close();
    db2.close();
  }

  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 11. Terminal ACP run status with active worker lease MUST fail closed
// ---------------------------------------------------------------------------
withFixture(({ workSessions, agentRegistry, eventStore, service }) => {
  const session = workSessions.create({ workspaceSessionId: "ws-f1", submittedBy: "owner" });
  const run = agentRegistry.createRun({
    agentName: "crush-f11",
    workspaceSessionId: "ws-f1",
    workSessionId: session.id,
    status: "completed",
    remoteRunId: "remote_f11",
    attemptNumber: 1,
  });
  agentRegistry.updateRun(run.runId, { workerLeaseUntil: new Date(Date.now() + 120_000).toISOString() });
  workSessions.updateStatus(session.id, "cancelling");

  const res = service.finalizeCancellation({
    sessionId: session.id,
    reason: "attempt finalize while lease active",
    terminalProof: { kind: "remote_absent_confirmed", runId: run.runId, statusCode: 404 },
  });
  assert.equal(res.status, "cancelling", "active workerLeaseUntil MUST block finalization even when run.status is terminal");
  assert.equal(workSessions.get(session.id)?.status, "cancelling");
  assert.equal(eventStore.getEventsForSession(session.id).filter((e) => e.type === "agent.run.cancelled").length, 0);
});

// ---------------------------------------------------------------------------
// 12. Unbacked typed proofs (peer_cancellation_receipt, remote_absent_confirmed,
//     operator_historical_recovery) MUST fail closed without durable SQLite proof
// ---------------------------------------------------------------------------
withFixture(({ workSessions, agentRegistry, service }) => {
  const session = workSessions.create({ workspaceSessionId: "ws-f2", submittedBy: "owner" });
  const run = agentRegistry.createRun({
    agentName: "crush-f12",
    workspaceSessionId: "ws-f2",
    workSessionId: session.id,
    status: "cancelling",
    attemptNumber: 1,
  });
  // Missing remoteRunId AND missing/non-unstarted dispatch attempt: NOT proof of non-dispatch!
  workSessions.updateStatus(session.id, "cancelling");

  // (a) Unbacked peer_cancellation_receipt (no peer_jobs row exists)
  const peerRes = service.finalizeCancellation({
    sessionId: session.id,
    reason: "forged peer receipt",
    terminalProof: { kind: "peer_cancellation_receipt", peerJobId: "pjob_nonexistent" },
  });
  assert.equal(peerRes.status, "cancelling", "unbacked peer_cancellation_receipt MUST fail closed");

  // (b) remote_absent_confirmed with missing remoteRunId and no unstarted/rejected attempt
  const absentRes = service.finalizeCancellation({
    sessionId: session.id,
    reason: "missing remoteRunId without unstarted attempt",
    terminalProof: { kind: "remote_absent_confirmed", runId: run.runId, statusCode: 404 },
  });
  assert.equal(absentRes.status, "cancelling", "missing remoteRunId without confirmed unstarted/rejected attempt MUST fail closed");

  // (c) operator_historical_recovery with non-existent recoveryEventId
  const histRes = service.finalizeCancellation({
    sessionId: session.id,
    reason: "forged recovery event",
    terminalProof: { kind: "operator_historical_recovery", recoveryEventId: "evt_part_recovery_fake" },
  });
  assert.equal(histRes.status, "cancelling", "unbacked operator_historical_recovery MUST fail closed");
  assert.equal(workSessions.get(session.id)?.status, "cancelling");
});

// ---------------------------------------------------------------------------
// 13. Parent cancellation reconciliation recovers via committed outbox &
//     reconcileCancellationIntents even after transient parent-check fault or
//     when child intents were already marked completed
// ---------------------------------------------------------------------------
withFixture(({ db, workSessions, dispatchOutbox, service }) => {
  const parent = workSessions.create({ workspaceSessionId: "ws-f3", submittedBy: "owner" });
  const child = workSessions.create({ workspaceSessionId: "ws-f3", submittedBy: "owner" });
  db.sqlite.prepare("update work_sessions set parent_work_session_id = ? where id = ?").run(parent.id, child.id);
  workSessions.updateStatus(parent.id, "cancelling");
  workSessions.updateStatus(child.id, "cancelling");

  const now = new Date().toISOString();
  db.sqlite.prepare(`
    insert into work_session_cancellation_intents (
      id, parent_work_session_id, target_work_session_id, reason, status, created_at
    ) values (?, ?, ?, 'parent cancelled', 'dispatched', ?)
  `).run("wscancel_f13_child", parent.id, child.id, now);

  // Inject transient DB error on parent's child-list check during child finalization.
  const sqlite = db.sqlite as unknown as { prepare: (sql: string) => unknown };
  const originalPrepare = sqlite.prepare.bind(sqlite);
  let childQueryCalls = 0;
  sqlite.prepare = (sql: string) => {
    if (sql.includes("from work_sessions where parent_work_session_id = ?")) {
      childQueryCalls += 1;
      if (childQueryCalls >= 3) throw new Error("SQLITE_BUSY: transient parent check failure");
    }
    return originalPrepare(sql);
  };
  try {
    assert.equal(service.finalizeCancellation({ sessionId: child.id, reason: "child done" }).status, "cancelled");
  } finally {
    sqlite.prepare = originalPrepare;
  }

  // Child is cancelled, parent is still cancelling, child intent is NOT prematurely completed,
  // AND a durable `work_session.cancellation.reconcile_parent` outbox event was enqueued!
  assert.equal(workSessions.get(parent.id)?.status, "cancelling");
  const intentRow = db.sqlite.prepare("select status from work_session_cancellation_intents where id = ?").get("wscancel_f13_child") as { status: string };
  assert.equal(intentRow.status, "dispatched", "child intent must NOT be prematurely marked completed when parent check fails");
  const parentOutbox = dispatchOutbox.listByAggregate(parent.id).filter((e) => e.eventType === "work_session.cancellation.reconcile_parent" && e.status === "pending");
  assert.equal(parentOutbox.length, 1, "durable parent reconciliation outbox event must be enqueued");

  // Even if the child intent HAD already been marked completed (e.g. legacy state),
  // reconcileCancellationIntents() still discovers and finalizes the stranded cancelling parent!
  db.sqlite.prepare("update work_session_cancellation_intents set status = 'completed', completed_at = ? where id = ?").run(now, "wscancel_f13_child");
  const recovered = service.reconcileCancellationIntents(parent.id);
  assert.ok(recovered >= 1, "reconcileCancellationIntents must recover stranded cancelling parent");
  assert.equal(workSessions.get(parent.id)?.status, "cancelled", "parent must finalize to cancelled on recovery");
});

console.log("cancellation-fault-injection: all 13 fault-injection & quiescence invariants passed");
