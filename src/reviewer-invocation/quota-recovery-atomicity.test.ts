// K19-001/K19-002: atomic exact-row quota recovery + no future-clock watchdog sweep.
//
//   1. Two due quota-blocked invocations: recovery of the SECOND must not
//      resume the FIRST's outbox row (exact-row binding).
//   2. Injecting an outbox resume failure rolls back the invocation CAS —
//      neither side changes independently.
//   3. A provider cooldown beyond invocation A's lifetime must not expire
//      invocation B (no shared future-clock sweep).
//   4. Terminal-aggregate quota rows leave the due set.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import type { DatabaseHandle } from "../db/client.js";

const stateDir = mkdtempSync(join(tmpdir(), "k19-quota-"));
const db: DatabaseHandle = openDatabase(stateDir);
const outbox = createDispatchOutbox(db);
const invocations = new ReviewerInvocationStore(db);
try {
  // ── Fixtures: two invocations, each quota-blocked with a suspended outbox row. ──
  const mkInvocation = (id: string, deadlineIso?: string) => {
    db.sqlite.prepare(`
      insert into reviewer_invocations (
        id, route_id, route_epoch, resource_kind, resource_id, resource_revision,
        work_session_id, workspace_session_id, protocol, purpose, invocation_mode,
        transport, context_policy, state, revision, claim_generation, recovery_attempts,
        pickup_deadline_at, max_lifetime_at, created_at, updated_at
      ) values (
        ?, 'route_x', 1, 'review', ?, 1,
        'ws_k19', 'ws_k19', 'kontrol.review-browser-prompt.v1', 'review_loop', 'event_push',
        'https_webhook', 'isolated_invocation', 'blocked_quota', 1, 0, 0,
        ?, ?, datetime('now'), datetime('now')
      )
    `).run(id, `res-${id}`, deadlineIso ?? null, deadlineIso ?? null);
    db.sqlite.prepare("update reviewer_invocations set blocker_code = 'provider_rate_limited', blocker_reason = 'HTTP 429' where id = ?").run(id);
  };
  const mkOutboxRow = (id: string, invocationId: string, eligibleAtIso: string) => {
    db.sqlite.prepare(`
      insert into dispatch_outbox (
        id, event_type, aggregate_id, aggregate_revision, payload_json, status,
        attempt_count, failure_count, available_at, created_at, last_error
      ) values (?, 'reviewer.invocation.ready', ?, 1, '{}', 'suspended',
        1, 0, ?, datetime('now'), 'blocked_quota:provider_rate_limited')
    `).run(id, invocationId, eligibleAtIso);
  };

  const past = new Date(Date.now() - 60_000).toISOString();
  mkInvocation("inv_a", new Date(Date.now() + 60 * 60_000).toISOString());
  mkInvocation("inv_b", new Date(Date.now() + 60 * 60_000).toISOString());
  mkOutboxRow("ob_a", "inv_a", past);
  mkOutboxRow("ob_b", "inv_b", past);

  // ── 1. Exact-row binding: recovering B must not touch A's outbox row. ──
  const recoveredB = invocations.recoverDueQuotaDispatch({ invocationId: "inv_b", outboxId: "ob_b" });
  assert.equal(recoveredB.recovered, true, "inv_b must recover");
  const invA = invocations.get("inv_a")!;
  const invB = invocations.get("inv_b")!;
  assert.equal(invA.state, "blocked_quota", "inv_a must stay blocked (independent recovery)");
  assert.equal(invB.state, "pending", "inv_b must be pending");
  const obA = outbox.get("ob_a")!;
  const obB = outbox.get("ob_b")!;
  assert.equal(obA.status, "suspended", "inv_a's outbox row must stay suspended");
  assert.equal(obB.status, "pending", "inv_b's own outbox row must resume");

  // ── 2. Rollback: force the outbox resume to fail via a BEFORE UPDATE trigger
  //       that swallows the update (RAISE(IGNORE)), proving the invocation CAS
  //       rolls back with the failed outbox resume — neither side changes alone. ──
  db.sqlite.prepare("update reviewer_invocations set state = 'blocked_quota', blocker_code = 'provider_rate_limited' where id = 'inv_b'").run();
  db.sqlite.prepare("update dispatch_outbox set status = 'suspended', last_error = 'blocked_quota:provider_rate_limited' where id = 'ob_b'").run();
  db.sqlite.prepare(`
    create trigger k19_sabotage_resume before update on dispatch_outbox
    when old.id = 'ob_b' and new.status = 'pending'
    begin
      select raise(ignore);
    end
  `).run();
  assert.throws(
    () => invocations.recoverDueQuotaDispatch({ invocationId: "inv_b", outboxId: "ob_b" }),
    /resume failed/,
    "resume failure must roll back the whole transaction",
  );
  db.sqlite.prepare("drop trigger k19_sabotage_resume").run();
  const invBAfter = invocations.get("inv_b")!;
  assert.equal(invBAfter.state, "blocked_quota", "invocation CAS must roll back with the failed outbox resume");
  assert.equal(invBAfter.revision, 2, "rollback restores the pre-transaction revision (first recovery's bump intact)");
  // After removing the trigger, the same recovery succeeds.
  const retried = invocations.recoverDueQuotaDispatch({ invocationId: "inv_b", outboxId: "ob_b" });
  assert.equal(retried.recovered, true, "recovery succeeds once the sabotage is removed");

  // ── 3. Future cooldown for one provider must not expire the other. ──
  const longCooldownAt = Date.now() + 8 * 60 * 60_000; // 8h cooldown
  const shortDeadlineA = new Date(Date.now() + 60 * 60_000).toISOString();
  mkInvocation("inv_c", shortDeadlineA);
  mkInvocation("inv_d", new Date(Date.now() + 60 * 60_000).toISOString());
  const disposed = invocations.expireInvocationForQuotaCooldown({
    invocationId: "inv_c",
    cooldownEligibleAtMs: longCooldownAt,
  });
  assert.equal(disposed.expired, false, "no future-clock sweep");
  const invC = invocations.get("inv_c")!;
  assert.equal(invC.state, "blocked_quota", "inv_c stays blocked, awaiting natural expiry");
  assert.equal(invC.blockerCode, "quota_cooldown_exceeds_lifetime", "inv_c carries the distinct blocker");
  const invD = invocations.get("inv_d")!;
  assert.equal(invD.state, "blocked_quota", "inv_d untouched");
  assert.notEqual(invD.blockerCode, "quota_cooldown_exhausted", "inv_d has no cooldown marker");
  // Ordinary watchdog at REAL time does not expire either (deadlines in the future).
  const sweep = invocations.sweepExpiredWatchdogs(new Date());
  assert.ok(!sweep.expiredIds.includes("inv_c") && !sweep.expiredIds.includes("inv_d"), "real-time sweep touches neither");

  // ── 4. Terminal aggregate reconciliation leaves the due set. ──
  db.sqlite.prepare("update reviewer_invocations set state = 'superseded' where id = 'inv_a'").run();
  const nowIso = new Date().toISOString();
  const reconciled = outbox.reconcileTerminalQuotaRows("reviewer.invocation.ready", nowIso);
  assert.equal(reconciled, 1, "inv_a's terminal row is reconciled");
  assert.equal(outbox.get("ob_a")!.status, "dead_lettered", "terminal row dead-lettered");
  const dueAfter = outbox.dueQuotaBlockedRows("reviewer.invocation.ready", nowIso);
  assert.ok(!dueAfter.some((r) => r.aggregateId === "inv_a"), "terminal row no longer due");

  console.log("K19-001/K19-002 quota recovery: all assertions passed");
} finally {
  db.close();
  rmSync(stateDir, { recursive: true, force: true });
}
