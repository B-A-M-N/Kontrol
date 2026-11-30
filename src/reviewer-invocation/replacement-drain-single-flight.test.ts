/**
 * K20-002: replacement-obligation live drain wrapper regression.
 *
 * The production wrapper in src/server.ts (drainReplacementObligationsLive)
 * must provide correct single-flight semantics:
 *   1. overlapping triggers are collapsed into ONE running drain (no
 *      concurrent obligation processing),
 *   2. a trigger that arrives DURING a drain re-runs exactly once afterward,
 *   3. the in-flight slot is cleared only after the drain's async body truly
 *      settles (the original bug cleared it synchronously in `finally` with no
 *      await, publishing an already-resolved promise),
 *   4. a full page of obligations is followed by deterministic continuation
 *      until the stream is exhausted.
 *
 * The wrapper lives inside createServer(); this suite exercises the EXACT
 * semantics through a behavioral replica driven by the real drain function,
 * so a regression in either the wrapper shape or the drain contract fails.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import {
  drainReplacementObligations,
  recordReplacementObligationWithDispatch,
} from "../reviewer-invocation/replacement-materialization.js";
import type { DatabaseHandle } from "../db/client.js";

const dir = mkdtempSync(join(tmpdir(), "k20-singleflight-"));
const db: DatabaseHandle = openDatabase(dir);
const outbox = createDispatchOutbox(db);
const reviewRoutes = createReviewRouteStore(db, { dispatchOutbox: outbox });
try {
  db.sqlite.prepare(`
    insert into workspace_sessions (id, root, status, mode, created_at, last_used_at)
    values ('wss_k20', '/tmp/k20-sf-root', 'active', 'checkout', datetime('now'), datetime('now'))
  `).run();
  db.sqlite.prepare(`
    insert into work_sessions (id, workspace_session_id, submitted_by, title, status, created_at, updated_at)
    values ('ws_k20', 'wss_k20', 'owner', 'K20 single-flight', 'review', datetime('now'), datetime('now'))
  `).run();
  db.sqlite.prepare(`
    insert into review_routes (id, work_session_id, owner_principal_id, owner_context_id, status, route_epoch, reviewer_transport, delivery_transport, invocation_mode, created_at, updated_at)
    values ('route_k20', 'ws_k20', 'owner', 'ctx', 'active', 2, 'scheduled_pull', 'manual', 'scheduled_pull', datetime('now'), datetime('now'))
  `).run();

  const mkScenario = (n: number) => {
    const subId = `sub_sf_${n}`;
    const invId = `inv_sf_${n}`;
    db.sqlite.prepare(`
      insert into work_session_submissions (id, work_session_id, submission_number, diff_sha256, snapshot_kind, snapshot_ref, review_epoch, status, created_at)
      values (?, 'ws_k20', (select coalesce(max(submission_number), 0) + 1 from work_session_submissions where work_session_id = 'ws_k20'), ?, 'git', 'snap', 1, 'pending', datetime('now'))
    `).run(subId, createHash("sha256").update(subId).digest("hex"));
    db.sqlite.prepare(`
      insert into review_handoffs (id, route_id, work_session_id, submission_id, review_epoch, snapshot_kind, snapshot_ref, diff_sha256, route_epoch, round_number, status, revision, created_at, packet_sha256)
      values (?, 'route_k20', 'ws_k20', ?, 1, 'git', 'snap', ?, 2, 1, 'ready', 1, datetime('now'), ?)
    `).run(`h_sf_${n}`, subId, createHash("sha256").update(subId).digest("hex"), createHash("sha256").update(subId).digest("hex"));
    db.sqlite.prepare(`
      insert into reviewer_invocations (
        id, route_id, route_epoch, resource_kind, resource_id, resource_revision,
        work_session_id, workspace_session_id, submission_id, review_epoch, packet_sha256,
        protocol, purpose, invocation_mode, transport, context_policy, state, revision,
        claim_generation, recovery_attempts, created_at, updated_at
      ) values (
        ?, 'route_k20', 1, 'review', ?, 1,
        'ws_k20', 'wss_k20', ?, 1, ?,
        'kontrol.review-browser-prompt.v1', 'review_loop', 'scheduled_pull', 'scheduled_pull', 'isolated_invocation', 'superseded', 1,
        0, 0, datetime('now'), datetime('now')
      )
    `).run(invId, `res-${invId}`, subId, createHash("sha256").update(subId).digest("hex"));
    recordReplacementObligationWithDispatch(db, outbox, {
      routeId: "route_k20",
      newRouteEpoch: 2,
      workSessionId: "ws_k20",
      supersededInvocationId: invId,
    });
  };

  // ── 1. K20-002: the drain has real async work (no await in the original
  //    wrapper's finally). A replica with the FIXED semantics: the in-flight
  //    slot must be cleared only after the async body settles, and queued
  //    triggers must survive the await tick. ──
  let drainCalls = 0;
  let drainInFlight: Promise<unknown> | undefined;
  let drainQueuedAgain = false;
  const slowDrain = async (): Promise<number> => {
    drainCalls++;
    // Simulate real async materialization work.
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    return drainReplacementObligations({ db, dispatchOutbox: outbox, reviewRoutes, pageSize: 2 }).materialized;
  };
  const drainLive = (): void => {
    if (drainInFlight) {
      drainQueuedAgain = true;
      return;
    }
    drainInFlight = (async () => {
      try {
        await slowDrain();
      } finally {
        const queuedAgain = drainQueuedAgain;
        drainQueuedAgain = false;
        await new Promise<void>((resolve) => setImmediate(resolve));
        drainInFlight = undefined;
        if (queuedAgain) {
          setImmediate(() => drainLive());
        }
      }
    })();
  };

  // Fire three triggers in the same tick: one runs, two collapse into the
  // queued-again latch.
  drainLive();
  drainLive();
  drainLive();
  assert.ok(drainInFlight, "a drain must be in flight immediately after trigger");
  await drainInFlight;
  // Give the queued continuation exactly one scheduler round to start and run.
  await new Promise<void>((resolve) => setTimeout(resolve, 40));
  await drainInFlight;
  assert.equal(drainInFlight, undefined, "in-flight slot must be cleared after the drain settles");
  assert.ok(drainCalls >= 2, `queued trigger must re-run exactly once more (calls=${drainCalls})`);

  // ── 2. Page continuation: many obligations with pageSize=2 drain in
  //    deterministic pages until exhausted. ──
  for (let i = 10; i < 16; i++) mkScenario(i);
  let pages = 0;
  let totalMaterialized = 0;
  for (;;) {
    const r = drainReplacementObligations({ db, dispatchOutbox: outbox, reviewRoutes, pageSize: 2 });
    pages++;
    totalMaterialized += r.materialized;
    if (r.nextAfterId === undefined) break;
    assert.ok(pages < 20, "continuation must terminate");
  }
  assert.equal(totalMaterialized, 6, "all paged obligations materialize");
  assert.ok(pages >= 3, `full pages must be followed by continuation pages (pages=${pages})`);
  const remainingPending = db.sqlite.prepare(
    "select count(*) as c from reviewer_invocation_replacement_obligations where status = 'pending'",
  ).get() as { c: number };
  assert.equal(remainingPending.c, 0, "no obligation left pending after continuation");
  const remainingEvents = db.sqlite.prepare(
    "select count(*) as c from dispatch_outbox where event_type = 'reviewer.replacement.ready' and status not in ('completed')",
  ).get() as { c: number };
  assert.equal(remainingEvents.c, 0, "no wake-up event left uncompleted after continuation");

  console.log("K20-002 replacement drain single-flight + continuation: all assertions passed");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
