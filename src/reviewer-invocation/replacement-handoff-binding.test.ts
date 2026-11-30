// K19-005/K19-006: replacement handoff selection binds route epoch, submission,
// and review epoch; superseded handoffs are rejected; packet mismatch refuses
// binding; and the canonical createHandoff authority drives materialization.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { drainReplacementObligations, recordReplacementObligation } from "./replacement-materialization.js";
import type { DatabaseHandle } from "../db/client.js";

const dir = mkdtempSync(join(tmpdir(), "k19-replacement-"));
const db: DatabaseHandle = openDatabase(dir);
const outbox = createDispatchOutbox(db);
const reviewRoutes = createReviewRouteStore(db);
try {
  // ── Fixtures: work session, workspace, two routes (old + replacement epoch). ──
  db.sqlite.prepare(`
    insert into workspace_sessions (id, root, status, mode, created_at, last_used_at)
    values ('wss_k19', '/tmp/k19-repl-root', 'active', 'checkout', datetime('now'), datetime('now'))
  `).run();
  db.sqlite.prepare(`
    insert into work_sessions (id, workspace_session_id, submitted_by, title, status, created_at, updated_at)
    values ('ws_k19', 'wss_k19', 'owner', 'K19 replacement', 'review', datetime('now'), datetime('now'))
  `).run();
  // Route identity: one per work session; the replacement ADVANCES the epoch.
  db.sqlite.prepare(`
    insert into review_routes (id, work_session_id, owner_principal_id, owner_context_id, status, route_epoch, reviewer_transport, delivery_transport, invocation_mode, created_at, updated_at)
    values ('route_main', 'ws_k19', 'owner', 'ctx', 'active', 2, 'scheduled_pull', 'manual', 'scheduled_pull', datetime('now'), datetime('now'))
  `).run();
  const routeOldEpoch = 1;
  const routeNewEpoch = 2;

  const mkSubmission = (id: string, epoch: number, digest: string) => {
    db.sqlite.prepare(`
      insert into work_session_submissions (id, work_session_id, submission_number, diff_sha256, snapshot_kind, snapshot_ref, review_epoch, status, created_at)
      values (?, 'ws_k19', (select coalesce(max(submission_number), 0) + 1 from work_session_submissions where work_session_id = 'ws_k19'), ?, 'git', 'snap-ref', ?, 'pending', datetime('now'))
    `).run(id, digest, epoch);
  };
  const mkHandoff = (id: string, routeId: string, epoch: number, submissionId: string, reviewEpoch: number, status: string, packetSha: string | null) => {
    db.sqlite.prepare(`
      insert into review_handoffs (id, route_id, work_session_id, submission_id, review_epoch, snapshot_kind, snapshot_ref, diff_sha256, route_epoch, round_number, status, revision, created_at, packet_sha256)
      values (?, ?, 'ws_k19', ?, ?, 'git', 'snap-ref', ?, ?, 1, ?, 1, datetime('now'), ?)
    `).run(id, routeId, submissionId, reviewEpoch, digest(submissionId), epoch, status, packetSha);
  };
  function digest(s: string): string { return createHash("sha256").update(s).digest("hex"); }

  const mkSupersededInvocation = (id: string, submissionId: string, epoch: number, packetSha: string | null) => {
    db.sqlite.prepare(`
      insert into reviewer_invocations (
        id, route_id, route_epoch, resource_kind, resource_id, resource_revision,
        work_session_id, workspace_session_id, submission_id, review_epoch, packet_sha256,
        protocol, purpose, invocation_mode, transport, context_policy, state, revision,
        claim_generation, recovery_attempts, created_at, updated_at
      ) values (
        ?, 'route_main', ?, 'review', ?, 1,
        'ws_k19', 'wss_k19', ?, ?, ?,
        'kontrol.review-browser-prompt.v1', 'review_loop', 'scheduled_pull', 'scheduled_pull', 'isolated_invocation', 'superseded', 1,
        0, 0, datetime('now'), datetime('now')
      )
    `).run(id, routeOldEpoch, `res-${id}`, submissionId, epoch, packetSha);
  };

  const drainOnce = (): number => {
    const r = drainReplacementObligations({ db, dispatchOutbox: outbox, reviewRoutes, pageSize: 10 });
    return r.materialized;
  };

  // ── Case 1: superseded handoff under the new epoch is NOT selected; the
  //    canonical createHandoff authority materializes a fresh one. ──
  mkSubmission("sub_a", 1, digest("sub_a"));
  mkHandoff("h_old_superseded", "route_main", 2, "sub_a", 1, "superseded", digest("sub-a"));
  mkSupersededInvocation("inv_a", "sub_a", routeOldEpoch, digest("sub_a"));
  recordReplacementObligation(db, {
    routeId: "route_main",
    newRouteEpoch: 2,
    workSessionId: "ws_k19",
    supersededInvocationId: "inv_a",
  });
  const r1 = drainReplacementObligations({ db, dispatchOutbox: outbox, reviewRoutes, pageSize: 10 });
  if (r1.materialized === 0) {
    const err = db.sqlite.prepare(
      "select last_error from reviewer_invocation_replacement_obligations where superseded_invocation_id = 'inv_a'",
    ).get() as { last_error: string | null } | undefined;
    assert.fail(`case 1: materialization failed: ${err?.last_error ?? JSON.stringify(r1)}`);
  }
  const replacementA = db.sqlite.prepare(`
    select materialized_invocation_id as m from reviewer_invocation_replacement_obligations
     where superseded_invocation_id = 'inv_a'
  `).get() as { m: string | null };
  assert.ok(replacementA.m, "case 1 produced a replacement invocation");
  const invA = db.sqlite.prepare("select handoff_id as h, route_epoch as e from reviewer_invocations where id = ?").get(replacementA.m) as { h: string | null; e: number };
  assert.ok(invA.h, "replacement invocation binds a handoff");
  // K19-005/K19-006: the (submission, reviewEpoch) unique index permits one
  // handoff row per submission lifecycle — the canonical authority
  // REMATERIALIZES the superseded row under the replacement route epoch
  // (evidence preserved, reviewer authority replaced), it never returns the
  // superseded AUTHORITY itself.
  const newHandoff = db.sqlite.prepare("select id, status, route_epoch as e, submission_id as s from review_handoffs where id = ?").get(invA.h) as { id: string; status: string; e: number; s: string };
  assert.equal(newHandoff.id, "h_old_superseded", "same lifecycle row rematerialized (unique submission index)");
  assert.equal(newHandoff.status, "ready", "superseded status replaced with actionable authority");
  assert.equal(newHandoff.e, routeNewEpoch, "authority advanced to the replacement route epoch");
  assert.equal(newHandoff.s, "sub_a", "submission binding preserved");

  // ── Case 2: a handoff from a DIFFERENT submission is not selected; the
  //    canonical authority creates the correctly-bound one. ──
  mkSubmission("sub_b", 1, digest("sub_b"));
  mkHandoff("h_other_submission", "route_main", 2, "sub_other", 1, "ready", digest("sub-other"));
  mkSupersededInvocation("inv_b", "sub_b", routeOldEpoch, digest("sub_b"));
  recordReplacementObligation(db, {
    routeId: "route_main",
    newRouteEpoch: 2,
    workSessionId: "ws_k19",
    supersededInvocationId: "inv_b",
  });
  drainOnce();
  const replacementB = db.sqlite.prepare(`
    select materialized_invocation_id as m from reviewer_invocation_replacement_obligations
     where superseded_invocation_id = 'inv_b'
  `).get() as { m: string | null };
  assert.ok(replacementB.m, "case 2 produced a replacement invocation");
  const invB = db.sqlite.prepare("select handoff_id as h from reviewer_invocations where id = ?").get(replacementB.m) as { h: string | null };
  assert.ok(invB.h && invB.h !== "h_other_submission", `different-submission handoff never selected (got ${invB.h})`);
  const boundB = db.sqlite.prepare("select submission_id as s from review_handoffs where id = ?").get(invB.h) as { s: string };
  assert.equal(boundB.s, "sub_b", "new handoff bound to the exact pending submission");

  // ── Case 3: an active handoff exists but with a MISMATCHED packet digest —
  //    materialization refuses to bind mismatched evidence. ──
  mkSubmission("sub_c", 1, digest("sub_c"));
  mkHandoff("h_packet_mismatch", "route_main", 2, "sub_c", 1, "ready", digest("DIFFERENT"));
  mkSupersededInvocation("inv_c", "sub_c", routeOldEpoch, digest("sub_c"));
  recordReplacementObligation(db, {
    routeId: "route_main",
    newRouteEpoch: 2,
    workSessionId: "ws_k19",
    supersededInvocationId: "inv_c",
  });
  const r3 = drainReplacementObligations({ db, dispatchOutbox: outbox, reviewRoutes, pageSize: 10 });
  assert.equal(r3.materialized, 0, "case 3: mismatched packet is never materialized");
  assert.equal(r3.failed, 1, "mismatch recorded as a bounded failure");
  const obligation3 = db.sqlite.prepare(
    "select last_error from reviewer_invocation_replacement_obligations where superseded_invocation_id = 'inv_c'",
  ).get() as { last_error: string };
  assert.match(obligation3.last_error, /does not match the superseded invocation's canonical packet/, "mismatch error recorded");

  console.log("K19-005/K19-006 replacement handoff binding: all assertions passed");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
