/**
 * R22 Bounded Correctness & Operational Qualification Regression Matrix (16/16).
 *
 * Covers every concrete correctness defect and operational requirement from the
 * R21 independent closure review (R22-001 through R22-012 + O22-001):
 *   1. Crash / enqueue failure after selecting a due recipient retry rolls back deadline consumption (R22-001).
 *   2. Route supersession immediately before targeted transmission blocks outbound fetch (R22-002).
 *   3. Invocation cancellation immediately before targeted transmission blocks outbound fetch (R22-002).
 *   4. Expired or lost outbox claim ownership immediately before targeted transmission blocks outbound fetch (R22-002).
 *   5. Subscription cooldown introduced after retry enqueue defers & reschedules exact retry without bypassing cooldown (R22-003).
 *   6. Missing signing secret during targeted retry produces `blocked_configuration` instead of dropped retryable failure (R22-004).
 *   7. Late old-generation callback response (`auth_rejected` / `200`) does not quarantine or heal replacement generation (R22-005).
 *   8. Retry obligation targeting a superseded callback generation is rejected without silently migrating destination (R22-006).
 *   9. Missing and stale caller-observed reconciliation revisions fail with typed conflict codes + safe projection (R22-007).
 *  10. Authenticated owner targeted recovery via live HTTP `GET /api/owner/reviewer-events/deliveries` + `POST /api/owner/reviewer-events/reconcile` (R22-008).
 *  11. Shared environment paths and symlinked state paths detected and rejected fail-closed (R22-009).
 *  12. Ambiguous or unreadable deployment ownership (unreadable unit / corrupted sibling manifest) fails closed (R22-009).
 *  13. Conflicting lifecycle operations redirected via caller env are rejected fail-closed (R22-010).
 *  14. Multi-subscriber healthy fanout with exact causal observation passes strict `deployment_qualification` (R22-011).
 *  15. Missing or invalid strict delivery evidence classes (`operator_reconciled`, null/unknown, send-boundary-only) fail strict verification (R22-012).
 *  16. Controlled-worker workflow receipt contract on a measured immutable candidate (O22-001).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";

import { loadConfig } from "../config.js";
import { openDatabase } from "../db/client.js";
import { LATEST_SCHEMA_VERSION } from "../db/migrations.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore } from "../event-log.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import {
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
} from "./event-subscriptions.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createNotificationDispatchAuthority } from "./broker.js";
import { createReviewerInvocationDispatcher } from "./dispatcher.js";
import { reconcileEventRecipient } from "./recovery.js";
import { deliverSingleMcpEventRecipient } from "./transports/mcp-events.js";
import { mountProviderInstallationAdminRoutes } from "../server/reviewer-admin-routes.js";
import {
  assertInstalledOwnershipMatchesPaths,
  assertNoInstanceOwnershipCollision,
  servicePaths,
} from "../service.js";
import {
  ExternalExecutionObservationStore,
  verifyExternalReviewerRoundTripEvidenceInDb,
} from "../qualification/external-reviewer-evidence.js";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function seedRoute(
  db: ReturnType<typeof openDatabase>,
  opts: {
    workspaceId: string;
    workSessionId: string;
    routeId: string;
    enrollmentId: string;
    owner?: string;
    routeEpoch?: number;
  },
): void {
  const owner = opts.owner ?? "owner-r22";
  const epoch = opts.routeEpoch ?? 1;
  db.sqlite.prepare(`
    insert into workspace_sessions (id, root, status, mode, created_at, last_used_at)
    values (?, '/tmp/r22-ws', 'active', 'checkout', datetime('now'), datetime('now'))
    on conflict(id) do nothing
  `).run(opts.workspaceId);
  db.sqlite.prepare(`
    insert into work_sessions (id, workspace_session_id, submitted_by, title, status, created_at, updated_at)
    values (?, ?, ?, 'R22 Test Session', 'review', datetime('now'), datetime('now'))
    on conflict(id) do nothing
  `).run(opts.workSessionId, opts.workspaceId, owner);
  db.sqlite.prepare(`
    insert into review_routes (id, work_session_id, owner_principal_id, owner_context_id, status, route_epoch, enrollment_id, created_at, updated_at)
    values (?, ?, ?, 'owner-ctx', 'active', ?, ?, datetime('now'), datetime('now'))
    on conflict(id) do update set
      enrollment_id = excluded.enrollment_id,
      route_epoch = excluded.route_epoch,
      status = 'active',
      updated_at = datetime('now')
  `).run(opts.routeId, opts.workSessionId, owner, epoch, opts.enrollmentId);
}

const challengeFetch: typeof fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body ?? "{}"));
  return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200 });
};

function setupRetryScenario(
  stateDir: string,
  suffix: string,
  opts?: { invocationState?: string },
) {
  mkdirSync(stateDir, { recursive: true });
  const db = openDatabase(stateDir);
  const cfg = loadConfig({ KONTROL_OAUTH_OWNER_TOKEN: "synthetic-r22-bounded-closure-owner", KONTROL_ALLOWED_ROOTS: stateDir, KONTROL_POLICY_MODE: "allow", KONTROL_STATE_DIR: stateDir, KONTROL_WEBHOOK_ALLOWED_HOSTS: "127.0.0.1" });
  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const secrets = new SubscriptionSecretStore(stateDir);
  const subs = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
    allowedCallbackHosts: ["127.0.0.1"],
    allowLoopbackHttp: true,
    fetchImpl: challengeFetch,
  });
  const workspaceId = `ws_r22_${suffix}`;
  const workSessionId = `wsess_r22_${suffix}`;
  const routeId = `route_r22_${suffix}`;
  const enr = enrollments.create({
    ownerPrincipalId: "owner-r22",
    reviewerPrincipalId: `rev-r22-${suffix}`,
    connectorIdentity: `conn-r22-${suffix}`,
    provider: "chatgpt",
    transport: "mcp_events",
    allowedWorkspaceIds: [workspaceId],
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
  });
  seedRoute(db, { workspaceId, workSessionId, routeId, enrollmentId: enr.id });

  const invocations = new ReviewerInvocationStore(db);
  const inv = invocations.createOrGet({
    routeId,
    routeEpoch: 1,
    handoffId: `h_r22_${suffix}`,
    workSessionId,
    workspaceSessionId: workspaceId,
    enrollmentId: enr.id,
    invocationMode: "event_push",
    transport: "mcp_events",
    contextPolicy: "isolated_invocation",
  }).invocation;

  if (opts?.invocationState && opts.invocationState !== inv.state) {
    db.sqlite.prepare(`update reviewer_invocations set state = ? where id = ?`).run(opts.invocationState, inv.id);
  }

  return { db, cfg, enrollments, secrets, subs, enr, invocations, inv, workspaceId, workSessionId, routeId };
}

function writeQualificationWindow(stateDir: string, buildId: string, digest: string): void {
  const now = Date.now();
  writeFileSync(
    join(stateDir, "qualification-window.json"),
    JSON.stringify({
      version: 1,
      status: "active",
      failureDisposition: "rollback",
      deploymentId: `dep_${buildId}`,
      candidateBuildId: buildId,
      candidateContentSha256: digest,
      requiredQualificationKinds: ["external_reviewer_round_trip"],
      authorization: { operatorConfirmed: true, confirmationId: `op-confirm-${buildId}` },
      openedAt: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 600_000).toISOString(),
    }),
  );
}

function seedTwoRoundEvidence(
  db: ReturnType<typeof openDatabase>,
  opts: {
    suffix: string;
    enrId: string;
    enrGeneration: number;
    workspaceId: string;
    workSessionId: string;
    routeId: string;
    buildId: string;
    digest: string;
    invocations: ReviewerInvocationStore;
  },
) {
  const baseMs = Date.now() + 500;
  const iso = (offsetMs: number) => new Date(baseMs + offsetMs).toISOString();
  const subId1 = `sub_${opts.suffix}_1`;
  const subId2 = `sub_${opts.suffix}_2`;
  const h1 = `h_${opts.suffix}_1`;
  const h2 = `h_${opts.suffix}_2`;

  const runId = `run_${opts.suffix}`;
  const fb1 = `fb_${opts.suffix}_1`;
  const fb2 = `fb_${opts.suffix}_2`;

  db.sqlite.prepare(`
    insert into work_session_submissions (
      id, work_session_id, submission_number, review_epoch, snapshot_kind, snapshot_ref, diff_sha256,
      producer_run_id, producer_attempt_number, producer_agent_id, producer_execution_identity_sha256, created_at
    ) values (?, ?, 1, 1, 'git', 'snap1', ?, ?, 1, 'agent-1', ?, ?),
             (?, ?, 2, 2, 'git', 'snap2', ?, ?, 1, 'agent-1', ?, ?)
  `).run(
    subId1, opts.workSessionId, sha256("d1"), runId, sha256("e1"), iso(100),
    subId2, opts.workSessionId, sha256("d2"), runId, sha256("e1"), iso(600),
  );

  const inv1 = opts.invocations.createOrGet({
    routeId: opts.routeId,
    routeEpoch: 1,
    handoffId: h1,
    workSessionId: opts.workSessionId,
    workspaceSessionId: opts.workspaceId,
    submissionId: subId1,
    reviewEpoch: 1,
    enrollmentId: opts.enrId,
    invocationMode: "event_push",
    transport: "mcp_events",
    contextPolicy: "isolated_invocation",
  }).invocation;
  const inv2 = opts.invocations.createOrGet({
    routeId: opts.routeId,
    routeEpoch: 1,
    handoffId: h2,
    workSessionId: opts.workSessionId,
    workspaceSessionId: opts.workspaceId,
    submissionId: subId2,
    reviewEpoch: 2,
    enrollmentId: opts.enrId,
    invocationMode: "event_push",
    transport: "mcp_events",
    contextPolicy: "isolated_invocation",
  }).invocation;

  db.sqlite.prepare(`
    update reviewer_invocations
    set state = 'settled', claim_generation = 1, picked_up_at = ?, claimed_by_principal_id = ?, claimed_by_enrollment_id = ?, claimed_enrollment_generation = ?
    where id = ?
  `).run(iso(300), `rev-r22-${opts.suffix}`, opts.enrId, opts.enrGeneration, inv1.id);
  db.sqlite.prepare(`
    update reviewer_invocations
    set state = 'settled', claim_generation = 1, picked_up_at = ?, claimed_by_principal_id = ?, claimed_by_enrollment_id = ?, claimed_enrollment_generation = ?
    where id = ?
  `).run(iso(800), `rev-r22-${opts.suffix}`, opts.enrId, opts.enrGeneration, inv2.id);

  db.sqlite.prepare(`
    insert into work_session_feedback (id, work_session_id, submission_id, verdict, comments, created_at)
    values (?, ?, ?, 'changes_requested', 'needs v2', ?),
           (?, ?, ?, 'approve', 'lgtm', ?)
  `).run(fb1, opts.workSessionId, subId1, iso(400), fb2, opts.workSessionId, subId2, iso(900));
  db.sqlite.prepare(`
    insert into reviewer_invocation_settlements (
      invocation_id, enrollment_id, enrollment_generation, protocol, resource_kind, resource_id,
      submission_id, review_epoch, route_epoch, feedback_id, verdict, request_fingerprint, actor_kind, committed_at
    ) values (?, ?, ?, 'review_handoff', 'review', ?, ?, 1, 1, ?, 'changes_requested', 'fp1', 'external_reviewer', ?),
             (?, ?, ?, 'review_handoff', 'review', ?, ?, 2, 1, ?, 'approve', 'fp2', 'external_reviewer', ?)
  `).run(inv1.id, opts.enrId, opts.enrGeneration, h1, subId1, fb1, iso(400), inv2.id, opts.enrId, opts.enrGeneration, h2, subId2, fb2, iso(900));
  db.sqlite.prepare(`
    insert into reviewer_invocation_inspections (
      id, invocation_id, claim_generation, enrollment_id, enrollment_generation, inspection_kind, omitted, incomplete, created_at
    ) values ('insp_' || ? || '_1', ?, 1, ?, ?, 'packet', 0, 0, ?),
             ('insp_' || ? || '_2', ?, 1, ?, ?, 'packet', 0, 0, ?)
  `).run(opts.suffix, inv1.id, opts.enrId, opts.enrGeneration, iso(350), opts.suffix, inv2.id, opts.enrId, opts.enrGeneration, iso(850));
  db.sqlite.prepare(`
    insert into continuations (id, session_id, feedback_event_id, review_id, verdict, prompt_text, status, target, delivered_at, consumed_at, created_at)
    values ('cont_' || ?, ?, 'ev_' || ?, ?, 'changes_requested', 'Please fix', 'completed', ?, ?, ?, ?)
  `).run(opts.suffix, opts.workSessionId, opts.suffix, fb1, runId, iso(450), iso(500), iso(410));

  db.sqlite.prepare(`
    insert into reviewer_dispatch_attempts (
      id, invocation_id, attempt_number, transport, dispatch_idempotency_key, state,
      enrollment_generation, route_epoch, started_at, updated_at
    ) values ('att_' || ? || '_1', ?, 1, 'mcp_events', 'idem_' || ? || '_1', 'accepted', ?, 1, ?, ?),
             ('att_' || ? || '_2', ?, 1, 'mcp_events', 'idem_' || ? || '_2', 'accepted', ?, 1, ?, ?)
  `).run(
    opts.suffix, inv1.id, opts.suffix, opts.enrGeneration, iso(200), iso(200),
    opts.suffix, inv2.id, opts.suffix, opts.enrGeneration, iso(700), iso(700),
  );

  db.sqlite.prepare(`
    insert into acp_runs (run_id, agent_name, agent_id, workspace_session_id, work_session_id, status, attempt_number, input_task, created_at)
    values (?, 'agent-1', 'agent-1', ?, ?, 'completed', 1, 'test', ?)
  `).run(runId, opts.workspaceId, opts.workSessionId, iso(0));
  db.sqlite.prepare(`
    insert into acp_run_dispatch_attempts (
      dispatch_idempotency_key, run_id, agent_id, attempt_number, status,
      execution_identity_json, execution_identity_sha256, execution_identity_source, created_at, updated_at
    ) values ('dk_' || ?, ?, 'agent-1', 1, 'accepted', '{}', ?, 'peer_acceptance', ?, ?)
  `).run(opts.suffix, runId, sha256("e1"), iso(0), iso(0));
  db.sqlite.prepare(`update work_sessions set status = 'approved' where id = ?`).run(opts.workSessionId);
  db.sqlite.prepare(`
    insert into qualification_runs (
      qualification_id, work_session_id, workspace_session_id, owner_principal_id,
      kind, admission_build_id, admission_tool_surface_version, admission_subject_fingerprint,
      execution_status, fixture_lifecycle, admission_phase, created_at, updated_at
    ) values ('qw_' || ?, ?, ?, 'owner-r22', 'external_reviewer_round_trip', ?, '1.0.4', ?, 'pending', 'active', 'active', ?, ?)
  `).run(opts.suffix, opts.workSessionId, opts.workspaceId, opts.buildId, sha256(`qw_${opts.suffix}`), iso(0), iso(0));

  return {
    iso,
    inv1,
    inv2,
    subId1,
    subId2,
    qwId: `qw_${opts.suffix}`,
    workerExecutionIdentities: [
      {
        submissionId: subId1,
        runId: `run_${opts.suffix}`,
        attemptNumber: 1,
        agentId: "agent-1",
        executionIdentitySha256: sha256("e1"),
        identitySource: "peer_acceptance" as const,
      },
      {
        submissionId: subId2,
        runId: `run_${opts.suffix}`,
        attemptNumber: 1,
        agentId: "agent-1",
        executionIdentitySha256: sha256("e1"),
        identitySource: "peer_acceptance" as const,
      },
    ],
  };
}

async function main() {
  const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-r22-closure-"));
  const prevProfile = process.env.KONTROL_QUALIFICATION_PROFILE;
  const prevLoopback = process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP;
  process.env.KONTROL_QUALIFICATION_PROFILE = "isolated_qualification";
  process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP = "1";

  try {
    // =========================================================================
    // 1. R22-001: Crash / enqueue failure rolls back due retry consumption
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t1");
      const { db, subs, enr, inv } = setupRetryScenario(stateDir, "t1");
      const subRes = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41901/hook",
      });
      assert.equal(subRes.ok, true);
      const sub = subRes.subscription!;
      const eventId = `evt_${inv.id}_e1`;
      const dueAt = new Date(Date.now() - 5_000).toISOString();
      subs.recordRecipientDelivery({
        invocationId: inv.id,
        subscriptionId: sub.id,
        eventId,
        eventType: "review.requested",
        state: "failed",
        httpStatus: 429,
        errorCode: "http_429",
        errorReason: "rate limited",
        nextEligibleAt: dueAt,
        callbackGeneration: sub.callbackGeneration,
      });

      assert.throws(() => {
        subs.consumeDueRecipientRetries({
          now: new Date(),
          enqueueRecipientRetry: () => {
            throw new Error("simulated_outbox_crash");
          },
        });
      }, /simulated_outbox_crash/);

      const afterCrash = subs.getRecipientDispatchState(inv.id, sub.id, eventId);
      assert.ok(afterCrash, "delivery must still exist");
      assert.equal(afterCrash.nextEligibleAt, dueAt, "deadline consumption MUST roll back when enqueue throws");

      const enqueued: string[] = [];
      const consumed = subs.consumeDueRecipientRetries({
        now: new Date(),
        enqueueRecipientRetry: (obligation) => {
          enqueued.push(obligation.deliveryId);
        },
      });
      assert.equal(consumed.length, 1);
      assert.deepEqual(enqueued, [afterCrash.deliveryId]);
      assert.equal(subs.getRecipientDispatchState(inv.id, sub.id, eventId)?.nextEligibleAt, undefined);
      db.close();
      console.log("  [1/16] PASS: Crash/enqueue failure rolls back due recipient retry consumption (R22-001)");
    }

    // =========================================================================
    // 2. R22-002: Route supersession immediately before targeted transmission blocks fetch
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t2");
      const { db, cfg, subs, enr, inv, routeId } = setupRetryScenario(stateDir, "t2", {
        invocationState: "dispatched",
      });
      const outbox = createDispatchOutbox(db);
      const eventStore = createEventStore(db);
      const subRes = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41902/hook",
      });
      assert.equal(subRes.ok, true);
      const sub = subRes.subscription!;
      const eventId = `evt_${inv.id}_e1`;
      subs.recordRecipientDelivery({
        invocationId: inv.id,
        subscriptionId: sub.id,
        eventId,
        eventType: "review.requested",
        state: "failed",
        httpStatus: 503,
        errorCode: "http_503",
        errorReason: "unavailable",
        nextEligibleAt: new Date(Date.now() - 1_000).toISOString(),
        callbackGeneration: sub.callbackGeneration,
      });

      // Supersede route epoch BEFORE dispatcher transmits targeted retry.
      db.sqlite.prepare(`update review_routes set route_epoch = 2 where id = ?`).run(routeId);

      let fetchCalls = 0;
      const dispatcher = createReviewerInvocationDispatcher({
        db,
        config: cfg,
        outbox,
        eventStore,
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("ok", { status: 200 });
        },
      });
      await dispatcher.tick(new Date());
      await dispatcher.tick(new Date(Date.now() + 1_000));

      assert.equal(fetchCalls, 0, "outbound fetch MUST be blocked when route_epoch was superseded");
      db.close();
      console.log("  [2/16] PASS: Route supersession before targeted transmission blocks outbound fetch (R22-002)");
    }

    // =========================================================================
    // 3. R22-002: Invocation cancellation immediately before targeted transmission blocks fetch
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t3");
      const { db, cfg, subs, enr, inv } = setupRetryScenario(stateDir, "t3", {
        invocationState: "dispatched",
      });
      const outbox = createDispatchOutbox(db);
      const eventStore = createEventStore(db);
      const subRes = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41903/hook",
      });
      assert.equal(subRes.ok, true);
      const sub = subRes.subscription!;
      const eventId = `evt_${inv.id}_e1`;
      subs.recordRecipientDelivery({
        invocationId: inv.id,
        subscriptionId: sub.id,
        eventId,
        eventType: "review.requested",
        state: "failed",
        httpStatus: 503,
        errorCode: "http_503",
        errorReason: "unavailable",
        nextEligibleAt: new Date(Date.now() - 1_000).toISOString(),
        callbackGeneration: sub.callbackGeneration,
      });

      db.sqlite.prepare(`update reviewer_invocations set state = 'cancelled' where id = ?`).run(inv.id);

      let fetchCalls = 0;
      const dispatcher = createReviewerInvocationDispatcher({
        db,
        config: cfg,
        outbox,
        eventStore,
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("ok", { status: 200 });
        },
      });
      await dispatcher.tick(new Date());
      await dispatcher.tick(new Date(Date.now() + 1_000));

      assert.equal(fetchCalls, 0, "outbound fetch MUST be blocked when invocation is cancelled");
      db.close();
      console.log("  [3/16] PASS: Invocation cancellation before targeted transmission blocks outbound fetch (R22-002)");
    }

    // =========================================================================
    // 4. R22-002: Expired or lost outbox claim ownership blocks targeted transmission
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t4");
      const { db, subs, enr, invocations, inv } = setupRetryScenario(stateDir, "t4", {
        invocationState: "dispatched",
      });
      const outbox = createDispatchOutbox(db);
      const subRes = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41904/hook",
      });
      assert.equal(subRes.ok, true);
      const sub = subRes.subscription!;
      const eventId = `evt_${inv.id}_e1`;
      const rec = subs.recordRecipientDelivery({
        invocationId: inv.id,
        subscriptionId: sub.id,
        eventId,
        eventType: "review.requested",
        state: "failed",
        httpStatus: 503,
        errorCode: "http_503",
        callbackGeneration: sub.callbackGeneration,
      });

      const item = outbox.enqueue({
        eventType: "reviewer.event_recipient.retry",
        aggregateId: inv.id,
        aggregateRevision: inv.revision,
        payload: { invocationId: inv.id, subscriptionId: sub.id, eventId },
      });
      const claimed = outbox.claimNext("worker-A", 30_000);
      assert.ok(claimed && claimed.id === item.id && claimed.claimToken);

      // Simulate claim theft / expiry in SQLite.
      db.sqlite.prepare(`update dispatch_outbox set claimed_by = 'worker-B', claim_token = 'other-token' where id = ?`).run(claimed.id);

      let fetchCalls = 0;
      const authority = createNotificationDispatchAuthority({
        db,
        invocations,
        invocationId: inv.id,
        eventId,
        subscriptionId: sub.id,
        expectedRouteEpoch: inv.routeEpoch,
        expectedSubscriptionRevision: sub.revision,
        expectedCallbackGeneration: sub.callbackGeneration,
        expectedDeliveryRevision: rec.revision,
        outboxClaim: {
          eventId: claimed.id,
          claimOwner: "worker-A",
          claimToken: claimed.claimToken,
        },
      });

      const res = await deliverSingleMcpEventRecipient({
        subscriptions: subs,
        invocation: inv,
        sub,
        eventId,
        body: JSON.stringify({ eventId }),
        timestamp: String(Math.floor(Date.now() / 1000)),
        expectation: { kind: "existing", revision: rec.revision, expectedState: "failed" },
        expectedCallbackGeneration: sub.callbackGeneration,
        requireAuthorityContext: true,
        context: {
          attemptId: `att_t4_${inv.id}`,
          attemptNumber: 1,
          dispatchIdempotencyKey: `idem_t4_${inv.id}`,
          revalidateAuthority: authority,
        },
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("ok", { status: 200 });
        },
      });

      assert.equal(fetchCalls, 0, "outbound fetch MUST be blocked when outbox claim ownership is lost");
      assert.equal(res.kind, "invocation_authority_error");
      assert.equal(res.code, "outbox_claim_lost");
      db.close();
      console.log("  [4/16] PASS: Lost outbox claim ownership blocks targeted transmission (R22-002)");
    }

    // =========================================================================
    // 5. R22-003: Subscription cooldown introduced after retry enqueue defers & reschedules
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t5");
      const { db, cfg, subs, enr, inv } = setupRetryScenario(stateDir, "t5", {
        invocationState: "dispatched",
      });
      const outbox = createDispatchOutbox(db);
      const eventStore = createEventStore(db);
      const subRes = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41905/hook",
      });
      assert.equal(subRes.ok, true);
      const sub = subRes.subscription!;
      const eventId = `evt_${inv.id}_e1`;
      const rec = subs.recordRecipientDelivery({
        invocationId: inv.id,
        subscriptionId: sub.id,
        eventId,
        eventType: "review.requested",
        state: "failed",
        httpStatus: 503,
        errorCode: "http_503",
        callbackGeneration: sub.callbackGeneration,
      });

      outbox.enqueue({
        eventType: "reviewer.event_recipient.retry",
        aggregateId: inv.id,
        aggregateRevision: inv.revision,
        payload: {
          invocationId: inv.id,
          subscriptionId: sub.id,
          eventId,
          deliveryId: rec.deliveryId,
          expectedDeliveryRevision: rec.revision,
          expectedCallbackGeneration: sub.callbackGeneration,
        },
      });

      // Impose active subscription cooldown AFTER retry enqueue.
      const now = new Date();
      subs.recordSubscriptionDeliveryFailure(sub.id, "rate_limited", {
        retryAt: new Date(now.getTime() + 60_000).toISOString(),
        now,
        expectedCallbackGeneration: sub.callbackGeneration,
        expectedSigningSecretRef: sub.signingSecretRef,
      });

      let fetchCalls = 0;
      const dispatcher = createReviewerInvocationDispatcher({
        db,
        config: cfg,
        outbox,
        eventStore,
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("ok", { status: 200 });
        },
      });
      await dispatcher.tick(now);

      assert.equal(fetchCalls, 0, "targeted retry MUST NOT bypass active subscription cooldown");
      const rescheduled = subs.getRecipientDispatchState(inv.id, sub.id, eventId);
      assert.ok(rescheduled?.nextEligibleAt, "deferred retry MUST persist rescheduled nextEligibleAt");
      assert.ok(
        Date.parse(rescheduled!.nextEligibleAt!) >= now.getTime() + 30_000,
        `rescheduled retry time must respect cooldown (${rescheduled!.nextEligibleAt})`,
      );
      db.close();
      console.log("  [5/16] PASS: Subscription cooldown after retry enqueue defers & reschedules without bypass (R22-003)");
    }

    // =========================================================================
    // 6. R22-004: Missing signing secret produces `blocked_configuration`
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t6");
      const { db, cfg, secrets, subs, enr, inv } = setupRetryScenario(stateDir, "t6", {
        invocationState: "dispatched",
      });
      const outbox = createDispatchOutbox(db);
      const eventStore = createEventStore(db);
      const subRes = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41906/hook",
      });
      assert.equal(subRes.ok, true);
      const sub = subRes.subscription!;
      const eventId = `evt_${inv.id}_e1`;
      const rec = subs.recordRecipientDelivery({
        invocationId: inv.id,
        subscriptionId: sub.id,
        eventId,
        eventType: "review.requested",
        state: "failed",
        httpStatus: 503,
        errorCode: "http_503",
        callbackGeneration: sub.callbackGeneration,
      });

      // Remove signing secret from local secret store.
      secrets.delete(sub.signingSecretRef);

      let fetchCalls = 0;
      const direct = await deliverSingleMcpEventRecipient({
        subscriptions: subs,
        invocation: inv,
        sub,
        eventId,
        body: JSON.stringify({ eventId }),
        timestamp: String(Math.floor(Date.now() / 1000)),
        expectation: { kind: "existing", revision: rec.revision, expectedState: "failed" },
        expectedCallbackGeneration: sub.callbackGeneration,
        requireAuthorityContext: false,
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("ok", { status: 200 });
        },
      });
      assert.equal(fetchCalls, 0);
      assert.equal(direct.kind, "blocked_configuration");
      assert.equal(direct.code, "signing_secret_missing");
      assert.equal(subs.getRecipientDispatchState(inv.id, sub.id, eventId)?.nextEligibleAt, undefined);

      // Dispatcher settles cleanly without retry loop.
      outbox.enqueue({
        eventType: "reviewer.event_recipient.retry",
        aggregateId: inv.id,
        aggregateRevision: inv.revision,
        payload: {
          invocationId: inv.id,
          subscriptionId: sub.id,
          eventId,
          deliveryId: rec.deliveryId,
          expectedDeliveryRevision: rec.revision,
          expectedCallbackGeneration: sub.callbackGeneration,
        },
      });
      const dispatcher = createReviewerInvocationDispatcher({
        db,
        config: cfg,
        outbox,
        eventStore,
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("ok", { status: 200 });
        },
      });
      await dispatcher.tick(new Date());
      assert.equal(fetchCalls, 0);
      assert.equal(subs.getRecipientDispatchState(inv.id, sub.id, eventId)?.nextEligibleAt, undefined);
      db.close();
      console.log("  [6/16] PASS: Missing signing secret produces blocked_configuration (R22-004)");
    }

    // =========================================================================
    // 7. R22-005: Late old-generation callback response does not corrupt new generation health
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t7");
      const { db, subs, enr } = setupRetryScenario(stateDir, "t7");
      const sub1Res = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41907/v1",
        logicalKey: "r22-gen-health",
      });
      assert.equal(sub1Res.ok, true);
      const sub1 = sub1Res.subscription!;
      const oldGen = sub1.callbackGeneration;
      const oldSecretRef = sub1.signingSecretRef;

      // Renew to callback generation 2 (same enrollment + connector + eventType + logicalKey).
      const sub2Res = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41907/v2",
        logicalKey: "r22-gen-health",
      });
      assert.equal(sub2Res.ok, true);
      const sub2 = sub2Res.subscription!;
      assert.equal(sub2.id, sub1.id);
      assert.equal(sub2.callbackGeneration, oldGen + 1);

      // Late auth_rejected from OLD generation MUST be ignored.
      subs.recordSubscriptionDeliveryFailure(sub2.id, "auth_rejected", {
        reason: "stale gen 1 secret rejected",
        expectedCallbackGeneration: oldGen,
        expectedSigningSecretRef: oldSecretRef,
      });
      const afterLateFail = subs.getSubscription(sub2.id)!;
      assert.equal(afterLateFail.health.health, "healthy", "stale generation auth_rejected MUST NOT quarantine new generation");
      assert.equal(afterLateFail.health.consecutiveFailures, 0);

      // Degrade gen 2 legitimately, then verify late 200 from gen 1 cannot heal gen 2.
      subs.recordSubscriptionDeliveryFailure(sub2.id, "server_error", {
        reason: "gen 2 transient",
        expectedCallbackGeneration: sub2.callbackGeneration,
        expectedSigningSecretRef: sub2.signingSecretRef,
      });
      const degraded = subs.getSubscription(sub2.id)!;
      assert.equal(degraded.health.health, "degraded");
      assert.equal(degraded.health.consecutiveFailures, 1);

      subs.recordSubscriptionDeliverySuccess(sub2.id, {
        expectedCallbackGeneration: oldGen,
        expectedSigningSecretRef: oldSecretRef,
      });
      const afterLateSuccess = subs.getSubscription(sub2.id)!;
      assert.equal(afterLateSuccess.health.health, "degraded", "stale generation success MUST NOT heal new generation");
      assert.equal(afterLateSuccess.health.consecutiveFailures, 1);

      db.close();
      console.log("  [7/16] PASS: Late old-generation callback responses cannot quarantine or heal new generation (R22-005)");
    }

    // =========================================================================
    // 8. R22-006: Retry targeting superseded callback generation fails closed without migrating
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t8");
      const { db, subs, enr, inv } = setupRetryScenario(stateDir, "t8", {
        invocationState: "dispatched",
      });
      const sub1Res = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41908/v1",
        logicalKey: "r22-gen-retry",
      });
      assert.equal(sub1Res.ok, true);
      const sub1 = sub1Res.subscription!;
      const eventId = `evt_${inv.id}_e1`;
      const rec = subs.recordRecipientDelivery({
        invocationId: inv.id,
        subscriptionId: sub1.id,
        eventId,
        eventType: "review.requested",
        state: "failed",
        httpStatus: 503,
        errorCode: "http_503",
        nextEligibleAt: new Date(Date.now() - 1_000).toISOString(),
        callbackGeneration: sub1.callbackGeneration,
      });

      // Renew to callback generation 2.
      const sub2Res = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41908/v2",
        logicalKey: "r22-gen-retry",
      });
      assert.equal(sub2Res.ok, true);
      const sub2 = sub2Res.subscription!;
      assert.equal(sub2.callbackGeneration, 2);

      // 1) consumeDueRecipientRetries skips superseded generation & clears stale deadline.
      const enqueued: unknown[] = [];
      const consumed = subs.consumeDueRecipientRetries({
        now: new Date(),
        enqueueRecipientRetry: (o) => enqueued.push(o),
      });
      assert.equal(consumed.length, 0);
      assert.equal(enqueued.length, 0);
      assert.equal(subs.getRecipientDispatchState(inv.id, sub1.id, eventId)?.nextEligibleAt, undefined);

      // 2) Direct deliverSingleMcpEventRecipient with expectedCallbackGeneration=1 fails closed without sending.
      let fetchCalls = 0;
      const res = await deliverSingleMcpEventRecipient({
        subscriptions: subs,
        invocation: inv,
        sub: sub2,
        eventId,
        body: JSON.stringify({ eventId }),
        timestamp: String(Math.floor(Date.now() / 1000)),
        expectation: { kind: "existing", revision: rec.revision, expectedState: "failed" },
        expectedCallbackGeneration: 1,
        requireAuthorityContext: false,
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("ok", { status: 200 });
        },
      });
      assert.equal(fetchCalls, 0, "superseded callback generation retry MUST NOT send to new destination");
      assert.equal(res.kind, "fence_changed");
      assert.equal(res.code, "callback_generation_superseded");
      db.close();
      console.log("  [8/16] PASS: Superseded callback generation retry is rejected without migrating destination (R22-006)");
    }

    // =========================================================================
    // 9. R22-007: Missing & stale reconciliation revisions fail with typed conflict + projection
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t9");
      const { db, subs, enr, inv } = setupRetryScenario(stateDir, "t9", {
        invocationState: "dispatched",
      });
      const outbox = createDispatchOutbox(db);
      const eventStore = createEventStore(db);
      const subRes = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41909/hook",
      });
      assert.equal(subRes.ok, true);
      const sub = subRes.subscription!;
      const eventId = `evt_${inv.id}_e1`;
      const d1 = subs.recordRecipientDelivery({
        invocationId: inv.id,
        subscriptionId: sub.id,
        eventId,
        eventType: "review.requested",
        state: "dispatch_boundary_crossed",
        callbackGeneration: sub.callbackGeneration,
      });
      const d2 = subs.recordRecipientDelivery({
        invocationId: inv.id,
        subscriptionId: sub.id,
        eventId,
        eventType: "review.requested",
        state: "uncertain",
        expectation: { kind: "existing", revision: d1.revision, expectedState: "dispatch_boundary_crossed" },
        errorReason: "timeout after send",
      });

      // Missing deliveryId
      const rMissingId = reconcileEventRecipient({
        db,
        stateDir,
        outbox,
        eventStore,
        invocationId: inv.id,
        subscriptionId: sub.id,
        eventId,
        action: "confirm_delivery",
        actorPrincipalId: "owner-r22",
        actorKind: "operator",
        note: "verified",
      });
      assert.equal(rMissingId.ok, false);
      assert.equal(rMissingId.code, "delivery_identity_required");
      assert.equal((rMissingId.currentProjection as { deliveryId?: string } | undefined)?.deliveryId, d2.deliveryId);

      // Missing expectedRevision
      const rMissingRev = reconcileEventRecipient({
        db,
        stateDir,
        outbox,
        eventStore,
        invocationId: inv.id,
        subscriptionId: sub.id,
        eventId,
        deliveryId: d2.deliveryId,
        action: "confirm_delivery",
        actorPrincipalId: "owner-r22",
        actorKind: "operator",
        note: "verified",
      });
      assert.equal(rMissingRev.ok, false);
      assert.equal(rMissingRev.code, "expected_revision_required");
      assert.equal((rMissingRev.currentProjection as { revision?: number } | undefined)?.revision, d2.revision);

      // Stale expectedRevision
      const rStaleRev = reconcileEventRecipient({
        db,
        stateDir,
        outbox,
        eventStore,
        invocationId: inv.id,
        subscriptionId: sub.id,
        eventId,
        deliveryId: d2.deliveryId,
        expectedRevision: d1.revision,
        action: "confirm_delivery",
        actorPrincipalId: "owner-r22",
        actorKind: "operator",
        note: "verified",
      });
      assert.equal(rStaleRev.ok, false);
      assert.equal(rStaleRev.code, "delivery_state_conflict");
      assert.equal((rStaleRev.currentProjection as { revision?: number } | undefined)?.revision, d2.revision);

      // Missing expectedSubscriptionRevision on retire_subscription
      const rMissingSubRev = reconcileEventRecipient({
        db,
        stateDir,
        outbox,
        eventStore,
        invocationId: inv.id,
        subscriptionId: sub.id,
        eventId,
        action: "retire_subscription",
        actorPrincipalId: "owner-r22",
        actorKind: "operator",
        note: "retire",
      });
      assert.equal(rMissingSubRev.ok, false);
      assert.equal(rMissingSubRev.code, "subscription_revision_required");
      assert.equal((rMissingSubRev.currentProjection as { revision?: number } | undefined)?.revision, sub.revision);

      db.close();
      console.log("  [9/16] PASS: Missing and stale reconciliation revisions fail with typed codes + projection (R22-007)");
    }

    // =========================================================================
    // 10. R22-008: Authenticated owner HTTP recipient inspection & targeted recovery
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t10");
      const { db, subs, enr, inv } = setupRetryScenario(stateDir, "t10", {
        invocationState: "dispatched",
      });
      const outbox = createDispatchOutbox(db);
      const eventStore = createEventStore(db);
      const subRes = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41910/hook",
      });
      assert.equal(subRes.ok, true);
      const sub = subRes.subscription!;
      const eventId = `evt_${inv.id}_e1`;
      const uncertain = subs.recordRecipientDelivery({
        invocationId: inv.id,
        subscriptionId: sub.id,
        eventId,
        eventType: "review.requested",
        state: "uncertain",
        errorReason: "timeout after send",
        callbackGeneration: sub.callbackGeneration,
      });

      const app = express();
      app.use(express.json());
      const ownerToken = "owner-secret-token-r22-test";
      mountProviderInstallationAdminRoutes(app, {
        db,
        config: { stateDir, tunnelReviewerSecret: ownerToken, authMode: "oauth" },
        outbox,
        eventStore,
        authenticateOwner: (req) => {
          const auth = req.headers.authorization;
          if (auth === `Bearer ${ownerToken}`) return { principalId: "owner-r22" };
          return undefined;
        },
      });
      const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
      });
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        // Unauthenticated and reviewer-credential calls MUST be rejected with 401.
        const unauthRes = await fetch(`${baseUrl}/api/owner/reviewer-events/deliveries`);
        assert.equal(unauthRes.status, 401);
        const revCredRes = await fetch(`${baseUrl}/api/owner/reviewer-events/reconcile`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer krv_not_an_owner_token",
          },
          body: JSON.stringify({
            invocationId: inv.id,
            subscriptionId: sub.id,
            eventId,
            deliveryId: uncertain.deliveryId,
            expectedRevision: uncertain.revision,
            action: "retry_verified_absent",
            note: "unauthorized attempt",
          }),
        });
        assert.equal(revCredRes.status, 401);

        // Authenticated owner lists degraded/uncertain deliveries with exact revisions.
        const listRes = await fetch(
          `${baseUrl}/api/owner/reviewer-events/deliveries?invocationId=${encodeURIComponent(inv.id)}`,
          { headers: { authorization: `Bearer ${ownerToken}` } },
        );
        assert.equal(listRes.status, 200);
        const listJson = (await listRes.json()) as { ok: boolean; deliveries: Array<Record<string, unknown>> };
        assert.equal(listJson.ok, true);
        assert.equal(listJson.deliveries.length, 1);
        assert.equal(listJson.deliveries[0]!.deliveryId, uncertain.deliveryId);
        assert.equal(listJson.deliveries[0]!.revision, uncertain.revision);

        // Missing revision over HTTP returns 400 with currentProjection.
        const missingRevRes = await fetch(`${baseUrl}/api/owner/reviewer-events/reconcile`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ownerToken}`,
          },
          body: JSON.stringify({
            invocationId: inv.id,
            subscriptionId: sub.id,
            eventId,
            deliveryId: uncertain.deliveryId,
            action: "retry_verified_absent",
            note: "missing rev",
          }),
        });
        assert.equal(missingRevRes.status, 400);
        const missingRevJson = (await missingRevRes.json()) as { code?: string; currentProjection?: { revision?: number } };
        assert.equal(missingRevJson.code, "expected_revision_required");
        assert.equal(missingRevJson.currentProjection?.revision, uncertain.revision);

        // Stale revision over HTTP returns 409 with currentProjection.
        const conflictRes = await fetch(`${baseUrl}/api/owner/reviewer-events/reconcile`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ownerToken}`,
          },
          body: JSON.stringify({
            invocationId: inv.id,
            subscriptionId: sub.id,
            eventId,
            deliveryId: uncertain.deliveryId,
            expectedRevision: uncertain.revision + 99,
            action: "retry_verified_absent",
            note: "stale rev",
          }),
        });
        assert.equal(conflictRes.status, 409);
        const conflictJson = (await conflictRes.json()) as { code?: string; currentProjection?: { revision?: number } };
        assert.equal(conflictJson.code, "delivery_state_conflict");
        assert.equal(conflictJson.currentProjection?.revision, uncertain.revision);

        // Exact revision succeeds and enqueues targeted retry.
        const okRes = await fetch(`${baseUrl}/api/owner/reviewer-events/reconcile`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ownerToken}`,
          },
          body: JSON.stringify({
            invocationId: inv.id,
            subscriptionId: sub.id,
            eventId,
            deliveryId: uncertain.deliveryId,
            expectedRevision: uncertain.revision,
            action: "retry_verified_absent",
            note: "verified absent on receiver logs",
          }),
        });
        assert.equal(okRes.status, 200);
        const okJson = (await okRes.json()) as { ok: boolean; requeued: boolean };
        assert.equal(okJson.ok, true);
        assert.equal(okJson.requeued, true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        db.close();
      }
      console.log("  [10/16] PASS: Authenticated owner HTTP delivery inspection & targeted recovery (R22-008)");
    }

    // =========================================================================
    // 11. R22-009: Shared environment paths and symlinked state paths rejected fail-closed
    // =========================================================================
    {
      const root = join(tmpRoot, "t11");
      const home = join(root, "home");
      const realStateA = join(root, "state-a");
      const symlinkStateB = join(root, "state-b-link");
      const sharedEnvFile = join(root, "shared.env");
      mkdirSync(home, { recursive: true });
      mkdirSync(realStateA, { recursive: true });
      symlinkSync(realStateA, symlinkStateB);
      writeFileSync(sharedEnvFile, "PORT=19001\nKONTROL_PUBLIC_MCP_PORT=19002\n");

      const envA: NodeJS.ProcessEnv = {
        HOME: home,
        KONTROL_INSTANCE_ID: "inst-a",
        KONTROL_STATE_DIR: realStateA,
        KONTROL_USER_ENV_FILE: sharedEnvFile,
      };
      const pathsA = servicePaths(envA);
      mkdirSync(pathsA.dataRoot, { recursive: true });
      writeFileSync(
        pathsA.statePath,
        JSON.stringify({
          serviceName: pathsA.serviceName,
          deploymentIdentity: {
            instanceId: "inst-a",
            coreServiceName: pathsA.serviceName,
            aggregateTargetName: "kontrol-inst-a.target",
            ownedMemberUnits: [],
            stateDir: pathsA.stateDir,
            dataRoot: pathsA.dataRoot,
            environmentFile: sharedEnvFile,
          },
        }),
      );

      // Symlinked stateDir pointing to inst-a's real stateDir MUST collide.
      const envSymlink: NodeJS.ProcessEnv = {
        HOME: home,
        KONTROL_INSTANCE_ID: "inst-b",
        KONTROL_STATE_DIR: symlinkStateB,
        KONTROL_USER_ENV_FILE: join(root, "b.env"),
      };
      assert.throws(
        () => assertNoInstanceOwnershipCollision(servicePaths(envSymlink), [], envSymlink),
        /collides with instance "inst-a"|stateDir/i,
      );

      // Distinct stateDir but shared environmentFile MUST collide.
      const envSharedEnv: NodeJS.ProcessEnv = {
        HOME: home,
        KONTROL_INSTANCE_ID: "inst-c",
        KONTROL_STATE_DIR: join(root, "state-c"),
        KONTROL_USER_ENV_FILE: sharedEnvFile,
      };
      assert.throws(
        () => assertNoInstanceOwnershipCollision(servicePaths(envSharedEnv), [], envSharedEnv),
        /environmentFile|collides with instance "inst-a"/i,
      );

      console.log("  [11/16] PASS: Shared environmentFile and symlinked stateDir rejected fail-closed (R22-009)");
    }

    // =========================================================================
    // 12. R22-009: Unreadable unit file or corrupted sibling manifest fails closed
    // =========================================================================
    {
      const root = join(tmpRoot, "t12");
      const home = join(root, "home");
      mkdirSync(home, { recursive: true });

      const envSibling: NodeJS.ProcessEnv = {
        HOME: home,
        KONTROL_INSTANCE_ID: "corrupt-sibling",
        KONTROL_STATE_DIR: join(root, "state-corrupt"),
      };
      const pathsCorrupt = servicePaths(envSibling);
      mkdirSync(pathsCorrupt.dataRoot, { recursive: true });
      writeFileSync(pathsCorrupt.statePath, "{ not valid json");

      const envCandidate: NodeJS.ProcessEnv = {
        HOME: home,
        KONTROL_INSTANCE_ID: "candidate-ok",
        KONTROL_STATE_DIR: join(root, "state-ok"),
      };
      const pathsCandidate = servicePaths(envCandidate);
      assert.throws(
        () => assertNoInstanceOwnershipCollision(pathsCandidate, [], envCandidate),
        /unreadable or corrupted/i,
      );

      rmSync(pathsCorrupt.statePath, { force: true });
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
        writeFileSync(pathsCandidate.unitPath, "[Unit]\nDescription=Locked\n");
        chmodSync(pathsCandidate.unitPath, 0o000);
        try {
          assert.throws(
            () => assertNoInstanceOwnershipCollision(pathsCandidate, [], envCandidate),
            /cannot be read to verify ownership/i,
          );
        } finally {
          chmodSync(pathsCandidate.unitPath, 0o600);
        }
      }
      console.log("  [12/16] PASS: Corrupted sibling manifest and unreadable unit file fail closed (R22-009)");
    }

    // =========================================================================
    // 13. R22-010: Conflicting lifecycle operations redirected via caller env fail closed
    // =========================================================================
    {
      const root = join(tmpRoot, "t13");
      const home = join(root, "home");
      mkdirSync(home, { recursive: true });
      const envInstalled: NodeJS.ProcessEnv = {
        HOME: home,
        KONTROL_INSTANCE_ID: "inst-x",
        KONTROL_STATE_DIR: join(root, "state-x"),
        KONTROL_USER_ENV_FILE: join(root, "x.env"),
      };
      const pathsInstalled = servicePaths(envInstalled);
      const installedState = {
        serviceName: pathsInstalled.serviceName,
        deploymentIdentity: {
          instanceId: "inst-x",
          coreServiceName: pathsInstalled.serviceName,
          aggregateTargetName: "kontrol-inst-x.target",
          ownedMemberUnits: [],
          stateDir: pathsInstalled.stateDir,
          dataRoot: pathsInstalled.dataRoot,
          environmentFile: pathsInstalled.environmentFile,
        },
      };

      assert.doesNotThrow(() =>
        assertInstalledOwnershipMatchesPaths(pathsInstalled, installedState as never, "restart"),
      );

      assert.throws(
        () =>
          assertInstalledOwnershipMatchesPaths(
            servicePaths({ ...envInstalled, KONTROL_STATE_DIR: join(root, "state-other") }),
            installedState as never,
            "stop",
          ),
        /Refusing stop: installed instance "inst-x" owns stateDir/,
      );

      assert.throws(
        () =>
          assertInstalledOwnershipMatchesPaths(
            servicePaths({ ...envInstalled, KONTROL_USER_ENV_FILE: join(root, "other.env") }),
            installedState as never,
            "uninstall",
          ),
        /Refusing uninstall: installed instance "inst-x" owns environmentFile/,
      );

      assert.throws(
        () =>
          assertInstalledOwnershipMatchesPaths(
            servicePaths({ ...envInstalled, KONTROL_USER_SERVICE_NAME: "kontrol-core-foreign.service" }),
            installedState as never,
            "recover-deployment",
          ),
        /Refusing recover-deployment: installed instance "inst-x" owns core service/,
      );

      console.log("  [13/16] PASS: Conflicting lifecycle operations redirected via caller env fail closed (R22-010)");
    }

    // =========================================================================
    // 14. R22-011: Multi-subscriber healthy fanout passes strict deployment_qualification
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t14");
      const { db, subs, enr, invocations, workspaceId, workSessionId, routeId } = setupRetryScenario(stateDir, "t14");
      // Two distinct active subscriptions on the same enrollment (distinct logicalKeys -> fanout).
      const sub1Res = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41914/sub1",
        logicalKey: "sub-1",
      });
      const sub2Res = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41914/sub2",
        logicalKey: "sub-2",
      });
      assert.equal(sub1Res.ok, true);
      assert.equal(sub2Res.ok, true);
      const sub1 = sub1Res.subscription!;
      const sub2 = sub2Res.subscription!;
      assert.notEqual(sub1.id, sub2.id);

      const buildId = "build-r22-t14";
      const digest = sha256("cand-r22-t14");
      writeQualificationWindow(stateDir, buildId, digest);
      const seeded = seedTwoRoundEvidence(db, {
        suffix: "t14",
        enrId: enr.id,
        enrGeneration: enr.generation,
        workspaceId,
        workSessionId,
        routeId,
        buildId,
        digest,
        invocations,
      });

      const evt1 = `evt_${seeded.inv1.id}_e1`;
      const evt2 = `evt_${seeded.inv2.id}_e1`;
      // BOTH healthy subscribers receive and accept BOTH events (multi-subscriber fanout!).
      for (const [idx, [invId, evtId, ts]] of [
        [seeded.inv1.id, evt1, seeded.iso(200)],
        [seeded.inv2.id, evt2, seeded.iso(700)],
      ].entries()) {
        for (const [sIdx, sub] of [sub1, sub2].entries()) {
          db.sqlite.prepare(`
            insert into reviewer_event_deliveries (
              id, invocation_id, subscription_id, event_id, event_type, state, revision, attempts,
              send_boundary_at, accepted_at, delivery_evidence_class, created_at, updated_at
            ) values (?, ?, ?, ?, 'review.requested', 'accepted', 2, 1, ?, ?, 'transport_accepted', ?, ?)
          `).run(`dlv_t14_${idx}_${sIdx}`, invId, sub.id, evtId, ts, ts, ts, ts);
        }
      }

      const obsStore = new ExternalExecutionObservationStore(db);
      const obs1 = obsStore.recordOperatorControlledObservation({
        qualificationWindowId: seeded.qwId,
        invocationId: seeded.inv1.id,
        authenticatedObserverId: "owner-r22",
        observedExecutionStartedAt: seeded.iso(250),
        expectedBuildId: buildId,
        expectedCandidateContentSha256: digest,
        executionMode: "deployment_qualification",
        stateDir,
        eventId: evt1,
        subscriptionId: sub1.id,
        notes: "Round 1 causal subscriber sub1",
      });
      const obs2 = obsStore.recordOperatorControlledObservation({
        qualificationWindowId: seeded.qwId,
        invocationId: seeded.inv2.id,
        authenticatedObserverId: "owner-r22",
        observedExecutionStartedAt: seeded.iso(750),
        expectedBuildId: buildId,
        expectedCandidateContentSha256: digest,
        executionMode: "deployment_qualification",
        stateDir,
        eventId: evt2,
        subscriptionId: sub1.id,
        notes: "Round 2 causal subscriber sub1",
      });

      const verdict = verifyExternalReviewerRoundTripEvidenceInDb(
        db.sqlite,
        {
          enrollmentId: enr.id,
          enrollmentGeneration: enr.generation,
          transport: "mcp_events",
          firstInvocationId: seeded.inv1.id,
          firstSubmissionId: seeded.subId1,
          firstSettlementReceiptId: seeded.inv1.id,
          secondInvocationId: seeded.inv2.id,
          secondSubmissionId: seeded.subId2,
          secondSettlementReceiptId: seeded.inv2.id,
          workerExecutionIdentities: seeded.workerExecutionIdentities,
          executionOriginEvidence: { observationReceiptIds: [obs1.id, obs2.id] },
        },
        { executionMode: "deployment_qualification", stateDir, expectedBuildId: buildId, expectedCandidateContentSha256: digest },
      );
      assert.equal(verdict.ok, true, `multi-subscriber fanout with causal observation MUST PASS: ${JSON.stringify(verdict)}`);
      db.close();
      console.log("  [14/16] PASS: Multi-subscriber healthy fanout with causal observation passes strict verification (R22-011)");
    }

    // =========================================================================
    // 15. R22-012: Missing or invalid strict delivery evidence classes fail verification
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t15");
      const { db, subs, enr, invocations, workspaceId, workSessionId, routeId } = setupRetryScenario(stateDir, "t15");
      const subRes = await subs.subscribe({
        principalId: enr.reviewerPrincipalId,
        connectorIdentity: enr.connectorIdentity,
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:41915/sub",
      });
      assert.equal(subRes.ok, true);
      const sub = subRes.subscription!;

      const buildId = "build-r22-t15";
      const digest = sha256("cand-r22-t15");
      writeQualificationWindow(stateDir, buildId, digest);
      const seeded = seedTwoRoundEvidence(db, {
        suffix: "t15",
        enrId: enr.id,
        enrGeneration: enr.generation,
        workspaceId,
        workSessionId,
        routeId,
        buildId,
        digest,
        invocations,
      });
      const evt1 = `evt_${seeded.inv1.id}_e1`;
      const evt2 = `evt_${seeded.inv2.id}_e1`;

      db.sqlite.prepare(`
        insert into reviewer_event_deliveries (
          id, invocation_id, subscription_id, event_id, event_type, state, revision, attempts,
          send_boundary_at, accepted_at, delivery_evidence_class, created_at, updated_at
        ) values ('dlv_t15_1', ?, ?, ?, 'review.requested', 'accepted', 2, 1, ?, ?, 'transport_accepted', ?, ?),
                 ('dlv_t15_2', ?, ?, ?, 'review.requested', 'accepted', 2, 1, ?, ?, 'transport_accepted', ?, ?)
      `).run(
        seeded.inv1.id, sub.id, evt1, seeded.iso(200), seeded.iso(200), seeded.iso(200), seeded.iso(200),
        seeded.inv2.id, sub.id, evt2, seeded.iso(700), seeded.iso(700), seeded.iso(700), seeded.iso(700),
      );

      const obsStore = new ExternalExecutionObservationStore(db);
      const obs1 = obsStore.recordOperatorControlledObservation({
        qualificationWindowId: seeded.qwId,
        invocationId: seeded.inv1.id,
        authenticatedObserverId: "owner-r22",
        observedExecutionStartedAt: seeded.iso(250),
        expectedBuildId: buildId,
        expectedCandidateContentSha256: digest,
        executionMode: "deployment_qualification",
        stateDir,
        eventId: evt1,
        subscriptionId: sub.id,
        notes: "Round 1",
      });
      const obs2 = obsStore.recordOperatorControlledObservation({
        qualificationWindowId: seeded.qwId,
        invocationId: seeded.inv2.id,
        authenticatedObserverId: "owner-r22",
        observedExecutionStartedAt: seeded.iso(750),
        expectedBuildId: buildId,
        expectedCandidateContentSha256: digest,
        executionMode: "deployment_qualification",
        stateDir,
        eventId: evt2,
        subscriptionId: sub.id,
        notes: "Round 2",
      });

      const verify = () =>
        verifyExternalReviewerRoundTripEvidenceInDb(
          db.sqlite,
          {
            enrollmentId: enr.id,
            enrollmentGeneration: enr.generation,
            transport: "mcp_events",
            firstInvocationId: seeded.inv1.id,
            firstSubmissionId: seeded.subId1,
            firstSettlementReceiptId: seeded.inv1.id,
            secondInvocationId: seeded.inv2.id,
            secondSubmissionId: seeded.subId2,
            secondSettlementReceiptId: seeded.inv2.id,
            workerExecutionIdentities: seeded.workerExecutionIdentities,
            executionOriginEvidence: { observationReceiptIds: [obs1.id, obs2.id] },
          },
          { executionMode: "deployment_qualification", stateDir, expectedBuildId: buildId, expectedCandidateContentSha256: digest },
        );

      // Baseline valid transport_accepted passes.
      assert.equal(verify().ok, true);

      // Case A: operator_reconciled MUST fail strict mode.
      db.sqlite.prepare(`update reviewer_event_deliveries set delivery_evidence_class = 'operator_reconciled' where id = 'dlv_t15_1'`).run();
      assert.equal(verify().ok, false, "operator_reconciled MUST fail strict deployment_qualification");

      // Case B: NULL delivery_evidence_class MUST fail strict mode.
      db.sqlite.prepare(`update reviewer_event_deliveries set delivery_evidence_class = null where id = 'dlv_t15_1'`).run();
      assert.equal(verify().ok, false, "NULL delivery_evidence_class MUST fail strict deployment_qualification");

      // Case C: transport_accepted with send_boundary_at only (missing accepted_at) MUST fail strict mode.
      db.sqlite.prepare(`update reviewer_event_deliveries set delivery_evidence_class = 'transport_accepted', accepted_at = null where id = 'dlv_t15_1'`).run();
      assert.equal(verify().ok, false, "transport_accepted without accepted_at MUST fail strict deployment_qualification");

      // Case D: receiver_acknowledged with receiver_observed_at PASSES strict mode.
      db.sqlite.prepare(`update reviewer_event_deliveries set delivery_evidence_class = 'receiver_acknowledged', receiver_observed_at = ? where id = 'dlv_t15_1'`).run(seeded.iso(210));
      assert.equal(verify().ok, true, "receiver_acknowledged with send_boundary_at + receiver_observed_at MUST pass strict mode");

      db.close();
      console.log("  [15/16] PASS: Strict positive-allowlist delivery evidence class verification (R22-012)");
    }

    // =========================================================================
    // 16. O22-001: Controlled-worker workflow receipt contract on immutable candidate
    // =========================================================================
    {
      const releasesDir = join(process.cwd(), "releases");
      let candidateDir: string | undefined;
      if (existsSync(releasesDir)) {
        const candidates = readdirSync(releasesDir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && existsSync(join(releasesDir, e.name, "build-meta.json")) && existsSync(join(releasesDir, e.name, "cli.js")))
          .map((e) => {
            const metaPath = join(releasesDir, e.name, "build-meta.json");
            const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { buildTime?: string; builtAt?: string; buildId?: string; schemaVersion?: number };
            return {
              dir: join(releasesDir, e.name),
              schemaVersion: Number(meta.schemaVersion ?? 0),
              mtimeMs: statSync(metaPath).mtimeMs,
              buildId: meta.buildId ?? e.name,
            };
          })
          .filter((c) => c.schemaVersion === LATEST_SCHEMA_VERSION)
          .sort((a, b) => (b.schemaVersion - a.schemaVersion) || (b.mtimeMs - a.mtimeMs));
        candidateDir = candidates[0]?.dir;
      }

      const receiptPath = join(tmpRoot, "r22-worker-receipt.json");
      const args = candidateDir
        ? ["--import", "tsx", "scripts/qualify-controlled-worker-loop.mjs", "--candidate", candidateDir, "--json", "--output", receiptPath]
        : ["--import", "tsx", "scripts/qualify-controlled-worker-loop.mjs", "--json", "--output", receiptPath];
      const out = execFileSync(process.execPath, args, {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 60_000,
      });
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
      assert.equal(receipt.ok, true, `controlled-worker harness failed: ${out}`);
      assert.equal(receipt.workerExecutionType, "deterministic_fixture_worker");
      assert.equal(receipt.liveInferenceModelClaimed, false);
      assert.equal(receipt.externalHostParityClaimed, false);
      assert.ok(typeof receipt.workSessionId === "string" && receipt.workSessionId.length > 0);
      assert.ok(typeof receipt.workerRunId === "string" && receipt.workerRunId.length > 0);
      assert.ok(typeof receipt.workerDispatchAttemptId === "string" && receipt.workerDispatchAttemptId.length > 0);
      assert.ok(typeof receipt.firstSubmissionId === "string" && receipt.firstSubmissionId.length > 0);
      assert.ok(typeof receipt.firstReviewId === "string" && receipt.firstReviewId.length > 0);
      assert.ok(typeof receipt.continuationId === "string" && receipt.continuationId.length > 0);
      assert.ok(typeof receipt.secondSubmissionId === "string" && receipt.secondSubmissionId.length > 0);
      assert.ok(typeof receipt.secondReviewId === "string" && receipt.secondReviewId.length > 0);
      assert.equal(receipt.terminalWorkSessionState, "approved");
      if (candidateDir) {
        const runtimeId = receipt.measuredRuntimeIdentity as Record<string, unknown> | undefined;
        const artifactMeta = receipt.verifiedArtifactMetadata as Record<string, unknown> | undefined;
        assert.equal(receipt.classification, "candidate_bound_deterministic_fixture_worker_acceptance");
        assert.ok(typeof runtimeId?.buildId === "string" && runtimeId.buildId !== "source");
        assert.ok(typeof artifactMeta?.contentSha256 === "string" && artifactMeta.contentSha256.length >= 16);
        assert.ok(typeof runtimeId?.schemaVersion === "number" && runtimeId.schemaVersion > 0);
      }
      console.log(
        `  [16/16] PASS: Controlled-worker workflow receipt verified (${candidateDir ? `candidate=${(receipt.measuredRuntimeIdentity as Record<string, unknown>)?.buildId}` : "source mode"}) (O22-001)`,
      );
    }

    console.log("\nr22-bounded-closure: ALL 16/16 REGRESSIONS PASSED");
  } finally {
    if (prevProfile === undefined) delete process.env.KONTROL_QUALIFICATION_PROFILE;
    else process.env.KONTROL_QUALIFICATION_PROFILE = prevProfile;
    if (prevLoopback === undefined) delete process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP;
    else process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP = prevLoopback;
    try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  }
}

await main();
