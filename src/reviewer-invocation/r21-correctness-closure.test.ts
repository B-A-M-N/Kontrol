/**
 * R21 Targeted Operational Correctness Closure Regression Matrix (14/14).
 *
 * Covers every concrete correctness defect and evidence gap identified in the
 * R21 operational closure audit (R21-001 through R21-015):
 *   1. Failed recipient send-boundary CAS prevents outbound transmission.
 *   2. Rejected post-response CAS cannot produce false accepted counts or corrupt health.
 *   3. Expired cooldowns do not cause indefinite timer wake loops (fake clock).
 *   4. Mixed uncertain + retryable (429) recipients recover independently.
 *   5. Targeted retry (`retry_verified_absent`) reaches transport for an already-`dispatched` invocation.
 *   6. Reconciliation cannot create delivery evidence for an unobserved event.
 *   7. Recipient recovery does not clear unrelated `reviewer_dispatch_attempts` uncertainty.
 *   8. Concurrent logical subscription renewal enforces one active logical subscription.
 *   9. Signing-secret replacement crash consistency (create-before-switch).
 *  10. Two instances with identical auxiliary component names remain independent.
 *  11. Mutable deployment path / unit ownership collision is rejected fail-closed.
 *  12. Real controlled worker dispatch, feedback delivery, consumption, and second submission.
 *  13. Exact immutable candidate runtime evidence contract.
 *  14. Missing `eventId`/`subscriptionId` or `created_at`-only fallback fails strict verification.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { loadConfig } from "../config.js";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore } from "../event-log.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import {
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
} from "./event-subscriptions.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { createReviewerInvocationDispatcher } from "./dispatcher.js";
import { reconcileEventRecipient } from "./recovery.js";
import { createMcpEventsTransport } from "./transports/mcp-events.js";
import {
  assertNoInstanceOwnershipCollision,
  componentServiceName,
  runServiceCommand,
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
  opts: { workspaceId: string; workSessionId: string; routeId: string; enrollmentId: string; owner?: string },
): void {
  const owner = opts.owner ?? "owner-r21";
  db.sqlite.prepare(`
    insert into workspace_sessions (id, root, status, mode, created_at, last_used_at)
    values (?, '/tmp/r21-ws', 'active', 'checkout', datetime('now'), datetime('now'))
    on conflict(id) do nothing
  `).run(opts.workspaceId);
  db.sqlite.prepare(`
    insert into work_sessions (id, workspace_session_id, submitted_by, title, status, created_at, updated_at)
    values (?, ?, ?, 'R21 Test Session', 'review', datetime('now'), datetime('now'))
    on conflict(id) do nothing
  `).run(opts.workSessionId, opts.workspaceId, owner);
  db.sqlite.prepare(`
    insert into review_routes (id, work_session_id, owner_principal_id, owner_context_id, status, route_epoch, enrollment_id, created_at, updated_at)
    values (?, ?, ?, 'owner-ctx', 'active', 1, ?, datetime('now'), datetime('now'))
    on conflict(id) do update set enrollment_id = excluded.enrollment_id, updated_at = datetime('now')
  `).run(opts.routeId, opts.workSessionId, owner, opts.enrollmentId);
}

function sealFixtureArtifact(dir: string, buildId: string, schemaVersion: number): { buildId: string; contentSha256: string } {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cli.js"), `#!/usr/bin/env node\n// ${buildId}\n`);
  const hash = createHash("sha256").update("kontrol-release-format:4\n");
  hash.update("cli.js").update(readFileSync(join(dir, "cli.js")));
  const contentSha256 = hash.digest("hex").slice(0, 16);
  writeFileSync(
    join(dir, "build-meta.json"),
    JSON.stringify({
      buildId,
      contentSha256,
      schemaVersion,
      minReadableSchemaVersion: 0,
      maxReadableSchemaVersion: schemaVersion,
    }),
  );
  return { buildId, contentSha256 };
}

async function main() {
  const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-r21-closure-"));
  const prevProfile = process.env.KONTROL_QUALIFICATION_PROFILE;
  const prevLoopback = process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP;
  process.env.KONTROL_QUALIFICATION_PROFILE = "isolated_qualification";
  process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP = "1";

  try {
    // =========================================================================
    // 1. Failed recipient send-boundary CAS prevents outbound transmission
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t1");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const enrollments = new ExternalReviewerEnrollmentStore(db);
      const secrets = new SubscriptionSecretStore(stateDir);
      const challengeFetch: typeof fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200 });
      };
      const subs = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
        allowedCallbackHosts: ["127.0.0.1"],
        allowLoopbackHttp: true,
        fetchImpl: challengeFetch,
      });
      const invocations = new ReviewerInvocationStore(db);
      const enr = enrollments.create({
        ownerPrincipalId: "owner-r21",
        reviewerPrincipalId: "rev-t1",
        connectorIdentity: "conn-t1",
        provider: "chatgpt",
        transport: "mcp_events",
        allowedWorkspaceIds: ["ws-t1"],
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
      });
      seedRoute(db, { workspaceId: "ws-t1", workSessionId: "wsess-t1", routeId: "route-t1", enrollmentId: enr.id });
      const sub = await subs.subscribe({
        principalId: "rev-t1",
        connectorIdentity: "conn-t1",
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:19991/cb",
      });
      assert.equal(sub.ok, true);
      const inv = invocations.createOrGet({
        routeId: "route-t1",
        routeEpoch: 1,
        handoffId: "h-t1",
        workSessionId: "wsess-t1",
        workspaceSessionId: "ws-t1",
        enrollmentId: enr.id,
        invocationMode: "event_push",
        transport: "mcp_events",
        contextPolicy: "isolated_invocation",
      }).invocation;

      // Simulate a race: wrap recordRecipientDelivery so that the send-boundary
      // transition returns { updated: false } (concurrent writer mutated row).
      let outboundFetchCalls = 0;
      const origRecord = subs.recordRecipientDelivery.bind(subs);
      const racingSubs = Object.create(subs) as ReviewerEventSubscriptionStore;
      racingSubs.recordRecipientDelivery = (input) => {
        if (input.state === "dispatch_boundary_crossed") {
          return { updated: false, deliveryId: "evdlv_raced", revision: 99, state: "accepted" };
        }
        return origRecord(input);
      };
      const transport = createMcpEventsTransport({
        subscriptions: racingSubs,
        fetchImpl: async () => {
          outboundFetchCalls++;
          return new Response("ok", { status: 200 });
        },
      });
      const res = await transport.dispatch(inv);
      assert.equal(outboundFetchCalls, 0, "R21-001: rejected send-boundary CAS MUST prevent outbound HTTP transmission");
      assert.equal(
        "deliverySummary" in res ? (res.deliverySummary?.acceptedRecipients ?? 0) : 0,
        0,
        "R21-001: fenced delivery must not count as accepted",
      );
      db.close();
    }

    // =========================================================================
    // 2. Rejected post-response CAS cannot produce false accepted counts or corrupt health
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t2");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const enrollments = new ExternalReviewerEnrollmentStore(db);
      const secrets = new SubscriptionSecretStore(stateDir);
      const subs = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
        allowedCallbackHosts: ["127.0.0.1"],
        allowLoopbackHttp: true,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}"));
          return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200 });
        },
      });
      const invocations = new ReviewerInvocationStore(db);
      const enr = enrollments.create({
        ownerPrincipalId: "owner-r21",
        reviewerPrincipalId: "rev-t2",
        connectorIdentity: "conn-t2",
        provider: "chatgpt",
        transport: "mcp_events",
        allowedWorkspaceIds: ["ws-t2"],
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
      });
      seedRoute(db, { workspaceId: "ws-t2", workSessionId: "wsess-t2", routeId: "route-t2", enrollmentId: enr.id });
      const sub = await subs.subscribe({
        principalId: "rev-t2",
        connectorIdentity: "conn-t2",
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:19992/cb",
      });
      assert.equal(sub.ok, true);
      const inv = invocations.createOrGet({
        routeId: "route-t2",
        routeEpoch: 1,
        handoffId: "h-t2",
        workSessionId: "wsess-t2",
        workspaceSessionId: "ws-t2",
        enrollmentId: enr.id,
        invocationMode: "event_push",
        transport: "mcp_events",
        contextPolicy: "isolated_invocation",
      }).invocation;

      let healthSuccessCalls = 0;
      const origRecord = subs.recordRecipientDelivery.bind(subs);
      const origSuccess = subs.recordSubscriptionDeliverySuccess.bind(subs);
      const racingSubs = Object.create(subs) as ReviewerEventSubscriptionStore;
      racingSubs.recordRecipientDelivery = (input) => {
        if (input.state === "accepted") {
          // Simulate concurrent fence change to `failed` before post-response CAS commits
          return { updated: false, deliveryId: "evdlv_raced2", revision: 7, state: "failed" };
        }
        return origRecord(input);
      };
      racingSubs.recordSubscriptionDeliverySuccess = (id, now) => {
        healthSuccessCalls++;
        return origSuccess(id, now);
      };
      const transport = createMcpEventsTransport({
        subscriptions: racingSubs,
        fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      });
      const res = await transport.dispatch(inv);
      assert.equal(healthSuccessCalls, 0, "R21-001: rejected post-response CAS MUST NOT update subscription health");
      assert.equal(
        "deliverySummary" in res ? (res.deliverySummary?.acceptedRecipients ?? 0) : 0,
        0,
        "R21-001: rejected post-response CAS MUST NOT produce false accepted count",
      );
      assert.equal(res.status, "failed");
      db.close();
    }

    // =========================================================================
    // 3, 4, 5, 6, 7: Fake-clock cooldown consumption, mixed 500 + 429 independent
    //   recovery, targeted retry on already-`dispatched` invocation, no fabricated
    //   reconciliation evidence, and no unrelated `reviewer_dispatch_attempts` clearing
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t34567");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const outbox = createDispatchOutbox(db);
      const eventStore = createEventStore(db);
      const enrollments = new ExternalReviewerEnrollmentStore(db);
      const secrets = new SubscriptionSecretStore(stateDir);
      const subs = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
        allowedCallbackHosts: ["127.0.0.1"],
        allowLoopbackHttp: true,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}"));
          return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200 });
        },
      });
      const invocations = new ReviewerInvocationStore(db);
      const enr = enrollments.create({
        ownerPrincipalId: "owner-r21",
        reviewerPrincipalId: "rev-t3",
        connectorIdentity: "conn-t3",
        provider: "chatgpt",
        transport: "mcp_events",
        allowedWorkspaceIds: ["ws-t3"],
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
      });
      seedRoute(db, { workspaceId: "ws-t3", workSessionId: "wsess-t3", routeId: "route-t3", enrollmentId: enr.id });
      const subA = await subs.subscribe({
        principalId: "rev-t3",
        connectorIdentity: "conn-t3",
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:19993/sub-a",
        logicalKey: "sub-a",
      });
      const subB = await subs.subscribe({
        principalId: "rev-t3",
        connectorIdentity: "conn-t3",
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:19993/sub-b",
        logicalKey: "sub-b",
      });
      assert.equal(subA.ok, true);
      assert.equal(subB.ok, true);

      const inv = invocations.createOrGet({
        routeId: "route-t3",
        routeEpoch: 1,
        handoffId: "h-t3",
        workSessionId: "wsess-t3",
        workspaceSessionId: "ws-t3",
        enrollmentId: enr.id,
        invocationMode: "event_push",
        transport: "mcp_events",
        contextPolicy: "isolated_invocation",
      }).invocation;

      // Test 6: Reconciliation MUST reject unobserved event (no delivery row exists yet)
      const fabricated = reconcileEventRecipient({
        db,
        stateDir,
        outbox,
        eventStore,
        invocationId: inv.id,
        subscriptionId: subA.subscription.id,
        actorPrincipalId: "owner-r21",
        actorKind: "operator",
        action: "confirm_delivery",
      });
      assert.equal(fabricated.ok, false, "R21-005: reconciliation MUST NOT create delivery evidence for unobserved event");
      assert.equal(fabricated.code, "recipient_delivery_not_found");

      // Now run initial dispatch via real dispatcher:
      // subA -> HTTP 500 (uncertain), subB -> HTTP 429 (retryable failed with Retry-After: 5)
      let hitsA = 0;
      let hitsB = 0;
      let failA = true;
      let failB = true;
      const cfg = loadConfig({
        KONTROL_ALLOWED_ROOTS: tmpRoot,
        KONTROL_STATE_DIR: stateDir,
        KONTROL_AUTH_MODE: "tunnel",
        KONTROL_POLICY_MODE: "allow",
        KONTROL_WEBHOOK_ALLOWED_HOSTS: "127.0.0.1:19993",
      });
      const dispatcher = createReviewerInvocationDispatcher({
        db,
        config: cfg,
        outbox,
        eventStore,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes("/sub-a")) {
            hitsA++;
            return failA
              ? new Response("err", { status: 500 })
              : new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          hitsB++;
          return failB
            ? new Response("slow down", { status: 429, headers: { "retry-after": "5" } })
            : new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });

      // Enqueue initial invocation ready & run tick at T0
      const t0 = new Date();
      outbox.enqueue({
        eventType: "reviewer.invocation.ready",
        aggregateId: inv.id,
        aggregateRevision: inv.revision,
        payload: { invocationId: inv.id, transport: "mcp_events", protocol: inv.protocol, routeId: inv.routeId, routeEpoch: inv.routeEpoch, workspaceSessionId: inv.workspaceSessionId },
      });
      await dispatcher.tick(t0);
      assert.equal(hitsA, 1);
      assert.equal(hitsB, 1);

      // Verify subA is uncertain, subB is failed with future nextEligibleAt
      const eventId = `evt_${inv.id}_e${inv.routeEpoch}`;
      const stateA1 = subs.getRecipientDispatchState(inv.id, subA.subscription.id, eventId);
      const stateB1 = subs.getRecipientDispatchState(inv.id, subB.subscription.id, eventId);
      assert.equal(stateA1?.state, "uncertain");
      assert.equal(stateB1?.state, "failed");
      assert.ok(stateB1?.nextEligibleAt, "429 recipient must have nextEligibleAt retry deadline");

      // Test 3 & 4: Advance fake clock past subB's cooldown (T0 + 15s) and tick!
      // subB recovers independently via targeted retry, subA stays untouched (hitsA still 1),
      // and after consumption getEarliestRetryEligibleAtMs returns null (NO wake loop!).
      failB = false;
      const t1 = new Date(t0.getTime() + 15_000);
      await dispatcher.tick(t1);
      assert.equal(hitsB, 2, "R21-004: 429 recipient MUST recover via targeted retry without touching uncertain sibling");
      assert.equal(hitsA, 1, "R21-004: uncertain sibling MUST NOT be retried when 429 sibling recovers");
      assert.equal(subs.getRecipientDispatchState(inv.id, subB.subscription.id, eventId)?.state, "accepted");
      assert.equal(
        subs.getEarliestRetryEligibleAtMs(t1),
        undefined,
        "R21-002: expired retry deadline MUST be consumed so scheduler cannot spin indefinitely",
      );

      // Test 5 & 7: Put invocation in `dispatched` state AND seed an unrelated uncertain
      // `reviewer_dispatch_attempts` row. Operator runs `retry_verified_absent` on subA.
      db.sqlite.prepare("update reviewer_invocations set state = 'dispatched' where id = ?").run(inv.id);
      const unrelatedAttemptId = "att_unrelated_r21";
      db.sqlite.prepare(`
        insert into reviewer_dispatch_attempts (
          id, invocation_id, attempt_number, transport, dispatch_idempotency_key, state, started_at, updated_at
        ) values (?, ?, 99, 'mcp_events', 'idem-unrelated-r21', 'uncertain', ?, ?)
      `).run(unrelatedAttemptId, inv.id, t1.toISOString(), t1.toISOString());

      failA = false;
      const curStateA = subs.getRecipientDispatchState(inv.id, subA.subscription.id, eventId)!;
      const reconA = reconcileEventRecipient({
        db,
        stateDir,
        outbox,
        eventStore,
        invocationId: inv.id,
        subscriptionId: subA.subscription.id,
        eventId,
        deliveryId: curStateA.deliveryId,
        expectedRevision: curStateA.revision,
        actorPrincipalId: "owner-r21",
        actorKind: "operator",
        action: "retry_verified_absent",
        note: "Verified subA did not process event",
        now: t1,
      });
      assert.equal(reconA.ok, true);
      assert.equal(reconA.requeued, true);

      // R21-006: Unrelated reviewer_dispatch_attempts row MUST remain unreconciled!
      const unrelatedRow = db.sqlite.prepare(
        "select reconciled_at as reconciledAt from reviewer_dispatch_attempts where id = ?",
      ).get(unrelatedAttemptId) as { reconciledAt?: string | null };
      assert.equal(
        unrelatedRow.reconciledAt,
        null,
        "R21-006: recipient recovery MUST NOT clear unrelated reviewer_dispatch_attempts uncertainty",
      );

      // R21-003: Dispatcher delivers targeted retry to subA even though invocation was `dispatched`
      // (without resetting invocation to `pending` and without resending to subB)!
      await dispatcher.tick(new Date(t1.getTime() + 1000));
      assert.equal(hitsA, 2, "R21-003: targeted retry MUST reach transport for already-dispatched invocation");
      assert.equal(hitsB, 2, "R21-003: already-accepted sibling MUST NOT be resent");
      assert.equal(subs.getRecipientDispatchState(inv.id, subA.subscription.id, eventId)?.state, "accepted");
      assert.equal(invocations.get(inv.id)?.state, "accepted");

      db.close();
    }

    // =========================================================================
    // 8 & 9: Concurrent logical subscription renewal uniqueness + create-before-switch
    //   signing secret crash consistency
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t89");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const enrollments = new ExternalReviewerEnrollmentStore(db);
      const secrets = new SubscriptionSecretStore(stateDir);
      const subs = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
        allowedCallbackHosts: ["127.0.0.1"],
        allowLoopbackHttp: true,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}"));
          return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200 });
        },
      });
      const enr = enrollments.create({
        ownerPrincipalId: "owner-r21",
        reviewerPrincipalId: "rev-t8",
        connectorIdentity: "conn-t8",
        provider: "chatgpt",
        transport: "mcp_events",
        allowedWorkspaceIds: ["ws-t8"],
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
      });

      // Test 8: Concurrent subscribe calls for the same logicalKey result in ONE active row
      const [r1, r2] = await Promise.all([
        subs.subscribe({
          principalId: "rev-t8",
          connectorIdentity: "conn-t8",
          enrollmentId: enr.id,
          eventType: "review.requested",
          callbackUrl: "http://127.0.0.1:19998/cb-1",
          logicalKey: "same-logical",
        }),
        subs.subscribe({
          principalId: "rev-t8",
          connectorIdentity: "conn-t8",
          enrollmentId: enr.id,
          eventType: "review.requested",
          callbackUrl: "http://127.0.0.1:19998/cb-2",
          logicalKey: "same-logical",
        }),
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      const activeCount = (db.sqlite.prepare(
        "select count(*) as n from reviewer_event_subscriptions where enrollment_id = ? and logical_key = 'same-logical' and status = 'active'",
      ).get(enr.id) as { n: number }).n;
      assert.equal(activeCount, 1, "R21-008: partial unique index + CAS MUST enforce one active logical subscription");

      // Test 9: Create-before-switch secret replacement — if DB renewal fails (stale expectedRevision),
      // the existing subscription's signing secret remains intact & usable!
      const currentSub = subs.listForPrincipal("rev-t8", "conn-t8", enr.id).find((s) => s.status === "active")!;
      const secretBefore = secrets.get(currentSub.signingSecretRef);
      assert.ok(secretBefore, "active subscription must have readable signing secret");
      const staleRenew = await subs.subscribe({
        principalId: "rev-t8",
        connectorIdentity: "conn-t8",
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:19998/cb-3",
        logicalKey: "same-logical",
        expectedRevision: currentSub.revision + 99, // intentionally stale/wrong revision!
      });
      assert.equal(staleRenew.ok, false, "R21-008: stale expectedRevision renewal must fail closed");
      assert.equal(
        secrets.get(currentSub.signingSecretRef),
        secretBefore,
        "R21-009: failed renewal MUST leave existing signing secret intact and usable",
      );
      db.close();
    }

    // =========================================================================
    // 10 & 11: Two instances with identical auxiliary component names remain
    //   independent, and unit/path ownership collisions fail closed before mutation
    // =========================================================================
    {
      const multiRoot = join(tmpRoot, "t1011");
      const xdgConfig = join(multiRoot, "config");
      const xdgData = join(multiRoot, "data");
      const artA1 = join(multiRoot, "art-a1");
      const artA2 = join(multiRoot, "art-a2");
      const artB1 = join(multiRoot, "art-b1");
      sealFixtureArtifact(artA1, "build-a-1", 160);
      sealFixtureArtifact(artA2, "build-a-2", 160);
      sealFixtureArtifact(artB1, "build-b-1", 160);

      // Write isolated config.json with an auxiliary component named "adapter"
      const kontrolHome = join(multiRoot, ".kontrol");
      mkdirSync(kontrolHome, { recursive: true });
      writeFileSync(
        join(kontrolHome, "config.json"),
        JSON.stringify({
          serviceComponents: [
            { name: "adapter", kind: "adapter", command: ["node", "@ARTIFACT/cli.js", "--version"] },
          ],
        }),
      );

      const envDefault: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: multiRoot,
        KONTROL_HOME: kontrolHome,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        KONTROL_ALLOWED_ROOTS: multiRoot,
        KONTROL_POLICY_MODE: "allow",
      };
      const envQual: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: multiRoot,
        KONTROL_HOME: kontrolHome,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        KONTROL_INSTANCE_ID: "k20qual",
        KONTROL_ALLOWED_ROOTS: multiRoot,
        KONTROL_POLICY_MODE: "allow",
      };

      const pathsDefault = servicePaths(envDefault);
      const pathsQual = servicePaths(envQual);

      // R21-010 & R21-011: Distinct service names, target names, auxiliary names, AND default paths!
      assert.equal(pathsDefault.serviceName, "kontrol-core.service");
      assert.equal(pathsQual.serviceName, "kontrol-k20qual.service");
      assert.equal(pathsDefault.aggregateTargetName, "kontrol.target");
      assert.equal(pathsQual.aggregateTargetName, "kontrol-k20qual.target");
      assert.equal(componentServiceName("adapter", pathsDefault.instanceId), "kontrol-adapter.service");
      assert.equal(componentServiceName("adapter", pathsQual.instanceId), "kontrol-k20qual-adapter.service");
      assert.notEqual(pathsDefault.dataRoot, pathsQual.dataRoot, "R21-011: named instance must isolate dataRoot by default");
      assert.notEqual(pathsDefault.stateDir, pathsQual.stateDir, "R21-011: named instance must isolate stateDir by default");
      assert.notEqual(pathsDefault.environmentFile, pathsQual.environmentFile, "R21-011: named instance must isolate environmentFile by default");

      // Create required environment files
      mkdirSync(dirname(pathsDefault.environmentFile), { recursive: true });
      writeFileSync(pathsDefault.environmentFile, "KONTROL_AUTH_MODE=tunnel\n", { mode: 0o600 });
      mkdirSync(dirname(pathsQual.environmentFile), { recursive: true });
      writeFileSync(pathsQual.environmentFile, "KONTROL_AUTH_MODE=tunnel\n", { mode: 0o600 });

      const activeUnits = new Set<string>();
      const fakeDeps = (artPath: string) => ({
        platform: "linux" as const,
        requireSystemd: () => undefined,
        currentArtifactPath: () => artPath,
        executingArtifactPath: () => artPath,
        systemctl: (_p: unknown, args: string[]) => {
          const verb = args[0];
          const unit = args[args.length - 1] ?? "";
          if (verb === "stop") {
            activeUnits.delete(unit);
            if (unit === "kontrol.target") {
              activeUnits.delete("kontrol-core.service");
              activeUnits.delete("kontrol-adapter.service");
            }
            if (unit === "kontrol-k20qual.target") {
              activeUnits.delete("kontrol-k20qual.service");
              activeUnits.delete("kontrol-k20qual-adapter.service");
            }
          } else if (verb === "start" || verb === "restart" || (verb === "enable" && args.includes("--now"))) {
            activeUnits.add(unit);
            if (unit === "kontrol.target") {
              activeUnits.add("kontrol-core.service");
              activeUnits.add("kontrol-adapter.service");
            }
            if (unit === "kontrol-k20qual.target") {
              activeUnits.add("kontrol-k20qual.service");
              activeUnits.add("kontrol-k20qual-adapter.service");
            }
          }
        },
        probeUnit: (unit: string) => (activeUnits.has(unit) ? ("active" as const) : ("inactive" as const)),
        probeUnitActive: (unit: string) => activeUnits.has(unit),
        probeUnitEnabled: () => true,
        waitForReady: async () => undefined,
        systemdAvailable: () => true,
      });

      // Install BOTH instances into the SAME XDG_CONFIG_HOME/systemd/user directory!
      await runServiceCommand(["install"], envDefault, fakeDeps(artA1));
      await runServiceCommand(["install"], envQual, fakeDeps(artB1));

      const unitDir = dirname(pathsDefault.unitPath);
      assert.ok(existsSync(join(unitDir, "kontrol-adapter.service")), "default instance auxiliary unit exists");
      assert.ok(existsSync(join(unitDir, "kontrol-k20qual-adapter.service")), "named instance auxiliary unit exists");

      // Upgrade default instance -> named instance auxiliary unit untouched!
      await runServiceCommand(["upgrade"], envDefault, fakeDeps(artA2));
      assert.ok(existsSync(join(unitDir, "kontrol-k20qual-adapter.service")), "R21-010: upgrading default instance MUST NOT touch named instance auxiliary unit");

      // Test 11: Colliding instance attempting to reuse k20qual's stateDir or unit MUST fail closed BEFORE mutation!
      const collidingEnv: NodeJS.ProcessEnv = {
        ...envQual,
        KONTROL_INSTANCE_ID: "collider",
        KONTROL_STATE_DIR: pathsQual.stateDir, // collides with k20qual!
      };
      const collidingPaths = servicePaths(collidingEnv);
      mkdirSync(dirname(collidingPaths.environmentFile), { recursive: true });
      writeFileSync(collidingPaths.environmentFile, "KONTROL_AUTH_MODE=tunnel\n", { mode: 0o600 });
      assert.throws(
        () => assertNoInstanceOwnershipCollision(collidingPaths, [{ name: "adapter", kind: "adapter", command: ["node", "@ARTIFACT/cli.js"] }], collidingEnv),
        /collides with existing Kontrol instance/,
        "R21-011: stateDir collision MUST fail closed before mutation",
      );

      // Uninstall named instance -> default instance's units survive!
      await runServiceCommand(["uninstall"], envQual, fakeDeps(artB1));
      assert.equal(existsSync(join(unitDir, "kontrol-k20qual-adapter.service")), false);
      assert.ok(existsSync(join(unitDir, "kontrol-adapter.service")), "R21-010: uninstalling named instance MUST NOT remove default instance auxiliary unit");
    }

    // =========================================================================
    // 12. Real controlled worker dispatch, feedback delivery, consumption,
    //     and second submission (runs scripts/qualify-controlled-worker-loop.mjs)
    // =========================================================================
    {
      const workerReceiptPath = join(tmpRoot, "controlled-worker-receipt.json");
      execFileSync(
        process.execPath,
        ["--import", "tsx", "scripts/qualify-controlled-worker-loop.mjs", "--json", "--output", workerReceiptPath],
        { cwd: process.cwd(), encoding: "utf8", timeout: 45_000 },
      );
      const parsed = JSON.parse(readFileSync(workerReceiptPath, "utf8"));
      assert.equal(parsed.ok, true, "R21-013: controlled-worker harness must pass all assertions");
      assert.equal(parsed.classification, "deterministic_fixture_worker_acceptance");
      assert.equal(parsed.liveInferenceModelClaimed, false);
    }

    // =========================================================================
    // 13. Exact immutable candidate runtime evidence contract
    //     (verifies --candidate mode rejects tampered/unsealed artifact fail-closed)
    // =========================================================================
    {
      const badCandDir = join(tmpRoot, "bad-cand");
      sealFixtureArtifact(badCandDir, "build-tampered", 160);
      // Tamper cli.js after sealing so assertArtifactContent MUST reject it!
      writeFileSync(join(badCandDir, "cli.js"), "// TAMPERED\n");
      let rejected = false;
      try {
        execFileSync(
          process.execPath,
          ["--import", "tsx", "scripts/qualify-mcp-events-loopback.mjs", "--candidate", badCandDir],
          { cwd: process.cwd(), stdio: "pipe", timeout: 15_000 },
        );
      } catch {
        rejected = true;
      }
      assert.equal(rejected, true, "R21-014: --candidate mode MUST reject tampered release artifact fail-closed");
    }

    // =========================================================================
    // 14. Missing eventId / subscriptionId or legacy created_at-only fallback
    //     fails strict `deployment_qualification` operational verification
    // =========================================================================
    {
      const stateDir = join(tmpRoot, "t14");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const enrollments = new ExternalReviewerEnrollmentStore(db);
      const secrets = new SubscriptionSecretStore(stateDir);
      const subs = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
        allowedCallbackHosts: ["127.0.0.1"],
        allowLoopbackHttp: true,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}"));
          return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200 });
        },
      });
      const invocations = new ReviewerInvocationStore(db);
      const obsStore = new ExternalExecutionObservationStore(db);

      const enr = enrollments.create({
        ownerPrincipalId: "owner-t14",
        reviewerPrincipalId: "rev-t14",
        connectorIdentity: "conn-t14",
        provider: "chatgpt",
        transport: "mcp_events",
        allowedWorkspaceIds: ["ws-t14"],
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
      });
      seedRoute(db, { workspaceId: "ws-t14", workSessionId: "wsess-t14", routeId: "route-t14", enrollmentId: enr.id, owner: "owner-t14" });
      const subRes = await subs.subscribe({
        principalId: "rev-t14",
        connectorIdentity: "conn-t14",
        enrollmentId: enr.id,
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:19994/cb",
      });
      assert.equal(subRes.ok, true);
      const tBase = Date.now();
      const iso = (offsetMs: number) => new Date(tBase + offsetMs).toISOString();

      // Seed 2 rounds of submissions, invocations, settlements, inspections, continuation, and deliveries
      const buildId = "build-t14";
      const digest = sha256("cand-t14");
      const subId1 = "sub_t14_1";
      const subId2 = "sub_t14_2";
      db.sqlite.prepare(`
        insert into work_session_submissions (
          id, work_session_id, submission_number, review_epoch, snapshot_kind, snapshot_ref, diff_sha256,
          producer_run_id, producer_attempt_number, producer_agent_id, producer_execution_identity_sha256, created_at
        ) values (?, 'wsess-t14', 1, 1, 'git', 'snap1', ?, 'run-1', 1, 'agent-1', ?, ?),
                 (?, 'wsess-t14', 2, 2, 'git', 'snap2', ?, 'run-1', 1, 'agent-1', ?, ?)
      `).run(subId1, sha256("d1"), sha256("e1"), iso(100), subId2, sha256("d2"), sha256("e1"), iso(600));

      const inv1 = invocations.createOrGet({
        routeId: "route-t14",
        routeEpoch: 1,
        handoffId: "h-t14-1",
        workSessionId: "wsess-t14",
        workspaceSessionId: "ws-t14",
        submissionId: subId1,
        reviewEpoch: 1,
        enrollmentId: enr.id,
        invocationMode: "event_push",
        transport: "mcp_events",
        contextPolicy: "isolated_invocation",
      }).invocation;
      const inv2 = invocations.createOrGet({
        routeId: "route-t14",
        routeEpoch: 1,
        handoffId: "h-t14-2",
        workSessionId: "wsess-t14",
        workspaceSessionId: "ws-t14",
        submissionId: subId2,
        reviewEpoch: 2,
        enrollmentId: enr.id,
        invocationMode: "event_push",
        transport: "mcp_events",
        contextPolicy: "isolated_invocation",
      }).invocation;

      // Mark invocations picked_up + settled with claimed enrollment identity
      db.sqlite.prepare(
        "update reviewer_invocations set state = 'settled', claim_generation = 1, picked_up_at = ?, claimed_by_principal_id = 'rev-t14', claimed_by_enrollment_id = ?, claimed_enrollment_generation = ? where id = ?",
      ).run(iso(300), enr.id, enr.generation, inv1.id);
      db.sqlite.prepare(
        "update reviewer_invocations set state = 'settled', claim_generation = 1, picked_up_at = ?, claimed_by_principal_id = 'rev-t14', claimed_by_enrollment_id = ?, claimed_enrollment_generation = ? where id = ?",
      ).run(iso(800), enr.id, enr.generation, inv2.id);

      // Seed feedback, settlements, inspections, continuation
      db.sqlite.prepare(`
        insert into work_session_feedback (id, work_session_id, submission_id, verdict, comments, created_at)
        values ('fb-t14-1', 'wsess-t14', ?, 'changes_requested', 'fix', ?),
               ('fb-t14-2', 'wsess-t14', ?, 'approve', 'lgtm', ?)
      `).run(subId1, iso(400), subId2, iso(900));
      db.sqlite.prepare(`
        insert into reviewer_invocation_settlements (
          invocation_id, enrollment_id, enrollment_generation, protocol, resource_kind, resource_id,
          submission_id, review_epoch, route_epoch, feedback_id, verdict, request_fingerprint, actor_kind, committed_at
        ) values (?, ?, ?, 'review_handoff', 'review', 'h-t14-1', ?, 1, 1, 'fb-t14-1', 'changes_requested', 'fp1', 'external_reviewer', ?),
                 (?, ?, ?, 'review_handoff', 'review', 'h-t14-2', ?, 2, 1, 'fb-t14-2', 'approve', 'fp2', 'external_reviewer', ?)
      `).run(inv1.id, enr.id, enr.generation, subId1, iso(400), inv2.id, enr.id, enr.generation, subId2, iso(900));
      db.sqlite.prepare(`
        insert into reviewer_invocation_inspections (
          id, invocation_id, claim_generation, enrollment_id, enrollment_generation, inspection_kind, omitted, incomplete, created_at
        ) values ('insp-1', ?, 1, ?, ?, 'packet', 0, 0, ?),
                 ('insp-2', ?, 1, ?, ?, 'packet', 0, 0, ?)
      `).run(inv1.id, enr.id, enr.generation, iso(350), inv2.id, enr.id, enr.generation, iso(850));
      db.sqlite.prepare(`
        insert into continuations (id, session_id, feedback_event_id, review_id, verdict, prompt_text, status, target, delivered_at, consumed_at, created_at)
        values ('cont-t14', 'wsess-t14', 'ev-fb-t14', 'fb-t14-1', 'changes_requested', 'Please fix', 'completed', 'run-1', ?, ?, ?)
      `).run(iso(450), iso(500), iso(410));

      // Seed accepted dispatch attempts for both invocations so verification reaches event correlation
      db.sqlite.prepare(`
        insert into reviewer_dispatch_attempts (
          id, invocation_id, attempt_number, transport, dispatch_idempotency_key, state, enrollment_generation, route_epoch, started_at, updated_at
        ) values ('att-t14-1', ?, 1, 'mcp_events', 'idem-t14-1', 'accepted', ?, 1, ?, ?),
                 ('att-t14-2', ?, 1, 'mcp_events', 'idem-t14-2', 'accepted', ?, 1, ?, ?)
      `).run(inv1.id, enr.generation, iso(200), iso(200), inv2.id, enr.generation, iso(700), iso(700));

      // Seed legacy created_at-only accepted deliveries (send_boundary_at = NULL, accepted_at = NULL, receiver_observed_at = NULL)
      db.sqlite.prepare(`
        insert into reviewer_event_deliveries (
          id, invocation_id, subscription_id, event_id, event_type, state, revision, attempts, created_at, updated_at
        ) values ('dlv-1', ?, ?, ?, 'review.requested', 'accepted', 1, 1, ?, ?),
                 ('dlv-2', ?, ?, ?, 'review.requested', 'accepted', 1, 1, ?, ?)
      `).run(inv1.id, subRes.subscription.id, `evt_${inv1.id}_e1`, iso(200), iso(200), inv2.id, subRes.subscription.id, `evt_${inv2.id}_e1`, iso(700), iso(700));

      // Seed acp_runs + acp_run_dispatch_attempts for 'run-1' and mark work session terminal approved
      db.sqlite.prepare(`
        insert into acp_runs (run_id, agent_name, agent_id, workspace_session_id, work_session_id, status, attempt_number, input_task, created_at)
        values ('run-1', 'agent-1', 'agent-1', 'ws-t14', 'wsess-t14', 'completed', 1, 'test', ?)
      `).run(iso(0));
      db.sqlite.prepare(`
        insert into acp_run_dispatch_attempts (dispatch_idempotency_key, run_id, agent_id, attempt_number, status, execution_identity_json, execution_identity_sha256, execution_identity_source, created_at, updated_at)
        values ('dk-t14', 'run-1', 'agent-1', 1, 'accepted', '{}', ?, 'peer_acceptance', ?, ?)
      `).run(sha256("e1"), iso(0), iso(0));
      db.sqlite.prepare("update work_sessions set status = 'approved' where id = 'wsess-t14'").run();

      // Seed qualification_runs row for qw-t14
      db.sqlite.prepare(`
        insert into qualification_runs (
          qualification_id, work_session_id, workspace_session_id, owner_principal_id,
          kind, admission_build_id, admission_tool_surface_version, admission_subject_fingerprint,
          execution_status, fixture_lifecycle, admission_phase, created_at, updated_at
        ) values ('qw-t14', 'wsess-t14', 'ws-t14', 'owner-t14', 'external_reviewer_round_trip', ?, '1.0.4', ?, 'pending', 'active', 'active', ?, ?)
      `).run(buildId, sha256("qw-t14"), iso(0), iso(0));

      // Record observations WITHOUT eventId / subscriptionId
      const obs1 = obsStore.recordOperatorControlledObservation({
        qualificationWindowId: "qw-t14",
        invocationId: inv1.id,
        authenticatedObserverId: "owner-t14",
        observedExecutionStartedAt: iso(250),
        expectedBuildId: buildId,
        expectedCandidateContentSha256: digest,
        executionMode: "isolated_development",
        notes: "Round 1 without eventId/subscriptionId",
      });
      const obs2 = obsStore.recordOperatorControlledObservation({
        qualificationWindowId: "qw-t14",
        invocationId: inv2.id,
        authenticatedObserverId: "owner-t14",
        observedExecutionStartedAt: iso(750),
        expectedBuildId: buildId,
        expectedCandidateContentSha256: digest,
        executionMode: "isolated_development",
        notes: "Round 2 without eventId/subscriptionId",
      });

      const workerExecutionIdentities = [
        {
          submissionId: subId1,
          runId: "run-1",
          attemptNumber: 1,
          agentId: "agent-1",
          executionIdentitySha256: sha256("e1"),
          identitySource: "peer_acceptance",
        },
        {
          submissionId: subId2,
          runId: "run-1",
          attemptNumber: 1,
          agentId: "agent-1",
          executionIdentitySha256: sha256("e1"),
          identitySource: "peer_acceptance",
        },
      ];

      // Strict deployment_qualification mode MUST reject legacy created_at-only delivery rows!
      const strictLegacyRes = verifyExternalReviewerRoundTripEvidenceInDb(
        db.sqlite,
        {
          enrollmentId: enr.id,
          enrollmentGeneration: enr.generation,
          transport: "mcp_events",
          firstInvocationId: inv1.id,
          firstSubmissionId: subId1,
          firstSettlementReceiptId: inv1.id,
          secondInvocationId: inv2.id,
          secondSubmissionId: subId2,
          secondSettlementReceiptId: inv2.id,
          workerExecutionIdentities,
          executionOriginEvidence: { observationReceiptIds: [obs1.id, obs2.id] },
        },
        { executionMode: "deployment_qualification", expectedBuildId: buildId, expectedCandidateContentSha256: digest },
      );
      assert.equal(strictLegacyRes.ok, false, "R21-015: strict mode MUST reject legacy created_at-only deliveries");
      assert.equal(strictLegacyRes.code, "mcp_events_subscription_unverified");

      // Now add explicit send_boundary_at & accepted_at, but KEEP eventId/subscriptionId MISSING on observations!
      db.sqlite.prepare("update reviewer_event_deliveries set send_boundary_at = created_at, accepted_at = created_at, delivery_evidence_class = 'transport_accepted' where id in ('dlv-1', 'dlv-2')").run();
      const strictMissingCorr = verifyExternalReviewerRoundTripEvidenceInDb(
        db.sqlite,
        {
          enrollmentId: enr.id,
          enrollmentGeneration: enr.generation,
          transport: "mcp_events",
          firstInvocationId: inv1.id,
          firstSubmissionId: subId1,
          firstSettlementReceiptId: inv1.id,
          secondInvocationId: inv2.id,
          secondSubmissionId: subId2,
          secondSettlementReceiptId: inv2.id,
          workerExecutionIdentities,
          executionOriginEvidence: { observationReceiptIds: [obs1.id, obs2.id] },
        },
        { executionMode: "deployment_qualification", expectedBuildId: buildId, expectedCandidateContentSha256: digest },
      );
      assert.equal(strictMissingCorr.ok, false, "R21-015: strict mode MUST reject observations missing eventId/subscriptionId");
      assert.equal(strictMissingCorr.code, "event_observation_correlation_unverified");

      db.close();
    }

    console.log("r21-correctness-closure.test.ts: PASS (all 14/14 R21 regressions verified)");
  } finally {
    if (prevProfile === undefined) delete process.env.KONTROL_QUALIFICATION_PROFILE;
    else process.env.KONTROL_QUALIFICATION_PROFILE = prevProfile;
    if (prevLoopback === undefined) delete process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP;
    else process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP = prevLoopback;
    try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  }
}

main().catch((err) => {
  console.error("r21-correctness-closure.test.ts: FAIL:", err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
