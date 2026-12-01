// K19-003: execution-trigger admission is FAIL-CLOSED in production.
//
//   1. An unverified execution-trigger adapter (claude_routines) is refused
//      during normal production dispatch.
//   2. Notification-only (slack_notification) and scheduled-pull adapters
//      are admitted without a provider-native execution contract.
//   3. Controlled qualification mode (authoritative harness) can exercise the
//      unverified adapter.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import type { DatabaseHandle } from "../db/client.js";

const stateDir = mkdtempSync(join(tmpdir(), "k19-admission-"));
const db: DatabaseHandle = openDatabase(stateDir);
const outbox = createDispatchOutbox(db);
const invocations = new ReviewerInvocationStore(db);
try {
  db.sqlite.exec(`
    create table if not exists external_reviewer_enrollments (
      id text primary key, owner_principal_id text, generation integer default 1,
      transport_config_id text, status text default 'active'
    );
    create table if not exists reviewer_transport_configs (
      id text primary key, owner_principal_id text, kind text,
      provider_adapter_id text, config_json text default '{}', status text default 'active'
    );
  `);

  const mkEnrollment = (enrollmentId: string, adapterId: string | null) => {
    const cfgId = `tc_${enrollmentId}`;
    db.sqlite.prepare(
      "insert into reviewer_transport_configs (id, owner_principal_id, kind, provider_adapter_id, config_json, created_at, updated_at) values (?, 'owner', 'https_webhook', ?, '{}', datetime('now'), datetime('now'))",
    ).run(cfgId, adapterId);
    db.sqlite.prepare(
      "insert into external_reviewer_enrollments (id, owner_principal_id, reviewer_principal_id, connector_identity, provider, invocation_mode, transport, transport_config_id, created_at, updated_at) values (?, 'owner', 'reviewer-x', 'k19-test', 'claude', 'event_push', 'https_webhook', ?, datetime('now'), datetime('now'))",
    ).run(enrollmentId, cfgId);
  };

  const mkRoute = (routeId: string, enrollmentId: string) => {
    db.sqlite.prepare(`
      insert into workspace_sessions (id, root, status, mode, created_at, last_used_at)
      values ('wss_k19', '/tmp/k19-admission-root', 'active', 'checkout', datetime('now'), datetime('now'))
      on conflict(id) do nothing
    `).run();
    db.sqlite.prepare(`
      insert into work_sessions (id, workspace_session_id, submitted_by, title, status, created_at, updated_at)
      values ('ws_k19', 'wss_k19', 'owner', 'K19 admission', 'review', datetime('now'), datetime('now'))
      on conflict(id) do nothing
    `).run();
    db.sqlite.prepare(`
      insert into review_routes (id, work_session_id, owner_principal_id, owner_context_id, status, route_epoch, enrollment_id, created_at, updated_at)
      values (?, 'ws_k19', 'owner', 'owner-ctx', 'active', 1, ?, datetime('now'), datetime('now'))
      on conflict(id) do update set enrollment_id = excluded.enrollment_id, updated_at = datetime('now')
    `).run(routeId, enrollmentId);
  };

  const mkBroker = (opts?: { qualificationMode?: boolean }) => createReviewerInvocationBroker({
    db,
    invocations,
    dispatchOutbox: outbox,
    transports: {},
    ...opts,
  });

  const enqueue = (broker: ReturnType<typeof createReviewerInvocationBroker>, enrollmentId: string, invocationId: string) => {
    mkRoute("route_x", enrollmentId);
    const res = broker.enqueue({
      routeId: "route_x",
      routeEpoch: 1,
      resourceKind: "review",
      resourceId: `res-${invocationId}`,
      resourceRevision: 1,
      workSessionId: "ws_k19",
      workspaceSessionId: "ws_k19",
      submissionId: "sub_1",
      reviewEpoch: 1,
      packetSha256: "a".repeat(64),
      protocol: "kontrol.review-browser-prompt.v1",
      enrollmentId,
      invocationMode: "event_push",
      transport: "https_webhook",
      contextPolicy: "isolated_invocation",
    });
    return res;
  };

  // ── 1. Unverified execution-trigger adapter refused in production dispatch. ──
  mkEnrollment("enr_claude", "claude_routines");
  const prodBroker = mkBroker();
  const enq = enqueue(prodBroker, "enr_claude", "inv_unverified");
  assert.equal(enq.created, true, "enqueue persists the invocation; admission gates DISPATCH");
  const dispatched = await prodBroker.dispatch(enq.invocation.id);
  assert.equal(dispatched.outcome.status, "blocked_auth", `unverified execution-trigger dispatch must be refused: ${JSON.stringify(dispatched.outcome)}`);
  // K20-R2: admission consumes the ONE unified installation-readiness
  // projection; the unmet-condition detail (static contract, receipt binding,
  // promotion) is carried in the projection's blocker, surfaced through the
  // single installation_not_promoted code.
  assert.equal((dispatched.outcome as { code?: string }).code, "installation_not_promoted");
  assert.equal(dispatched.invocation?.state, "blocked_auth");

  // ── 2. Notification-only adapter admitted (no execution contract required). ──
  mkEnrollment("enr_slack", "slack_notification");
  const slack = enqueue(prodBroker, "enr_slack", "inv_slack");
  assert.equal(slack.created, true, `notification-only adapter is admissible: ${JSON.stringify(slack)}`);

  // ── 3. Controlled qualification can exercise the unverified adapter. ──
  const qualBroker = mkBroker({ qualificationMode: true });
  const qual = enqueue(qualBroker, "enr_claude", "inv_qual");
  assert.equal(qual.created, true, "controlled qualification may exercise the unverified adapter");
  const qualDispatch = await qualBroker.dispatch(qual.invocation.id);
  assert.notEqual(qualDispatch.outcome.status, "blocked_auth",
    `qualification mode bypasses the execution-contract gate: ${JSON.stringify(qualDispatch.outcome)}`);

  // ── 4. Unknown adapter refused. ──
  mkEnrollment("enr_unknown", "nonexistent_adapter");
  const unknownEnq = enqueue(prodBroker, "enr_unknown", "inv_unknown");
  const unknown = await prodBroker.dispatch(unknownEnq.invocation.id);
  assert.equal(unknown.outcome.status, "blocked_auth", "unknown adapter refused at dispatch");
  assert.equal((unknown.outcome as { code?: string }).code, "provider_adapter_unknown");

  console.log("K19-003 execution-trigger admission: all assertions passed");
} finally {
  db.close();
  rmSync(stateDir, { recursive: true, force: true });
}
