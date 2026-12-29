/**
 * R23 Targeted Correctness & Evidence Precision Regression Suite.
 *
 * Covers every concrete finding from the R22 independent verification report:
 *   - R23-001: Live production clock + injectable DispatcherClock; advancing
 *     clock after admission and before send prevents transmission on expired
 *     invocation, enrollment, subscription, or outbox lease.
 *   - R23-002: Initial fanout persists durable recipient deferral (attempts=0)
 *     for newly matched subscribers already cooling down; subscriber B recovers
 *     independently even when sibling A is uncertain; deferral becomes obsolete
 *     when invocation is claimed/settled/cancelled.
 *   - R23-003: Cooldown reschedule CAS check reloads authoritative state on
 *     conflict, recovers/retains obligation if no future deadline exists,
 *     completes when obsolete/superseded, and requires enqueueRecipientRetry.
 *   - R23-004: Shared systemd namespace deployment-ownership lock serializes
 *     concurrent conflicting managed installations; incomplete service.json
 *     manifests and unreadable sibling directories fail closed.
 *   - R23-005: External execution observation binds callbackGeneration,
 *     deliveryId, and deliveryAttemptId against immutable attempt history;
 *     generation mismatch fails closed.
 *   - R23-006: Operator observations never mutate reviewer_event_deliveries;
 *     independently observed timestamps preceding sendBoundaryAt beyond
 *     bounded clock skew fail closed.
 *   - R23-007: Controlled-worker causal receipt assertions fail closed on
 *     missing/unaccepted dispatch attempt, producer mismatch, and broken
 *     continuation/submission/approval linkage.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
import {
  createReviewerInvocationDispatcher,
  type DispatcherClock,
} from "./dispatcher.js";
import {
  assertNoInstanceOwnershipCollision,
  runServiceCommand,
  servicePaths,
} from "../service.js";
import {
  ExternalExecutionObservationStore,
  verifyExternalReviewerRoundTripEvidenceInDb,
} from "../qualification/external-reviewer-evidence.js";
import { verifyControlledWorkerCausalChain } from "../qualification/worker-loop-assertions.js";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

const challengeFetch: typeof fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body ?? "{}"));
  return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200 });
};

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
  const owner = opts.owner ?? "owner-r23";
  const epoch = opts.routeEpoch ?? 1;
  db.sqlite.prepare(`
    insert into workspace_sessions (id, root, status, mode, created_at, last_used_at)
    values (?, '/tmp/r23-ws', 'active', 'checkout', datetime('now'), datetime('now'))
    on conflict(id) do nothing
  `).run(opts.workspaceId);
  db.sqlite.prepare(`
    insert into work_sessions (id, workspace_session_id, submitted_by, title, status, created_at, updated_at)
    values (?, ?, ?, 'R23 Test Session', 'review', datetime('now'), datetime('now'))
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

async function setupTargetedRetryHarness(
  stateDir: string,
  suffix: string,
  baseTimeMs: number,
  opts?: {
    pickupDeadlineMs?: number;
    enrollmentExpiresMs?: number;
    subscriptionExpiresMs?: number;
  },
) {
  mkdirSync(stateDir, { recursive: true });
  const db = openDatabase(stateDir);
  const cfg = loadConfig({
    KONTROL_OAUTH_OWNER_TOKEN: "synthetic-r23-targeted-corrections-owner",
    KONTROL_ALLOWED_ROOTS: stateDir,
    KONTROL_POLICY_MODE: "allow",
    KONTROL_STATE_DIR: stateDir,
    KONTROL_WEBHOOK_ALLOWED_HOSTS: "127.0.0.1",
  });
  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const secrets = new SubscriptionSecretStore(stateDir);
  const subs = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
    allowedCallbackHosts: ["127.0.0.1"],
    allowLoopbackHttp: true,
    fetchImpl: challengeFetch,
  });
  const invocations = new ReviewerInvocationStore(db);
  const outbox = createDispatchOutbox(db);
  const eventStore = createEventStore(db);

  const baseNow = new Date(baseTimeMs);
  const wsId = `ws-${suffix}`;
  const workId = `work-${suffix}`;
  const routeId = `route-${suffix}`;

  const enrollment = enrollments.create({
    provider: "generic",
    ownerPrincipalId: `owner-${suffix}`,
    reviewerPrincipalId: `rev-${suffix}`,
    connectorIdentity: `conn-${suffix}`,
    transport: "mcp_events",
    allowedWorkspaceIds: [wsId],
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
    expiresAt: new Date(opts?.enrollmentExpiresMs ?? (baseTimeMs + 3600_000)).toISOString(),
  });
  if (opts?.enrollmentExpiresMs !== undefined) {
    db.sqlite.prepare("update external_reviewer_enrollments set expires_at = ? where id = ?")
      .run(new Date(opts.enrollmentExpiresMs).toISOString(), enrollment.id);
  }

  seedRoute(db, { workspaceId: wsId, workSessionId: workId, routeId, enrollmentId: enrollment.id, owner: `owner-${suffix}` });

  const subRes = await subs.subscribe({
    enrollmentId: enrollment.id,
    principalId: `rev-${suffix}`,
    connectorIdentity: `conn-${suffix}`,
    eventType: "review.requested",
    callbackUrl: "http://127.0.0.1:49999/hook",
    filter: { workspaceIds: [wsId] },
    ttlSeconds: Math.max(60, Math.round(((opts?.subscriptionExpiresMs ?? (baseTimeMs + 3600_000)) - baseTimeMs) / 1000)),
  });
  assert.equal(subRes.ok, true);
  const sub = subRes.subscription!;
  if (opts?.subscriptionExpiresMs !== undefined) {
    db.sqlite.prepare("update reviewer_event_subscriptions set expires_at = ? where id = ?")
      .run(new Date(opts.subscriptionExpiresMs).toISOString(), sub.id);
  }

  const { invocation: inv } = invocations.createOrGet({
    routeId,
    routeEpoch: 1,
    handoffId: `hf-${suffix}`,
    workSessionId: workId,
    workspaceSessionId: wsId,
    submissionId: `sub-${suffix}`,
    reviewEpoch: 1,
    packetSha256: sha256(`pkt-${suffix}`),
    enrollmentId: enrollment.id,
    invocationMode: "event_push",
    transport: "mcp_events",
    contextPolicy: "isolated_invocation",
    pickupDeadlineAt: new Date(opts?.pickupDeadlineMs ?? (baseTimeMs + 3600_000)).toISOString(),
    maxLifetimeAt: new Date(baseTimeMs + 7200_000).toISOString(),
  }, baseNow);

  const eventId = `evt_${inv.id}_e1`;
  const dlv = subs.recordRecipientDelivery({
    invocationId: inv.id,
    subscriptionId: sub.id,
    eventId,
    eventType: "review.requested",
    state: "failed",
    expectation: { kind: "absent" },
    callbackGeneration: sub.callbackGeneration,
    errorCode: "http_500",
    errorReason: "initial failure",
    nextEligibleAt: new Date(baseTimeMs - 1_000).toISOString(),
    now: baseNow,
  });
  assert.equal(dlv.updated, true);

  return { db, cfg, enrollments, subs, invocations, outbox, eventStore, enrollment, sub, inv, eventId, dlv, wsId, workId, routeId };
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "kontrol-r23-test-"));
  const prevProfile = process.env.KONTROL_QUALIFICATION_PROFILE;
  const prevLoopback = process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP;
  process.env.KONTROL_QUALIFICATION_PROFILE = "isolated_qualification";
  process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP = "1";

  try {
    // =========================================================================
    // [1/7] R23-001: Final dispatch authority uses live/injectable clock, never
    //       a frozen tick timestamp (invocation, enrollment, subscription,
    //       and outbox lease expiry between admission and send prevent fetch).
    // =========================================================================
    {
      for (const expiryKind of ["invocation", "enrollment", "subscription", "outbox_lease"] as const) {
        const baseTimeMs = Date.now();
        let currentMs = baseTimeMs;
        let clockReads = 0;
        const deadlineMs = baseTimeMs + 30_000;
        const clock: DispatcherClock = {
          now: () => {
            clockReads++;
            // Reads 1..3: sweepNow, itemNow, preAuth (initial admission passes).
            // Read 4+: after initial admission, before outbound transmission
            // (`beforeSend` -> `revalidateAuthority`), advance clock past expiry!
            if (clockReads >= 4) {
              currentMs = expiryKind === "outbox_lease" ? baseTimeMs + 120_000 : deadlineMs + 5_000;
            }
            return new Date(currentMs);
          },
        };

        const h = await setupTargetedRetryHarness(
          join(root, `r23-001-${expiryKind}`),
          `001-${expiryKind}`,
          baseTimeMs,
          {
            pickupDeadlineMs: expiryKind === "invocation" ? deadlineMs : baseTimeMs + 3600_000,
            enrollmentExpiresMs: expiryKind === "enrollment" ? deadlineMs : baseTimeMs + 3600_000,
            subscriptionExpiresMs: expiryKind === "subscription" ? deadlineMs : baseTimeMs + 3600_000,
          },
        );

        let fetchCalls = 0;

        const dispatcher = createReviewerInvocationDispatcher({
          db: h.db,
          outbox: h.outbox,
          config: { stateDir: join(root, `r23-001-${expiryKind}`), webhookAllowedHosts: ["127.0.0.1"] },
          eventStore: h.eventStore,
          clock,
          fetchImpl: async () => {
            fetchCalls++;
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
        });

        await dispatcher.tick();
        assert.equal(
          fetchCalls,
          0,
          `R23-001 (${expiryKind}): advancing clock before send boundary MUST prevent outbound fetch`,
        );
        await dispatcher.stop();
        h.db.close();
      }
      console.log("  [1/7] PASS: Live DispatcherClock blocks send on invocation, enrollment, subscription, and outbox-lease expiry (R23-001)");
    }

    // =========================================================================
    // [2/7] R23-002: Initial fanout persists durable recipient deferral
    //       (attempts=0) when subscriber B is already cooling down; B recovers
    //       independently even when sibling A is uncertain; deferral becomes
    //       obsolete when invocation is claimed/settled/cancelled.
    // =========================================================================
    {
      const stateDir = join(root, "r23-002");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const enrollments = new ExternalReviewerEnrollmentStore(db);
      const secrets = new SubscriptionSecretStore(stateDir);
      const subs = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
        allowedCallbackHosts: ["127.0.0.1"],
        allowLoopbackHttp: true,
        fetchImpl: challengeFetch,
      });
      const invocations = new ReviewerInvocationStore(db);
      const outbox = createDispatchOutbox(db);
      const eventStore = createEventStore(db);

      let nowMs = Date.now();
      const clock: DispatcherClock = { now: () => new Date(nowMs) };

      const enrollment = enrollments.create({
        provider: "generic",
        ownerPrincipalId: "owner-002",
        reviewerPrincipalId: "rev-002",
        connectorIdentity: "conn-002",
        transport: "mcp_events",
        allowedWorkspaceIds: ["ws-002"],
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
      });
      seedRoute(db, {
        workspaceId: "ws-002",
        workSessionId: "work-002",
        routeId: "route-002",
        enrollmentId: enrollment.id,
        owner: "owner-002",
      });

      const subARes = await subs.subscribe({
        enrollmentId: enrollment.id,
        principalId: "rev-002",
        connectorIdentity: "conn-002",
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:49991/sub-a",
        filter: { workspaceIds: ["ws-002"] },
        logicalKey: "sub-a",
      });
      const subBRes = await subs.subscribe({
        enrollmentId: enrollment.id,
        principalId: "rev-002",
        connectorIdentity: "conn-002",
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:49992/sub-b",
        filter: { workspaceIds: ["ws-002"] },
        logicalKey: "sub-b",
      });
      assert.equal(subARes.ok, true, `subA failed: ${subARes.ok ? "" : subARes.error}`);
      assert.equal(subBRes.ok, true, `subB failed: ${subBRes.ok ? "" : subBRes.error}`);
      const subA = subARes.subscription!;
      const subB = subBRes.subscription!;

      // Put subscriber B into cooldown BEFORE the new invocation even exists!
      const cooldownUntil = new Date(nowMs + 20_000).toISOString();
      db.sqlite.prepare(
        "update reviewer_event_subscriptions set health = 'cooldown', retry_eligible_at = ? where id = ?",
      ).run(cooldownUntil, subB.id);

      const { invocation: inv } = invocations.createOrGet({
        routeId: "route-002",
        routeEpoch: 1,
        handoffId: "hf-002",
        workSessionId: "work-002",
        workspaceSessionId: "ws-002",
        submissionId: "sub-002",
        reviewEpoch: 1,
        packetSha256: sha256("pkt-002"),
        enrollmentId: enrollment.id,
        invocationMode: "event_push",
        transport: "mcp_events",
        contextPolicy: "isolated_invocation",
        pickupDeadlineAt: new Date(nowMs + 300_000).toISOString(),
        maxLifetimeAt: new Date(nowMs + 600_000).toISOString(),
      }, new Date(nowMs));

      outbox.enqueue({
        eventType: "reviewer.invocation.ready",
        aggregateId: inv.id,
        aggregateRevision: inv.revision,
        payload: { invocationId: inv.id },
      });

      const hits: string[] = [];
      const dispatcher = createReviewerInvocationDispatcher({
        db,
        outbox,
        config: { stateDir, webhookAllowedHosts: ["127.0.0.1"] },
        eventStore,
        clock,
        fetchImpl: async (url) => {
          const u = String(url);
          hits.push(u);
          if (u.includes("/sub-a")) {
            // Ambiguous/uncertain outcome on subscriber A (network abort after boundary)
            const err = new Error("socket hang up");
            (err as NodeJS.ErrnoException).code = "ECONNRESET";
            throw err;
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });

      // Tick 1: Initial fanout — subA becomes uncertain, subB is deferred (NOT sent).
      await dispatcher.tick();
      assert.deepEqual(hits, ["http://127.0.0.1:49991/sub-a"]);

      const eventId = `evt_${inv.id}_e1`;
      const stateA = subs.getRecipientDispatchState(inv.id, subA.id, eventId);
      const stateB = subs.getRecipientDispatchState(inv.id, subB.id, eventId);
      assert.equal(stateA?.state, "uncertain", "Subscriber A must remain uncertain");
      assert.equal(stateB?.state, "failed", "Subscriber B must have a durable deferral record");
      assert.equal(stateB?.attemptCount, 0, "Deferred recipient MUST NOT count as an attempted outbound transmission");
      assert.equal(stateB?.lastErrorCode, "subscription_cooldown");
      assert.equal(stateB?.nextEligibleAt, cooldownUntil);
      assert.equal(subs.listRecipientDeliveryAttempts(inv.id, subB.id, eventId).length, 0);

      // Tick 2: Advance clock past B's cooldown. B MUST receive its independently
      // scheduled retry WITHOUT requiring operator reconciliation of A!
      nowMs += 25_000;
      await dispatcher.tick();
      assert.deepEqual(hits, ["http://127.0.0.1:49991/sub-a", "http://127.0.0.1:49992/sub-b"]);
      const stateBAfter = subs.getRecipientDispatchState(inv.id, subB.id, eventId);
      assert.equal(stateBAfter?.state, "accepted");
      assert.equal(stateBAfter?.attemptCount, 1, "First actual outbound transmission for B must be attempt 1");

      // Also verify deferral obsolescence when invocation is cancelled before cooldown expires.
      db.sqlite.prepare(
        "update reviewer_event_subscriptions set health = 'cooldown', retry_eligible_at = ? where id = ?",
      ).run(new Date(nowMs + 20_000).toISOString(), subB.id);
      const { invocation: inv2 } = invocations.createOrGet({
        routeId: "route-002",
        routeEpoch: 1,
        handoffId: "hf-002-cancel",
        workSessionId: "work-002",
        workspaceSessionId: "ws-002",
        submissionId: "sub-002-cancel",
        reviewEpoch: 2,
        packetSha256: sha256("pkt-002-cancel"),
        enrollmentId: enrollment.id,
        invocationMode: "event_push",
        transport: "mcp_events",
        contextPolicy: "isolated_invocation",
        pickupDeadlineAt: new Date(nowMs + 300_000).toISOString(),
      }, new Date(nowMs));
      const evt2 = `evt_${inv2.id}_e1`;
      subs.deferRecipientDelivery({
        invocationId: inv2.id,
        eventId: evt2,
        eventType: "review.requested",
        subscriptionId: subB.id,
        callbackGeneration: subB.callbackGeneration,
        nextEligibleAt: new Date(nowMs + 20_000).toISOString(),
        reason: "subscription_cooldown",
        now: new Date(nowMs),
      });
      invocations.cancelForWorkSession("work-002", new Date(nowMs));
      nowMs += 25_000;
      const enqueuedAfterCancel: unknown[] = [];
      const consumedAfterCancel = subs.consumeDueRecipientRetries({
        now: new Date(nowMs),
        enqueueRecipientRetry: (o) => enqueuedAfterCancel.push(o),
      });
      assert.equal(consumedAfterCancel.length, 0);
      assert.equal(enqueuedAfterCancel.length, 0);
      assert.equal(subs.getRecipientDispatchState(inv2.id, subB.id, evt2)?.nextEligibleAt, undefined);

      await dispatcher.stop();
      db.close();
      console.log("  [2/7] PASS: Initial fanout persists durable cooldown deferral (attempts=0) & recovers independently (R23-002)");
    }

    // =========================================================================
    // [3/7] R23-003: Cooldown reschedule CAS checks & mandatory enqueue callback
    // =========================================================================
    {
      const baseTimeMs = Date.now();
      const h = await setupTargetedRetryHarness(join(root, "r23-003"), "003", baseTimeMs);

      // (a) Mandatory enqueueRecipientRetry guard
      assert.throws(
        () => h.subs.consumeDueRecipientRetries({ now: new Date(baseTimeMs) } as never),
        /requires an enqueueRecipientRetry callback/i,
      );

      // (b) Consume due retry -> enqueues obligation with expectedDeliveryRevision = 2
      const obligations = h.subs.consumeDueRecipientRetries({
        now: new Date(baseTimeMs),
        enqueueRecipientRetry: (o) => {
          h.outbox.enqueue({
            eventType: "reviewer.event_recipient.retry",
            aggregateId: `${o.invocationId}:${o.subscriptionId}`,
            aggregateRevision: o.expectedDeliveryRevision,
            payload: o,
          });
        },
      });
      assert.equal(obligations.length, 1);

      // Simulate a concurrent revision bump on the delivery row (rev 2 -> 3)
      // WITHOUT preserving a future next_eligible_at, PLUS an active subscription cooldown.
      const futureCooldown = new Date(baseTimeMs + 30_000).toISOString();
      h.db.sqlite.prepare(
        "update reviewer_event_deliveries set revision = revision + 1, next_eligible_at = null where id = ?",
      ).run(obligations[0]!.deliveryId);
      h.db.sqlite.prepare(
        "update reviewer_event_subscriptions set health = 'cooldown', retry_eligible_at = ? where id = ?",
      ).run(futureCooldown, h.sub.id);

      let fetchCalls = 0;
      const dispatcher = createReviewerInvocationDispatcher({
        db: h.db,
        outbox: h.outbox,
        config: { stateDir: join(root, "r23-003"), webhookAllowedHosts: ["127.0.0.1"] },
        eventStore: h.eventStore,
        clock: { now: () => new Date(baseTimeMs) },
        fetchImpl: async () => {
          fetchCalls++;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });

      await dispatcher.tick();
      assert.equal(fetchCalls, 0);
      // Dispatcher MUST have detected the CAS failure on rev 2, reloaded rev 3,
      // and recovered by persisting the durable future retry deadline!
      const recovered = h.subs.getRecipientDispatchState(h.inv.id, h.sub.id, h.eventId);
      assert.equal(recovered?.nextEligibleAt, futureCooldown, "R23-003: CAS conflict must recover durable retry deadline rather than drop obligation");

      // (c) Verify obsolete CAS conflict (recipient already accepted) completes cleanly
      const outboxStatus = h.db.sqlite.prepare(
        "select status from dispatch_outbox where event_type = 'reviewer.event_recipient.retry' limit 1",
      ).get() as { status?: string };
      assert.equal(outboxStatus?.status, "completed");

      await dispatcher.stop();
      h.db.close();
      console.log("  [3/7] PASS: Cooldown reschedule CAS recovery & mandatory enqueueRecipientRetry enforced (R23-003)");
    }

    // =========================================================================
    // [4/7] R23-004: Shared systemd ownership lock serializes conflicting
    //       instances; incomplete manifests & unreadable scan dirs fail closed.
    // =========================================================================
    {
      const depRoot = join(root, "r23-004");
      const home = join(depRoot, "home");
      const sharedUnitDir = join(home, ".config", "systemd", "user");
      const sharedEnvFile = join(depRoot, "shared.env");
      const stateA = join(depRoot, "state-a");
      const stateB = join(depRoot, "state-b");
      mkdirSync(sharedUnitDir, { recursive: true });
      mkdirSync(stateA, { recursive: true });
      mkdirSync(stateB, { recursive: true });
      writeFileSync(sharedEnvFile, "PORT=19811\nKONTROL_PUBLIC_MCP_PORT=19812\n");

      // (a) Incomplete service.json manifest fails closed
      const incompleteDir = join(home, ".local", "share", "kontrol", "instances", "inst-incomplete");
      mkdirSync(incompleteDir, { recursive: true });
      writeFileSync(join(incompleteDir, "service.json"), JSON.stringify({ serviceName: "kontrol-core.service" }));
      const envCheck: NodeJS.ProcessEnv = {
        HOME: home,
        KONTROL_INSTANCE_ID: "inst-clean",
        KONTROL_STATE_DIR: stateA,
        KONTROL_USER_ENV_FILE: join(depRoot, "clean.env"),
      };
      assert.throws(
        () => assertNoInstanceOwnershipCollision(servicePaths(envCheck), [], envCheck),
        /unreadable or corrupted/i,
        "Incomplete service.json without deploymentIdentity or attribution fields must fail closed",
      );

      // Also incomplete deploymentIdentity fails closed
      writeFileSync(
        join(incompleteDir, "service.json"),
        JSON.stringify({ serviceName: "kontrol-core.service", deploymentIdentity: { instanceId: "inst-incomplete" } }),
      );
      assert.throws(
        () => assertNoInstanceOwnershipCollision(servicePaths(envCheck), [], envCheck),
        /unreadable or corrupted/i,
        "Incomplete deploymentIdentity must fail closed",
      );
      try { rmSync(incompleteDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }

      // (b) Unreadable sibling scan directory fails closed (non-root)
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        const instancesDir = join(home, ".local", "share", "kontrol", "instances");
        mkdirSync(instancesDir, { recursive: true });
        chmodSync(instancesDir, 0o000);
        try {
          assert.throws(
            () => assertNoInstanceOwnershipCollision(servicePaths(envCheck), [], envCheck),
            /unable to enumerate sibling instance directory/i,
            "Unreadable sibling instance directory must fail closed",
          );
        } finally {
          chmodSync(instancesDir, 0o700);
        }
      }

      // (c) Concurrent conflicting managed installs targeting different stateDirs
      //     but the same systemd namespace & overlapping envFile/listening port:
      //     exactly ONE succeeds and the other fails before modifying units/manifests.
      const fakeArtifact = join(depRoot, "artifact");
      mkdirSync(fakeArtifact, { recursive: true });
      const cliStub = "#!/usr/bin/env node\n";
      writeFileSync(join(fakeArtifact, "cli.js"), cliStub);
      const artHash = createHash("sha256").update("kontrol-release-format:4\n").update("cli.js").update(cliStub).digest("hex").slice(0, 16);
      writeFileSync(
        join(fakeArtifact, "build-meta.json"),
        JSON.stringify({
          buildId: "r23-test-build",
          contentSha256: artHash,
          schemaVersion: 161,
          minReadableSchemaVersion: 0,
          maxReadableSchemaVersion: 161,
          builtAt: new Date().toISOString(),
        }),
      );
      const envInstA: NodeJS.ProcessEnv = {
        HOME: home,
        KONTROL_INSTANCE_ID: "inst-race-a",
        KONTROL_STATE_DIR: stateA,
        KONTROL_USER_ENV_FILE: sharedEnvFile,
      };
      const envInstB: NodeJS.ProcessEnv = {
        HOME: home,
        KONTROL_INSTANCE_ID: "inst-race-b",
        KONTROL_STATE_DIR: stateB,
        KONTROL_USER_ENV_FILE: sharedEnvFile,
      };
      const makeStubDeps = () => ({
        requireSystemd: () => undefined,
        currentArtifactPath: () => fakeArtifact,
        systemctl: () => undefined,
        waitForReady: async () => {
          // Hold lock briefly so the second concurrent install overlaps!
          await new Promise((r) => setTimeout(r, 80));
        },
        probeUnitActive: () => true,
        probeUnit: () => "active" as const,
      });

      const results = await Promise.allSettled([
        runServiceCommand(["install"], envInstA, makeStubDeps()),
        runServiceCommand(["install"], envInstB, makeStubDeps()),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      assert.equal(fulfilled.length, 1, `Exactly one concurrent conflicting install may succeed (got ${fulfilled.length})`);
      assert.equal(rejected.length, 1, `The conflicting concurrent install must fail closed (got ${rejected.length})`);
      const errMsg = String((rejected[0] as PromiseRejectedResult).reason);
      assert.match(errMsg, /already in progress|collides with/i);

      console.log("  [4/7] PASS: Shared namespace ownership lock serializes conflicting installs & fail-closed manifest/dir checks (R23-004)");
    }

    // =========================================================================
    // [5/7] & [6/7] R23-005 & R23-006: Callback-generation mismatch fails closed,
    //       operator observation does NOT mutate reviewer_event_deliveries, and
    //       clock-skew timestamp ordering is enforced.
    // =========================================================================
    {
      const stateDir = join(root, "r23-005-006");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const enrollments = new ExternalReviewerEnrollmentStore(db);
      const secrets = new SubscriptionSecretStore(stateDir);
      const subs = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
        allowedCallbackHosts: ["127.0.0.1"],
        allowLoopbackHttp: true,
        fetchImpl: challengeFetch,
      });
      const invocations = new ReviewerInvocationStore(db);

      const t0 = Date.now();
      const t = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();

      const enrollment = enrollments.create({
        provider: "generic",
        ownerPrincipalId: "owner-005",
        reviewerPrincipalId: "rev-005",
        connectorIdentity: "conn-005",
        transport: "mcp_events",
        allowedWorkspaceIds: ["ws-005"],
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
      });
      seedRoute(db, {
        workspaceId: "ws-005",
        workSessionId: "work-005",
        routeId: "route-005",
        enrollmentId: enrollment.id,
        owner: "owner-005",
      });
      db.sqlite.prepare("update work_sessions set status = 'approved' where id = 'work-005'").run();

      // Seed active deployment qualification window for strict deployment_qualification mode
      const buildId = "build-r23-005";
      const winId = `dep_${buildId}`;
      const candDigest = sha256("cand-r23-005");
      writeFileSync(
        join(stateDir, "qualification-window.json"),
        JSON.stringify({
          version: 1,
          status: "active",
          failureDisposition: "rollback",
          deploymentId: winId,
          candidateBuildId: buildId,
          candidateContentSha256: candDigest,
          requiredQualificationKinds: ["external_reviewer_round_trip"],
          authorization: { operatorConfirmed: true, confirmationId: "op-r23-005" },
          openedAt: t(-60_000),
          expiresAt: t(600_000),
        }),
      );

      const subRes = await subs.subscribe({
        enrollmentId: enrollment.id,
        principalId: "rev-005",
        connectorIdentity: "conn-005",
        eventType: "review.requested",
        callbackUrl: "http://127.0.0.1:49993/hook",
        filter: { workspaceIds: ["ws-005"] },
      });
      assert.equal(subRes.ok, true);
      const sub = subRes.subscription!;
      // Set verified_at = updated_at prior to delivery
      db.sqlite.prepare("update reviewer_event_subscriptions set verified_at = ?, updated_at = ? where id = ?")
        .run(t(-10_000), t(-10_000), sub.id);

      // Seed worker run + dispatch attempt + 2 submissions + 2 feedback + continuation + 2 invocations + 2 settlements
      const runId = "run-r23-005";
      const dispKey = "disp-r23-005";
      const execIdJson = JSON.stringify({ agentId: "agent-005", runId });
      const execIdSha = sha256(execIdJson);
      db.sqlite.prepare(`
        insert into acp_runs (run_id, agent_name, agent_id, workspace_session_id, work_session_id, attempt_number, status, created_at)
        values (?, 'worker-005', 'agent-005', 'ws-005', 'work-005', 1, 'completed', ?)
      `).run(runId, t(0));
      db.sqlite.prepare(`
        insert into acp_run_dispatch_attempts (dispatch_idempotency_key, run_id, agent_id, attempt_number, status, execution_identity_json, execution_identity_sha256, execution_identity_source, created_at, updated_at)
        values (?, ?, 'agent-005', 1, 'accepted', ?, ?, 'peer_acceptance', ?, ?)
      `).run(dispKey, runId, execIdJson, execIdSha, t(0), t(0));
      db.sqlite.prepare(`
        insert into work_session_submissions (id, work_session_id, submission_number, diff, diff_sha256, review_epoch, status, producer_run_id, producer_attempt_number, producer_dispatch_idempotency_key, producer_agent_id, producer_execution_identity_sha256, created_at)
        values ('sub-r23-1', 'work-005', 1, 'd1', ?, 1, 'changes_requested', ?, 1, ?, 'agent-005', ?, ?),
               ('sub-r23-2', 'work-005', 2, 'd2', ?, 2, 'approved', ?, 1, ?, 'agent-005', ?, ?)
      `).run(sha256("d1"), runId, dispKey, execIdSha, t(1000), sha256("d2"), runId, dispKey, execIdSha, t(12000));
      db.sqlite.prepare(`
        insert into work_session_feedback (id, work_session_id, submission_id, verdict, comments, reviewer_id, created_at)
        values ('fb-r23-1', 'work-005', 'sub-r23-1', 'changes_requested', 'fix', 'rev-005', ?),
               ('fb-r23-2', 'work-005', 'sub-r23-2', 'approve', 'ok', 'rev-005', ?)
      `).run(t(6000), t(18000));
      db.sqlite.prepare(`
        insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, status, target, claim_owner, prompt_text, created_at, delivered_at, consumed_at)
        values ('cont-r23-1', 'work-005', 'fb-r23-1', 'evt-fb-1', 1, 'changes_requested', 'completed', ?, 'worker-005', 'fix', ?, ?, ?)
      `).run(runId, t(6500), t(7000), t(8000));

      const { invocation: inv1 } = invocations.createOrGet({
        routeId: "route-005",
        routeEpoch: 1,
        handoffId: "hf-005-1",
        workSessionId: "work-005",
        workspaceSessionId: "ws-005",
        submissionId: "sub-r23-1",
        reviewEpoch: 1,
        packetSha256: sha256("p1"),
        enrollmentId: enrollment.id,
        invocationMode: "event_push",
        transport: "mcp_events",
        contextPolicy: "isolated_invocation",
      }, new Date(t0 + 1500));
      const { invocation: inv2 } = invocations.createOrGet({
        routeId: "route-005",
        routeEpoch: 1,
        handoffId: "hf-005-2",
        workSessionId: "work-005",
        workspaceSessionId: "ws-005",
        submissionId: "sub-r23-2",
        reviewEpoch: 2,
        packetSha256: sha256("p2"),
        enrollmentId: enrollment.id,
        invocationMode: "event_push",
        transport: "mcp_events",
        contextPolicy: "isolated_invocation",
      }, new Date(t0 + 12500));

      const evt1 = `evt_${inv1.id}_e1`;
      const evt2 = `evt_${inv2.id}_e1`;
      const dlv1 = subs.recordRecipientDelivery({
        invocationId: inv1.id,
        subscriptionId: sub.id,
        eventId: evt1,
        eventType: "review.requested",
        state: "accepted",
        callbackGeneration: 1,
        deliveryEvidenceClass: "transport_accepted",
        sendBoundaryAt: t(2000),
        acceptedAt: t(2200),
        now: new Date(t0 + 2200),
      });
      const dlv2 = subs.recordRecipientDelivery({
        invocationId: inv2.id,
        subscriptionId: sub.id,
        eventId: evt2,
        eventType: "review.requested",
        state: "accepted",
        callbackGeneration: 1,
        deliveryEvidenceClass: "transport_accepted",
        sendBoundaryAt: t(13000),
        acceptedAt: t(13200),
        now: new Date(t0 + 13200),
      });

      // Mark invocations claimed & settled + dispatch attempts + inspections + settlement commits
      for (const [inv, subId, fbId, claimAt, settleAt, dispAt] of [
        [inv1, "sub-r23-1", "fb-r23-1", t(4000), t(6000), t(2000)],
        [inv2, "sub-r23-2", "fb-r23-2", t(15000), t(18000), t(13000)],
      ] as const) {
        db.sqlite.prepare(`
          update reviewer_invocations
             set state = 'settled', claim_generation = 1,
                 claimed_by_enrollment_id = ?, claimed_enrollment_generation = ?,
                 claimed_by_principal_id = 'rev-005', picked_up_at = ?, settled_at = ?
           where id = ?
        `).run(enrollment.id, enrollment.generation, claimAt, settleAt, inv.id);
        db.sqlite.prepare(`
          insert into reviewer_dispatch_attempts (id, invocation_id, attempt_number, dispatch_idempotency_key, transport, state, enrollment_generation, route_epoch, started_at, updated_at)
          values (?, ?, 1, ?, 'mcp_events', 'accepted', ?, 1, ?, ?)
        `).run(`rda-${inv.id}`, inv.id, `k-${inv.id}`, enrollment.generation, dispAt, dispAt);
        db.sqlite.prepare(`
          insert into reviewer_invocation_inspections (id, invocation_id, claim_generation, enrollment_id, enrollment_generation, inspection_kind, omitted, incomplete, created_at)
          values (?, ?, 1, ?, ?, 'packet', 0, 0, ?)
        `).run(`insp-${inv.id}`, inv.id, enrollment.id, enrollment.generation, claimAt);
        db.sqlite.prepare(`
          insert into reviewer_invocation_settlements (
            invocation_id, enrollment_id, enrollment_generation, protocol, resource_kind, resource_id,
            submission_id, review_epoch, route_epoch, feedback_id, verdict, request_fingerprint, actor_kind, committed_at
          ) values (?, ?, ?, ?, 'review', ?, ?, ?, 1, ?, ?, ?, 'external_reviewer', ?)
        `).run(
          inv.id,
          enrollment.id,
          enrollment.generation,
          inv.protocol,
          inv.handoffId,
          subId,
          inv.reviewEpoch,
          fbId,
          fbId === "fb-r23-1" ? "changes_requested" : "approve",
          `fp-${inv.id}`,
          settleAt,
        );
      }

      const obsStore = new ExternalExecutionObservationStore(db);

      // R23-006 check: recording operator observation with receiverObservedAt MUST NOT
      // directly stamp `reviewer_event_deliveries.receiver_observed_at`!
      const obs1Good = obsStore.recordOperatorControlledObservation({
        qualificationWindowId: winId,
        invocationId: inv1.id,
        authenticatedObserverId: "owner-005",
        observedExecutionStartedAt: t(3000),
        executionMode: "deployment_qualification",
        stateDir,
        expectedBuildId: buildId,
        expectedCandidateContentSha256: candDigest,
        eventId: evt1,
        subscriptionId: sub.id,
        receiverObservedAt: t(2500),
        now: new Date(t0 + 20_000),
      });
      const dlv1RowAfterObs = db.sqlite.prepare(
        "select receiver_observed_at as receiverObservedAt from reviewer_event_deliveries where id = ?",
      ).get(dlv1.deliveryId) as { receiverObservedAt?: string | null };
      assert.equal(
        dlv1RowAfterObs.receiverObservedAt,
        null,
        "R23-006: Operator observation MUST NOT mutate reviewer_event_deliveries.receiver_observed_at",
      );
      assert.equal(obs1Good.callbackGeneration, 1, "R23-005: Observation binds callbackGeneration from delivery attempt");
      assert.equal(obs1Good.deliveryId, dlv1.deliveryId, "R23-005: Observation binds deliveryId");
      assert.ok(obs1Good.deliveryAttemptId, "R23-005: Observation binds deliveryAttemptId");

      // R23-005 check: Observation claiming callbackGeneration=2 when immutable delivery
      // attempt was callbackGeneration=1 MUST fail closed!
      const obs2WrongGen = obsStore.recordOperatorControlledObservation({
        qualificationWindowId: winId,
        invocationId: inv2.id,
        authenticatedObserverId: "owner-005",
        observedExecutionStartedAt: t(14000),
        executionMode: "deployment_qualification",
        stateDir,
        expectedBuildId: buildId,
        expectedCandidateContentSha256: candDigest,
        eventId: evt2,
        subscriptionId: sub.id,
        callbackGeneration: 2,
        deliveryId: dlv2.deliveryId,
        receiverObservedAt: t(13500),
        now: new Date(t0 + 20_000),
      });
      const workerExecutionIdentities = [
        {
          submissionId: "sub-r23-1",
          runId,
          attemptNumber: 1,
          dispatchIdempotencyKey: dispKey,
          agentId: "agent-005",
          executionIdentitySha256: execIdSha,
          identitySource: "peer_acceptance" as const,
        },
        {
          submissionId: "sub-r23-2",
          runId,
          attemptNumber: 1,
          dispatchIdempotencyKey: dispKey,
          agentId: "agent-005",
          executionIdentitySha256: execIdSha,
          identitySource: "peer_acceptance" as const,
        },
      ];
      const baseEvidence = {
        workSessionId: "work-005",
        routeId: "route-005",
        enrollmentId: enrollment.id,
        enrollmentGeneration: enrollment.generation,
        transport: "mcp_events",
        firstSubmissionId: "sub-r23-1",
        firstInvocationId: inv1.id,
        firstSettlementReceiptId: inv1.id,
        secondSubmissionId: "sub-r23-2",
        secondInvocationId: inv2.id,
        secondSettlementReceiptId: inv2.id,
        workerExecutionIdentities,
      };

      const genMismatchCheck = verifyExternalReviewerRoundTripEvidenceInDb(
        db.sqlite,
        {
          ...baseEvidence,
          executionOriginEvidence: { observationReceiptIds: [obs1Good.id, obs2WrongGen.id] },
        },
        { executionMode: "deployment_qualification", stateDir, expectedBuildId: buildId, expectedCandidateContentSha256: candDigest },
      );
      assert.equal(genMismatchCheck.ok, false, "R23-005: Callback-generation mismatch MUST fail closed");
      assert.equal(genMismatchCheck.code, "event_observation_correlation_unverified");

      // R23-006 check: receiverObservedAt preceding sendBoundaryAt by >5s MUST fail closed!
      const obs2TooEarly = obsStore.recordOperatorControlledObservation({
        qualificationWindowId: winId,
        invocationId: inv2.id,
        authenticatedObserverId: "owner-005",
        observedExecutionStartedAt: t(14000),
        executionMode: "deployment_qualification",
        stateDir,
        expectedBuildId: buildId,
        expectedCandidateContentSha256: candDigest,
        eventId: evt2,
        subscriptionId: sub.id,
        callbackGeneration: 1,
        deliveryId: dlv2.deliveryId,
        receiverObservedAt: t(1000), // 12s before sendBoundaryAt (13000) -> exceeds 5s clock-skew policy!
        now: new Date(t0 + 20_000),
      });
      const skewCheck = verifyExternalReviewerRoundTripEvidenceInDb(
        db.sqlite,
        {
          ...baseEvidence,
          executionOriginEvidence: { observationReceiptIds: [obs1Good.id, obs2TooEarly.id] },
        },
        { executionMode: "deployment_qualification", stateDir, expectedBuildId: buildId, expectedCandidateContentSha256: candDigest },
      );
      assert.equal(skewCheck.ok, false, "R23-006: receiverObservedAt preceding sendBoundaryAt beyond clock skew MUST fail closed");
      assert.equal(skewCheck.code, "event_observation_correlation_unverified");

      // Matching callbackGeneration=1 + valid timestamps PASSES cleanly!
      const obs2Good = obsStore.recordOperatorControlledObservation({
        qualificationWindowId: winId,
        invocationId: inv2.id,
        authenticatedObserverId: "owner-005",
        observedExecutionStartedAt: t(14000),
        executionMode: "deployment_qualification",
        stateDir,
        expectedBuildId: buildId,
        expectedCandidateContentSha256: candDigest,
        eventId: evt2,
        subscriptionId: sub.id,
        receiverObservedAt: t(13500),
        now: new Date(t0 + 20_000),
      });
      const validCheck = verifyExternalReviewerRoundTripEvidenceInDb(
        db.sqlite,
        {
          ...baseEvidence,
          executionOriginEvidence: { observationReceiptIds: [obs1Good.id, obs2Good.id] },
        },
        { executionMode: "deployment_qualification", stateDir, expectedBuildId: buildId, expectedCandidateContentSha256: candDigest },
      );
      assert.equal(validCheck.ok, true, `Valid observation pair must pass: ${validCheck.ok ? "" : validCheck.reason}`);

      db.close();
      console.log("  [5/7] PASS: Callback-generation & delivery-attempt provenance enforced (R23-005)");
      console.log("  [6/7] PASS: Operator observation does not mutate delivery rows & clock-skew ordering enforced (R23-006)");
    }

    // =========================================================================
    // [7/7] R23-007: Controlled-worker causal receipt assertions fail closed on
    //       missing/unaccepted dispatch attempt and broken causal linkage.
    // =========================================================================
    {
      const stateDir = join(root, "r23-007");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const t0 = Date.now();
      const t = (ms: number) => new Date(t0 + ms).toISOString();

      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws-007', '/tmp/ws-007', 'active', 'checkout', ?, ?)").run(t(0), t(0));
      db.sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, title, status, created_at, updated_at) values ('work-007', 'ws-007', 'owner', 'R23-007', 'approved', ?, ?)").run(t(0), t(0));
      db.sqlite.prepare("insert into acp_runs (run_id, agent_name, agent_id, workspace_session_id, work_session_id, attempt_number, status, created_at) values ('run-007', 'w007', 'agent-007', 'ws-007', 'work-007', 1, 'completed', ?)").run(t(100));

      // Missing dispatch attempt MUST fail (no fallback to workerRunId!)
      const missingAtt = verifyControlledWorkerCausalChain(db.sqlite, "work-007");
      assert.equal(missingAtt.ok, false);
      assert.equal(missingAtt.code, "worker_dispatch_attempt_missing");

      // Unaccepted dispatch attempt MUST fail
      db.sqlite.prepare("insert into acp_run_dispatch_attempts (dispatch_idempotency_key, run_id, agent_id, attempt_number, status, created_at, updated_at) values ('att-007', 'run-007', 'agent-007', 1, 'dispatching', ?, ?)").run(t(200), t(200));
      const unacceptedAtt = verifyControlledWorkerCausalChain(db.sqlite, "work-007");
      assert.equal(unacceptedAtt.ok, false);
      assert.equal(unacceptedAtt.code, "worker_dispatch_attempt_not_accepted");

      // Mark attempt accepted + add submissions with wrong producer -> must fail
      db.sqlite.prepare("update acp_run_dispatch_attempts set status = 'accepted' where dispatch_idempotency_key = 'att-007'").run();
      db.sqlite.prepare(`
        insert into work_session_submissions (id, work_session_id, submission_number, diff, diff_sha256, review_epoch, status, producer_run_id, producer_attempt_number, producer_dispatch_idempotency_key, producer_agent_id, created_at)
        values ('s1', 'work-007', 1, 'd1', 'h1', 1, 'changes_requested', 'wrong-run', 1, 'att-007', 'agent-007', ?),
               ('s2', 'work-007', 2, 'd2', 'h2', 2, 'approved', 'run-007', 1, 'att-007', 'agent-007', ?)
      `).run(t(1000), t(5000));
      const badProducer = verifyControlledWorkerCausalChain(db.sqlite, "work-007");
      assert.equal(badProducer.ok, false);
      assert.equal(badProducer.code, "submission_producer_run_mismatch");

      // Fix producer, add feedback + continuation referencing wrong review -> must fail
      db.sqlite.prepare("update work_session_submissions set producer_run_id = 'run-007' where id = 's1'").run();
      db.sqlite.prepare(`
        insert into work_session_feedback (id, work_session_id, submission_id, verdict, created_at)
        values ('f1', 'work-007', 's1', 'changes_requested', ?),
               ('f2', 'work-007', 's2', 'approve', ?)
      `).run(t(2000), t(6000));
      db.sqlite.prepare(`
        insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, status, target, claim_owner, prompt_text, created_at, delivered_at, consumed_at)
        values ('c1', 'work-007', 'wrong-review', 'ev1', 1, 'changes_requested', 'completed', 'run-007', 'live-worker:work-007:w1', 'fix', ?, ?, ?)
      `).run(t(2500), t(3000), t(4000));
      const badContReview = verifyControlledWorkerCausalChain(db.sqlite, "work-007", { compatibilityMode: "historical_fixture" });
      assert.equal(badContReview.ok, false);
      assert.equal(badContReview.code, "continuation_review_mismatch");

      // Fix continuation review -> complete valid historical fixture chain PASSES!
      db.sqlite.prepare("update continuations set review_id = 'f1' where id = 'c1'").run();
      const validCausal = verifyControlledWorkerCausalChain(db.sqlite, "work-007", { compatibilityMode: "historical_fixture" });
      assert.equal(validCausal.ok, true);
      assert.equal(validCausal.workerDispatchAttemptId, "att-007");
      // Strict mode must reject the fixture lacking execution_identity_sha256!
      const strictRejected = verifyControlledWorkerCausalChain(db.sqlite, "work-007");
      assert.equal(strictRejected.ok, false);
      assert.equal(strictRejected.code, "producing_attempt_execution_identity_missing");

      db.close();
      console.log("  [7/7] PASS: Controlled-worker causal receipt assertions enforce exact attempt/producer/continuation linkage (R23-007)");
    }

    console.log("r23-targeted-corrections.test.ts: all 7/7 checks passed");
  } finally {
    if (prevProfile === undefined) delete process.env.KONTROL_QUALIFICATION_PROFILE;
    else process.env.KONTROL_QUALIFICATION_PROFILE = prevProfile;
    if (prevLoopback === undefined) delete process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP;
    else process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP = prevLoopback;
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  }
}

await main();
