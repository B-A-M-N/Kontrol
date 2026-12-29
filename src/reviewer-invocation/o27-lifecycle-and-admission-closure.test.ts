/**
 * O27-002..O27-006 Focused Regression Suite:
 * - O27-002: End-to-end lifecycle & exception event delivery through canonical
 *   outbox + dispatcher + hardened MCP Events transport (including rollback,
 *   restart recovery, partial recipient failure, subscription revocation,
 *   duplicate suppression, and zero synthetic invocations).
 * - O27-003: Single authoritative event contract agreement across MCP
 *   initialize capability advertisement, events/list catalog,
 *   SUPPORTED_REVIEWER_EVENT_TYPES, and WORKFLOW_EVENT_COVERAGE_MATRIX.
 * - O27-004: Route-level & broker capability-aware activation mode admission
 *   (including narrowed qualificationMode).
 * - O27-005: Exact promotion-referenced receipt validation & strict
 *   credential-backed generation binding.
 * - O27-006: Operational activation stage projection (manual != scheduled_pull,
 *   terminal/blocked/expired != pickupEligible, queued vs transmitted vs accepted).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore } from "../event-log.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createContinuationManager } from "../continuation.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createFeedbackService } from "../review-workflow/feedback-service.js";
import { createCancellationService } from "../review-workflow/cancellation-service.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { createReviewerInvocationDispatcher } from "./dispatcher.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import {
  getImplementedExternalEventCatalog,
  MCP_REVIEWER_EVENT_CATALOG,
  ReviewerEventSubscriptionStore,
  signEventWebhookPayload,
  SubscriptionSecretStore,
} from "./event-subscriptions.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import {
  AUTHORITATIVE_EVENT_COVERAGE_MATRIX,
  projectInvocationActivationStages,
} from "./event-classification.js";
import {
  recordProviderInstallationPromotion,
  resolveInstallationConfigIdentity,
  resolveInstallationReadiness,
} from "./providers/installation-readiness.js";
import {
  SUPPORTED_REVIEWER_EVENT_TYPES,
  type ReviewerEventType,
  type ReviewerInvocation,
} from "./types.js";
import {
  getMcpEventsCapabilityAdvertisement,
  MCP_EVENTS_METHOD_LIST,
} from "../server/mcp-events-handler.js";

async function run(): Promise<void> {
  // ── 1. O27-003: Single authoritative event contract ─────────────────────
  {
    const cap = getMcpEventsCapabilityAdvertisement();
    const catalogTypes = getImplementedExternalEventCatalog().map((e) => e.eventType);
    const matrixSubscribable = AUTHORITATIVE_EVENT_COVERAGE_MATRIX
      .filter((e) => e.externallySubscribable)
      .map((e) => e.eventType);

    assert.deepEqual(cap.eventTypes, catalogTypes, "initialize eventTypes must equal implemented catalog");
    assert.deepEqual(cap.methods, [...MCP_EVENTS_METHOD_LIST], "initialize methods must equal supported RPC methods");
    assert.ok(cap.methods.includes("events/reconcile_recipient"), "reconciliation RPC method must be advertised");
    assert.equal(cap.eventTypes.length, 9, "all 9 implemented external events advertised");
    assert.deepEqual([...SUPPORTED_REVIEWER_EVENT_TYPES].sort(), [...catalogTypes].sort());
    assert.deepEqual([...matrixSubscribable].sort(), [...catalogTypes].sort(), "coverage matrix must agree with catalog");
    assert.equal(MCP_REVIEWER_EVENT_CATALOG.length, 9);
    assert.equal(cap.authorized, false);
    const authedCap = getMcpEventsCapabilityAdvertisement({
      authenticatedRole: "reviewer",
      authenticatedPrincipalId: "rev-1",
      connectorIdentity: "conn-1",
      externalEnrollmentId: "enr-1",
    });
    assert.equal(authedCap.authorized, true);
  }

  // ── 2. O27-002: Authoritative lifecycle & exception event delivery ──────
  {
    const stateDir = mkdtempSync(join(tmpdir(), "o27-events-"));
    const db = openDatabase(stateDir);
    try {
      const outbox = createDispatchOutbox(db);
      const eventStore = createEventStore(db);
      const workSessions = createWorkSessionManager(db);
      const continuations = createContinuationManager(db);
      const agentRegistry = createAgentRegistryManager(db);
      const reviewRoutes = createReviewRouteStore(db, { dispatchOutbox: outbox });
      const enrollments = new ExternalReviewerEnrollmentStore(db);
      const invocations = new ReviewerInvocationStore(db);
      const secrets = new SubscriptionSecretStore(stateDir);
      const subscriptions = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
        allowedCallbackHosts: ["callbacks.example.test"],
        allowLoopbackHttp: false,
        verifyCallback: async () => true,
      });

      db.sqlite.prepare(`
        insert into workspace_sessions (id, root, status, mode, created_at, last_used_at)
        values ('wss_o27', ?, 'active', 'checkout', datetime('now'), datetime('now'))
      `).run(stateDir);

      const enrA = enrollments.create({
        ownerPrincipalId: "owner-1",
        reviewerPrincipalId: "rev-a",
        connectorIdentity: "conn-a",
        provider: "generic",
        invocationMode: "event_push",
        transport: "mcp_events",
        allowedWorkspaceIds: ["wss_o27"],
        capabilities: ["subscribe_events", "submit_verdict"],
      });
      const enrB = enrollments.create({
        ownerPrincipalId: "owner-1",
        reviewerPrincipalId: "rev-b",
        connectorIdentity: "conn-b",
        provider: "generic",
        invocationMode: "event_push",
        transport: "mcp_events",
        allowedWorkspaceIds: ["wss_o27"],
        capabilities: ["subscribe_events", "submit_verdict"],
      });

      const received: Array<{
        url: string;
        eventType: string;
        eventId: string;
        subId: string;
        signature: string;
        timestamp: string;
        body: string;
        payload: Record<string, unknown>;
      }> = [];
      let failUrlOnce = "";

      const fakeFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === "string" ? init.body : "";
        if (url === failUrlOnce) {
          failUrlOnce = "";
          return new Response("temporary error", { status: 503 });
        }
        received.push({
          url,
          eventType: headers.get("x-kontrol-event-type") ?? "",
          eventId: headers.get("x-kontrol-event-id") ?? "",
          subId: headers.get("x-kontrol-subscription-id") ?? "",
          signature: headers.get("x-kontrol-signature") ?? "",
          timestamp: headers.get("x-kontrol-timestamp") ?? "",
          body,
          payload: JSON.parse(body) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };

      const subscribeVerified = async (
        enrollment: typeof enrA,
        eventType: ReviewerEventType,
        callbackUrl: string,
      ) => {
        const res = await subscriptions.subscribe({
          principalId: enrollment.reviewerPrincipalId,
          connectorIdentity: enrollment.connectorIdentity,
          enrollmentId: enrollment.id,
          eventType,
          callbackUrl,
          filter: { workspaceIds: ["wss_o27"] },
        });
        assert.equal(res.ok, true, `subscribe ${eventType} failed: ${JSON.stringify(res)}`);
        return res.ok ? res.subscription : (() => { throw new Error("unreachable"); })();
      };

      const subBlockedA = await subscribeVerified(enrA, "reviewer.invocation.blocked", "https://callbacks.example.test/a/blocked");
      const subBlockedB = await subscribeVerified(enrB, "reviewer.invocation.blocked", "https://callbacks.example.test/b/blocked");
      const subExpired = await subscribeVerified(enrA, "reviewer.invocation.expired", "https://callbacks.example.test/a/expired");
      const subReconcile = await subscribeVerified(enrA, "continuation.reconciliation_required", "https://callbacks.example.test/a/reconcile");
      const subCompleted = await subscribeVerified(enrA, "work_session.completed", "https://callbacks.example.test/a/completed");
      const subCancelled = await subscribeVerified(enrA, "work_session.cancelled", "https://callbacks.example.test/a/cancelled");

      const makeDispatcher = (nowFn: () => Date) => createReviewerInvocationDispatcher({
        db,
        outbox,
        eventStore,
        config: { stateDir, webhookAllowedHosts: ["callbacks.example.test"] } as never,
        fetchImpl: fakeFetch,
        clock: { now: nowFn },
      });

      const ws1 = workSessions.create({ workspaceSessionId: "wss_o27", submittedBy: "owner-1", title: "O27 lifecycle 1" });
      const route1 = reviewRoutes.configure({
        workSessionId: ws1.id,
        ownerPrincipalId: "owner-1",
        ownerContextId: "ctx-1",
        enabled: true,
        mode: "isolated_invocation",
        deliveryTransport: "manual",
        reviewerTransport: "mcp_events",
        invocationMode: "event_push",
        contextPolicy: "isolated_invocation",
        enrollmentId: enrA.id,
        maxReviewRounds: 3,
      });

      // 2a. reviewer.invocation.blocked + rollback + duplicate tick suppression + partial failure retry
      const { invocation: inv1 } = invocations.createOrGet({
        routeId: route1.id,
        routeEpoch: route1.routeEpoch,
        workSessionId: ws1.id,
        workspaceSessionId: "wss_o27",
        enrollmentId: enrA.id,
        invocationMode: "event_push",
        transport: "mcp_events",
        contextPolicy: "isolated_invocation",
        pickupDeadlineAt: new Date(Date.now() + 60_000).toISOString(),
      });

      // Rollback test: throwing inside transaction must roll back outbox enqueue!
      assert.throws(() => {
        db.sqlite.transaction(() => {
          invocations.markBlocked(inv1.id, "blocked_auth", "cred_missing", "rollback test");
          throw new Error("simulated_rollback");
        })();
      }, /simulated_rollback/);
      assert.equal(invocations.get(inv1.id)?.state, "pending", "state rolled back");
      const outboxAfterRollback = db.sqlite.prepare("select count(*) as c from dispatch_outbox where event_type = 'reviewer.external_event.ready'").get() as { c: number };
      assert.equal(outboxAfterRollback.c, 0, "rolled-back transition must not leave outbox event");

      // Actual commit of blocked transition (note: inv1 is bound to enrA, so only subBlockedA matches)
      invocations.markBlocked(inv1.id, "blocked_auth", "cred_missing", "missing credential");
      // Repeated tick with same state + blockerCode must NOT enqueue a second logical event
      invocations.markBlocked(inv1.id, "blocked_auth", "cred_missing", "missing credential");
      const outboxAfterDup = db.sqlite.prepare("select count(*) as c from dispatch_outbox where event_type = 'reviewer.external_event.ready'").get() as { c: number };
      assert.equal(outboxAfterDup.c, 1, "repeated identical blocked tick must not emit duplicate logical event");

      // Also test partial recipient failure across two subscribers on a passive event (work_session.completed)
      await subscribeVerified(enrB, "work_session.completed", "https://callbacks.example.test/b/completed");
      failUrlOnce = "https://callbacks.example.test/b/completed";

      // 2b. reviewer.invocation.expired via watchdog sweep
      const { invocation: inv2 } = invocations.createOrGet({
        routeId: route1.id,
        routeEpoch: route1.routeEpoch,
        resourceKind: "consultation",
        resourceId: "res_exp_1",
        resourceRevision: 1,
        workSessionId: ws1.id,
        workspaceSessionId: "wss_o27",
        enrollmentId: enrA.id,
        invocationMode: "event_push",
        transport: "mcp_events",
        contextPolicy: "isolated_invocation",
        pickupDeadlineAt: new Date(Date.now() - 10_000).toISOString(),
      });
      const swept = invocations.sweepExpiredWatchdogs(new Date());
      assert.ok(swept.expiredIds.includes(inv2.id));

      // 2c. continuation.reconciliation_required (NO synthetic reviewer invocation!)
      const invCountBeforePassive = (db.sqlite.prepare("select count(*) as c from reviewer_invocations").get() as { c: number }).c;
      const cont = continuations.create({
        sessionId: ws1.id,
        reviewId: "rev_1",
        feedbackEventId: "fevt_1",
        verdict: "changes_requested",
        requiredActions: ["fix"],
        allowedNextActions: ["edit"],
      });
      const claimed = continuations.claim("owner-worker", { sessionId: ws1.id });
      assert.ok(claimed);
      assert.equal(
        continuations.markReconciliationRequired({
          id: cont.id,
          claimOwner: "owner-worker",
          targetRunId: "run_1",
          reason: "ambiguous dispatch",
          acceptedAttemptNumber: 1,
          acceptedDispatchKey: "key_1",
        }),
        true,
      );

      // 2d. work_session.completed via feedbackService (approve)
      const subRec = workSessions.submitForReview({
        workSessionId: ws1.id,
        message: "ready",
        diff: "diff",
        diffSha256: "a".repeat(64),
        snapshotKind: "filesystem",
        snapshotRef: `fs:${"b".repeat(64)}`,
        coverage: { status: "complete", backend: "filesystem", uncoveredPaths: [], reasons: [], assessedAt: new Date().toISOString() },
      });
      const provideFeedback = createFeedbackService({
        db,
        workSessions,
        eventStore,
        continuationManager: continuations,
        agentRegistry,
      });
      await provideFeedback({
        sessionId: ws1.id,
        submissionId: subRec.id,
        verdict: "approve",
        comments: "looks good",
        reviewerId: "owner-1",
        invocationOrigin: "authenticated_reviewer",
        actorKind: "authenticated_human_reviewer",
      });

      // 2e. work_session.cancelled: cancelling does NOT emit; finalizeCancellation DOES emit
      const ws2 = workSessions.create({ workspaceSessionId: "wss_o27", submittedBy: "owner-1", title: "O27 cancel" });
      const cancelService = createCancellationService({
        db,
        workSessions,
        eventStore,
        continuationManager: continuations,
        agentRegistry,
        dispatchOutbox: outbox,
      });
      // Register an active remote run so cancelSession stays in 'cancelling'
      const run2 = agentRegistry.createRun({
        workSessionId: ws2.id,
        agentId: "crush",
        agentName: "crush",
        status: "running",
        remoteRunId: "remote_run_2",
      });
      assert.ok(run2);
      const cancelReq = cancelService.cancelSession({ sessionId: ws2.id, reason: "user requested" });
      assert.equal(cancelReq.status, "cancelling");
      const cancelEventsBeforeFinalize = db.sqlite.prepare(
        "select count(*) as c from dispatch_outbox where id = ?",
      ).get(`extevt_ws_cancelled_${ws2.id}`) as { c: number };
      assert.equal(cancelEventsBeforeFinalize.c, 0, "cancelling must NOT emit work_session.cancelled");

      // Now finalize cancellation
      const finalized = cancelService.finalizeCancellation({
        sessionId: ws2.id,
        reason: "worker confirmed absent",
        terminalProof: { kind: "remote_absent_confirmed", runId: run2.runId, statusCode: 404 },
      });
      assert.equal(finalized.status, "cancelled");

      // Verify NO synthetic reviewer invocations were created for passive events
      const invCountAfterPassive = (db.sqlite.prepare("select count(*) as c from reviewer_invocations").get() as { c: number }).c;
      assert.equal(invCountAfterPassive, invCountBeforePassive, "passive lifecycle events must never create synthetic invocations");

      // Drain with dispatcher #1 (simulates initial delivery + partial failure on b/completed)
      const t0 = new Date();
      const disp1 = makeDispatcher(() => t0);
      await disp1.tick(t0);

      // Verify all 5 event types were delivered with valid HMAC-SHA256 signatures
      const deliveredTypes = new Set(received.map((r) => r.eventType));
      for (const expected of [
        "reviewer.invocation.blocked",
        "reviewer.invocation.expired",
        "continuation.reconciliation_required",
        "work_session.completed",
        "work_session.cancelled",
      ]) {
        assert.ok(deliveredTypes.has(expected), `expected ${expected} to be delivered; got ${[...deliveredTypes]}`);
      }

      // Verify HMAC signature on received events
      for (const item of received) {
        const sub = subscriptions.getSubscription(item.subId);
        assert.ok(sub);
        const secret = secrets.get(sub.signingSecretRef);
        assert.ok(secret);
        const expectedSig = `sha256=${signEventWebhookPayload(secret, item.timestamp, item.body, item.eventId)}`;
        assert.equal(item.signature, expectedSig, `HMAC signature must verify for ${item.eventType}`);
      }

      // Verify partial failure retry with a NEW dispatcher instance (restart recovery):
      // a/completed already succeeded (count === 1), b/completed failed with 503 and should retry once!
      assert.equal(received.filter((r) => r.url.endsWith("/a/completed")).length, 1);
      assert.equal(received.filter((r) => r.url.endsWith("/b/completed")).length, 0);

      // Simulate 60s elapsed across restart so outbox backoff + recipient cooldown are due
      const pastIso = new Date(Date.now() - 1_000).toISOString();
      db.sqlite.prepare("update dispatch_outbox set available_at = ? where event_type = 'reviewer.external_event.ready' and status = 'pending'").run(pastIso);
      const t1 = new Date(t0.getTime() + 60_000);
      const disp2 = makeDispatcher(() => t1);
      await disp2.tick(t1);
      assert.equal(received.filter((r) => r.url.endsWith("/a/completed")).length, 1, "already-accepted recipient must NOT be resent on retry");
      assert.equal(received.filter((r) => r.url.endsWith("/b/completed")).length, 1, "failed recipient must recover on restart/retry");

      // Subscription revocation test: revoke subCancelled before a new cancellation
      subscriptions.unsubscribe({
        subscriptionId: subCancelled.id,
        principalId: enrA.reviewerPrincipalId,
        connectorIdentity: enrA.connectorIdentity,
      });
      const ws3 = workSessions.create({ workspaceSessionId: "wss_o27", submittedBy: "owner-1", title: "O27 revoked" });
      cancelService.finalizeCancellation({ sessionId: ws3.id, reason: "done" });
      const beforeRevokedCount = received.filter((r) => r.eventType === "work_session.cancelled").length;
      await disp2.tick(new Date(t1.getTime() + 1000));
      assert.equal(
        received.filter((r) => r.eventType === "work_session.cancelled").length,
        beforeRevokedCount,
        "revoked subscription must not receive callback",
      );
      void subBlockedA; void subBlockedB; void subExpired; void subReconcile; void subCompleted;
    } finally {
      db.close();
      try { rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
    }
  }

  // ── 3. O27-004: Route-level & broker capability-aware admission ─────────
  {
    const stateDir = mkdtempSync(join(tmpdir(), "o27-admission-"));
    const db = openDatabase(stateDir);
    try {
      const outbox = createDispatchOutbox(db);
      const workSessions = createWorkSessionManager(db);
      const reviewRoutes = createReviewRouteStore(db, { dispatchOutbox: outbox });
      const invocations = new ReviewerInvocationStore(db);

      db.sqlite.prepare(`
        insert into workspace_sessions (id, root, status, mode, created_at, last_used_at)
        values ('wss_o27a', ?, 'active', 'checkout', datetime('now'), datetime('now'))
      `).run(stateDir);
      const ws = workSessions.create({ workspaceSessionId: "wss_o27a", submittedBy: "owner-1", title: "O27 admission" });

      // Notification-only generic_webhook (no executionAuthorization)
      db.sqlite.prepare(`
        insert into reviewer_transport_configs (id, owner_principal_id, kind, provider_adapter_id, config_json, status, created_at, updated_at)
        values ('tcfg_notif', 'owner-1', 'https_webhook', 'generic_webhook', '{"endpointRef":"https://hooks.example.test/n"}', 'active', datetime('now'), datetime('now'))
      `).run();
      db.sqlite.prepare(`
        insert into external_reviewer_enrollments (id, owner_principal_id, reviewer_principal_id, connector_identity, provider, invocation_mode, transport, transport_config_id, created_at, updated_at)
        values ('enr_notif', 'owner-1', 'rev-1', 'conn-1', 'generic', 'event_push', 'https_webhook', 'tcfg_notif', datetime('now'), datetime('now'))
      `).run();

      // Route creation with direct_execution + notification-only installation MUST fail!
      assert.throws(() => {
        reviewRoutes.configure({
          workSessionId: ws.id,
          ownerPrincipalId: "owner-1",
          ownerContextId: "ctx-1",
          enabled: true,
          mode: "isolated_invocation",
          deliveryTransport: "manual",
          reviewerTransport: "https_webhook",
          invocationMode: "event_push",
          requiredActivationMode: "direct_execution",
          enrollmentId: "enr_notif",
          maxReviewRounds: 3,
        });
      }, /execution_authorization_required/, "notification-only webhook must be rejected for direct_execution at route creation");

      // Route creation with direct_execution + scheduled_pull transport MUST fail!
      assert.throws(() => {
        reviewRoutes.configure({
          workSessionId: ws.id,
          ownerPrincipalId: "owner-1",
          ownerContextId: "ctx-1",
          enabled: true,
          mode: "isolated_invocation",
          deliveryTransport: "manual",
          reviewerTransport: "scheduled_pull",
          invocationMode: "scheduled_pull",
          requiredActivationMode: "direct_execution",
          maxReviewRounds: 3,
        });
      }, /transport_activation_mismatch/, "scheduled_pull must be rejected for direct_execution");

      // Qualification mode MUST NOT bypass structural incompatibility (slack_notification for direct_execution)
      db.sqlite.prepare(`
        insert into reviewer_transport_configs (id, owner_principal_id, kind, provider_adapter_id, config_json, status, created_at, updated_at)
        values ('tcfg_slack', 'owner-1', 'https_webhook', 'slack_notification', '{"endpointRef":"https://slack.com/api/chat.postMessage","executionAuthorization":"external_execution"}', 'active', datetime('now'), datetime('now'))
      `).run();
      db.sqlite.prepare(`
        insert into external_reviewer_enrollments (id, owner_principal_id, reviewer_principal_id, connector_identity, provider, invocation_mode, transport, transport_config_id, created_at, updated_at)
        values ('enr_slack', 'owner-1', 'rev-s', 'conn-s', 'slack', 'event_push', 'https_webhook', 'tcfg_slack', datetime('now'), datetime('now'))
      `).run();

      const qualBroker = createReviewerInvocationBroker({
        db,
        invocations,
        dispatchOutbox: outbox,
        qualificationMode: true,
        transports: { https_webhook: { transport: "https_webhook", dispatch: async () => ({ status: "accepted" }) } } as never,
      });

      const validRoute = reviewRoutes.configure({
        workSessionId: ws.id,
        ownerPrincipalId: "owner-1",
        ownerContextId: "ctx-1",
        enabled: true,
        mode: "isolated_invocation",
        deliveryTransport: "manual",
        reviewerTransport: "https_webhook",
        invocationMode: "event_push",
        enrollmentId: "enr_slack",
        maxReviewRounds: 3,
      });
      const { invocation: slackInv } = qualBroker.enqueue({
        routeId: validRoute.id,
        routeEpoch: validRoute.routeEpoch,
        workSessionId: ws.id,
        workspaceSessionId: "wss_o27a",
        enrollmentId: "enr_slack",
        invocationMode: "event_push",
        transport: "https_webhook",
        contextPolicy: "isolated_invocation",
      });
      const slackRes = await qualBroker.dispatch(slackInv.id);
      assert.equal(slackRes.outcome.status, "blocked_auth", "qualificationMode must NOT bypass structural notification-only incompatibility");
      assert.equal((slackRes.outcome as { code?: string }).code, "provider_notification_only");
    } finally {
      db.close();
      try { rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
    }
  }

  // ── 4. O27-005: Exact promotion-referenced receipt & strict cred binding ─
  {
    const stateDir = mkdtempSync(join(tmpdir(), "o27-promo-"));
    const db = openDatabase(stateDir);
    try {
      db.sqlite.prepare(`
        insert into reviewer_transport_configs (id, owner_principal_id, kind, provider_adapter_id, config_json, status, created_at, updated_at)
        values ('tcfg_p1', 'owner-1', 'https_webhook', 'generic_webhook', '{"endpointRef":"https://hooks.example.test/p1","credentialRef":"cred_p1","executionAuthorization":"external_execution"}', 'active', datetime('now'), datetime('now'))
      `).run();
      const identity = resolveInstallationConfigIdentity(db.sqlite, "tcfg_p1");
      assert.ok(identity);

      // Insert TWO passing receipts for tcfg_p1: r_bound (referenced by promotion) and r_other (unrelated)
      const insertReceipt = (id: string, status: string, buildId: string, adapterId = "generic_webhook") => {
        db.sqlite.prepare(`
          insert into runtime_qualification_receipts (
            id, kind, build_id, server_version, tool_surface_version, subject_fingerprint,
            evidence_json, evidence_sha256, status, assurance_class, contract_version, created_at
          ) values (?, 'external_reviewer_round_trip', ?, '1.0.4', 't1', ?, ?, 'deadbeef', ?, 'deployment_qualification', 1, datetime('now'))
        `).run(id, buildId, `fp_${id}`, JSON.stringify({
          verifiedTransportConfigId: "tcfg_p1",
          verifiedProviderAdapterId: adapterId,
        }), status);
      };
      insertReceipt("r_bound", "passed", "build_v1");
      insertReceipt("r_other", "passed", "build_v1");

      recordProviderInstallationPromotion(db.sqlite, {
        providerAdapterId: "generic_webhook",
        transportConfigId: "tcfg_p1",
        transportConfigRevision: identity.revision,
        credentialRefId: "cred_p1",
        credentialGeneration: 1,
        buildId: "build_v1",
        qualificationReceiptId: "r_bound",
        authorizedByPrincipalId: "owner-1",
        promotedAt: new Date().toISOString(),
      });

      const okReadiness = resolveInstallationReadiness(db.sqlite, {
        providerAdapterId: "generic_webhook",
        transportConfigId: "tcfg_p1",
        currentBuildId: "build_v1",
        currentCredentialGeneration: 1,
        requireIdentityBinding: true,
      });
      assert.equal(okReadiness.operationallyQualified, true);

      // Revoke/fail the EXACT referenced receipt r_bound while r_other stays 'passed'
      db.sqlite.prepare("update runtime_qualification_receipts set status = 'failed' where id = 'r_bound'").run();
      const revokedReadiness = resolveInstallationReadiness(db.sqlite, {
        providerAdapterId: "generic_webhook",
        transportConfigId: "tcfg_p1",
        currentBuildId: "build_v1",
        currentCredentialGeneration: 1,
        requireIdentityBinding: true,
      });
      assert.equal(revokedReadiness.operationallyQualified, false, "revoked exact receipt must invalidate promotion even when another passing receipt exists");
      assert.match(revokedReadiness.promotionBlocker ?? "", /referenced qualification receipt/);

      // Restore r_bound, then null out promotion.credential_generation on a credential-backed config -> strict mode MUST fail!
      db.sqlite.prepare("update runtime_qualification_receipts set status = 'passed' where id = 'r_bound'").run();
      db.sqlite.prepare("update provider_installation_promotions set credential_generation = null where transport_config_id = 'tcfg_p1'").run();
      const nullGenStrict = resolveInstallationReadiness(db.sqlite, {
        providerAdapterId: "generic_webhook",
        transportConfigId: "tcfg_p1",
        currentBuildId: "build_v1",
        currentCredentialGeneration: 1,
        requireIdentityBinding: true,
      });
      assert.equal(nullGenStrict.operationallyQualified, false, "null credential generation on credential-backed installation must fail closed in strict mode");
      assert.match(nullGenStrict.promotionBlocker ?? "", /missing credential generation/);
    } finally {
      db.close();
      try { rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
    }
  }

  // ── 5. O27-006: Operational activation stage projection ─────────────────
  {
    const baseInv = (overrides: Partial<ReviewerInvocation> = {}): ReviewerInvocation => ({
      id: "inv_proj_1",
      resourceKind: "review",
      resourceRevision: 1,
      routeId: "route_1",
      routeEpoch: 1,
      workSessionId: "ws_1",
      workspaceSessionId: "wss_1",
      protocol: "kontrol.review-browser-prompt.v1",
      purpose: "review_loop",
      invocationMode: "scheduled_pull",
      transport: "scheduled_pull",
      contextPolicy: "isolated_invocation",
      state: "pending",
      revision: 1,
      claimGeneration: 0,
      recoveryAttempts: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...overrides,
    });

    // Manual transport is NOT scheduledPullAvailable
    const manualProj = projectInvocationActivationStages({
      invocation: baseInv({ transport: "manual", invocationMode: "manual" }),
    });
    assert.equal(manualProj.scheduledPullAvailable, false, "manual transport must not report scheduledPullAvailable");
    assert.equal(manualProj.pickupEligible, true);

    // Expired / blocked / settled invocations are NOT pickupEligible or scheduledPullAvailable
    for (const state of ["expired", "blocked_auth", "superseded", "cancelled", "settled"] as const) {
      const p = projectInvocationActivationStages({
        invocation: baseInv({ state }),
      });
      assert.equal(p.scheduledPullAvailable, false, `state=${state} must not be scheduledPullAvailable`);
      assert.equal(p.pickupEligible, false, `state=${state} must not be pickupEligible`);
    }

    // Event queued vs transmitted vs accepted distinction
    const committedOnly = projectInvocationActivationStages({
      invocation: baseInv({ transport: "mcp_events", invocationMode: "event_push" }),
    });
    assert.equal(committedOnly.invocationCommitted, true);
    assert.equal(committedOnly.eventQueued, false);
    assert.equal(committedOnly.eventTransmitted, false);
    assert.equal(committedOnly.transportAccepted, false);

    const queuedOnly = projectInvocationActivationStages({
      invocation: baseInv({ transport: "mcp_events", invocationMode: "event_push" }),
      eventQueued: true,
    });
    assert.equal(queuedOnly.eventQueued, true);
    assert.equal(queuedOnly.eventTransmitted, false);
  }

  console.log("PASS: O27-002..O27-006 lifecycle delivery, capability alignment, admission, promotion binding, and diagnostics verified.");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
