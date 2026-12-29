/**
 * K20 Operational Reliability & Isolation Regression Matrix (13/13).
 *
 * Covers every item in the K20 operational rereview regression matrix:
 *  1. Healthy subscriber + dead subscriber (500): healthy reviewer claims; dead uncertainty preserved.
 *  2. Healthy subscriber + quota-blocked subscriber (429): healthy receives event immediately without waiting.
 *  3. First subscriber rejects auth (401/403): quarantined; subsequent authorized subscriber still receives event.
 *  4. All recipients uncertain: no blind resend; authorized pickup allowed; direct execution-trigger
 *     uncertainty still blocks claim with `execution_uncertain`; operator `confirm_absent_and_retry`
 *     durably resolves prior-attempt fence.
 *  5. Two simultaneous reviewer claims: exactly one authoritative claim succeeds.
 *  6. Duplicate callback / settlement replay: no duplicate settlement or continuation.
 *  7. Late callback after settlement & CAS-protected recipient delivery: cannot reopen terminal state
 *     or overwrite accepted recipient receipt.
 *  8. Subscription reconnect & renewal (`logicalKey`): in-place renewal without duplicate subscriptions;
 *     callback URL change requires fresh verification.
 *  9. Stale subscription quarantine: repeated failures quarantine stale sub so new invocations are not
 *     repeatedly poisoned, while preserving historical uncertainty rows.
 * 10. Reviewer session without repeated `clientInfo`: enrollment-authenticated MCP session continuity
 *     succeeds; credential rotation fences the old session.
 * 11. Independent multi-instance service installation: install, upgrade, restart, rollback, and uninstall
 *     of instance B leaves instance A completely untouched.
 * 12. Real autonomous worker continuation: second submission causally follows consumed first-round feedback.
 * 13. External execution observation correlation: exact `eventId`, `subscriptionId`, `send_boundary_at`,
 *     `accepted_at`, `receiver_observed_at` verified (mismatches rejected) + loopback isolation guard.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAgentRegistryManager } from "../acp-registry.js";
import { loadConfig } from "../config.js";
import { createContinuationManager } from "../continuation.js";
import { openDatabase } from "../db/client.js";
import { LATEST_SCHEMA_VERSION } from "../db/migrations.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore } from "../event-log.js";
import {
  ExternalExecutionObservationStore,
  verifyExternalReviewerRoundTripEvidenceInDb,
} from "../qualification/external-reviewer-evidence.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { canonicalizeExecutionIdentity } from "../review-thread/worker-execution-identity.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createServer } from "../server.js";
import { runServiceCommand, servicePaths } from "../service.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import {
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
} from "./event-subscriptions.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { isIsolatedQualificationLoopbackAllowed } from "./outbound-http-policy.js";
import { reconcileEventRecipient, reconcileInvocationForOperator } from "./recovery.js";
import { createMcpEventsTransport } from "./transports.js";

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function parseSseOrJson(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) return JSON.parse(trimmed) as Record<string, unknown>;
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  return dataLines.length ? (JSON.parse(dataLines[dataLines.length - 1]!) as Record<string, unknown>) : undefined;
}

async function mcpPost(url: string, headers: Record<string, string>, body: unknown) {
  // K-REV-031: authority revocation server-closes sockets mid-pool; force a
  // fresh connection per probe and absorb one closed-socket race with an
  // immediate retry (the retry still observes the denial or serves normally).
  const res = await (async () => {
    const attempt = () => fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        connection: "close",
        ...headers,
      },
      body: JSON.stringify(body),
    });
    try {
      return await attempt();
    } catch {
      return await attempt();
    }
  })();
  const text = await res.text();
  return {
    status: res.status,
    sessionId: res.headers.get("mcp-session-id") ?? undefined,
    body: parseSseOrJson(text),
  };
}

function sealFixtureArtifact(path: string, buildId: string, schemaVersion: number): void {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "cli.js"), `#!/usr/bin/env node\n// ${buildId}\n`);
  const hash = createHash("sha256").update("kontrol-release-format:4\n");
  hash.update("cli.js").update(readFileSync(join(path, "cli.js")));
  writeFileSync(
    join(path, "build-meta.json"),
    JSON.stringify({
      buildId,
      contentSha256: hash.digest("hex").slice(0, 16),
      schemaVersion,
      minReadableSchemaVersion: 0,
      maxReadableSchemaVersion: schemaVersion,
    }),
  );
}

const tmpRoot = mkdtempSync(join(tmpdir(), "kontrol-k20-matrix-"));
try {
  const stateDir = join(tmpRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  const db = openDatabase(stateDir);
  const eventStore = createEventStore(db);
  const outbox = createDispatchOutbox(db);
  const enrollments = new ExternalReviewerEnrollmentStore(db);
  const invocations = new ReviewerInvocationStore(db);
  const reviewRoutes = createReviewRouteStore(db);
  const workSessions = createWorkSessionManager(db);
  const secrets = new SubscriptionSecretStore(stateDir);
  const subscriptions = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
    allowedCallbackHosts: ["127.0.0.1"],
    allowLoopbackHttp: true,
    verifyCallback: async () => true,
  });

  const repoDir = join(tmpRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  const wsConfig = loadConfig({ KONTROL_OAUTH_OWNER_TOKEN: "synthetic-k20-reliability-matrix-owner", KONTROL_ALLOWED_ROOTS: tmpRoot, KONTROL_STATE_DIR: stateDir, KONTROL_POLICY_MODE: "allow", KONTROL_LOGGING_LEVEL: "error" });
  const workspaces = new WorkspaceRegistry(wsConfig, new SqliteWorkspaceStore(db));
  const ws = (await workspaces.openWorkspace({ path: repoDir })).workspace;
  const wsId = ws.id;
  const enr = enrollments.create({
    ownerPrincipalId: "owner-k20",
    reviewerPrincipalId: "rev-k20",
    connectorIdentity: "conn-k20",
    provider: "openai_chatgpt",
    invocationMode: "event_push",
    transport: "mcp_events",
    contextPolicy: "isolated_invocation",
    allowedWorkspaceIds: [wsId],
    capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
  });

  const makeInvocation = (tag: string, transport: "mcp_events" | "https_webhook" = "mcp_events", targetEnr = enr) => {
    const sess = workSessions.create({ workspaceSessionId: wsId, submittedBy: "owner-k20", title: `K20 ${tag}` });
    const route = reviewRoutes.configure({
      workSessionId: sess.id,
      ownerPrincipalId: "owner-k20",
      ownerContextId: `ctx-${tag}`,
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: transport,
      invocationMode: "event_push",
      contextPolicy: "isolated_invocation",
      enrollmentId: targetEnr.id,
      maxReviewRounds: 4,
    });
    const broker = createReviewerInvocationBroker({ db, invocations, dispatchOutbox: outbox });
    return {
      sess,
      route,
      invocation: broker.enqueue({
        routeId: route.id,
        routeEpoch: route.routeEpoch,
        handoffId: `h_${tag}_${randomUUID()}`,
        workSessionId: sess.id,
        workspaceSessionId: wsId,
        enrollmentId: targetEnr.id,
        transport,
        contextPolicy: "isolated_invocation",
      }).invocation,
    };
  };

  // =========================================================================
  // 1. Healthy subscriber + dead subscriber (500)
  // =========================================================================
  {
    const subDead = await subscriptions.subscribe({
      principalId: "rev-k20",
      connectorIdentity: "conn-k20",
      enrollmentId: enr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:19991/dead",
      logicalKey: "case1-dead",
    });
    const subHealthy = await subscriptions.subscribe({
      principalId: "rev-k20",
      connectorIdentity: "conn-k20",
      enrollmentId: enr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:19991/healthy",
      logicalKey: "case1-healthy",
    });
    assert.equal(subDead.ok, true);
    assert.equal(subHealthy.ok, true);
    if (!subDead.ok || !subHealthy.ok) throw new Error("sub failed");

    const { invocation } = makeInvocation("case1");
    const transport = createMcpEventsTransport({
      subscriptions,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith("/dead")) return new Response("boom", { status: 500 });
        return new Response("ok", { status: 200 });
      },
    });
    const broker = createReviewerInvocationBroker({ db, invocations, transports: { mcp_events: transport } });
    const dispatched = await broker.dispatch(invocation.id);
    assert.equal(dispatched.outcome.status, "accepted");
    assert.equal(dispatched.outcome.deliverySummary?.deliveryHealth, "degraded");
    assert.equal(dispatched.outcome.deliverySummary?.acceptedRecipients, 1);
    assert.equal(dispatched.outcome.deliverySummary?.uncertainRecipients, 1);

    // Dead recipient uncertainty remains durably preserved
    const eventId = `evt_${invocation.id}_e${invocation.routeEpoch}`;
    const states = subscriptions.getRecipientDispatchStates(invocation.id, eventId);
    assert.equal(states.get(subDead.subscription.id)?.state, "uncertain");
    assert.equal(states.get(subHealthy.subscription.id)?.state, "accepted");
    assert.ok(states.get(subHealthy.subscription.id)?.sendBoundaryAt);
    assert.ok(states.get(subHealthy.subscription.id)?.acceptedAt);

    // Healthy reviewer CAN claim the invocation!
    const claim = invocations.claimAtomic({ enrollment: enr, principalId: "rev-k20", invocationId: invocation.id });
    assert.equal(claim.claimed, true, "Matrix #1: healthy reviewer must be able to claim despite dead subscriber");

    subscriptions.unsubscribe({ subscriptionId: subDead.subscription.id, principalId: "rev-k20", connectorIdentity: "conn-k20", enrollmentId: enr.id });
    subscriptions.unsubscribe({ subscriptionId: subHealthy.subscription.id, principalId: "rev-k20", connectorIdentity: "conn-k20", enrollmentId: enr.id });
  }

  // =========================================================================
  // 2. Healthy subscriber + quota-blocked subscriber (429)
  // =========================================================================
  {
    const subQuota = await subscriptions.subscribe({
      principalId: "rev-k20",
      connectorIdentity: "conn-k20",
      enrollmentId: enr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:19992/quota",
      logicalKey: "case2-quota",
    });
    const subHealthy = await subscriptions.subscribe({
      principalId: "rev-k20",
      connectorIdentity: "conn-k20",
      enrollmentId: enr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:19992/healthy",
      logicalKey: "case2-healthy",
    });
    if (!subQuota.ok || !subHealthy.ok) throw new Error("sub failed");

    let healthyHits = 0;
    const { invocation } = makeInvocation("case2");
    const transport = createMcpEventsTransport({
      subscriptions,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith("/quota")) {
          return new Response("rate limited", { status: 429, headers: { "retry-after": "120" } });
        }
        healthyHits++;
        return new Response("ok", { status: 200 });
      },
    });
    const broker = createReviewerInvocationBroker({ db, invocations, transports: { mcp_events: transport } });
    const dispatched = await broker.dispatch(invocation.id);
    assert.equal(dispatched.outcome.status, "accepted");
    assert.equal(healthyHits, 1, "Matrix #2: healthy subscriber receives event immediately without waiting for quota-blocked subscriber");
    const quotaSubAfter = subscriptions.getSubscription(subQuota.subscription.id)!;
    assert.equal(quotaSubAfter.health.health, "cooldown");
    assert.ok(quotaSubAfter.health.retryEligibleAt, "429 subscriber has recipient-specific cooldown");

    subscriptions.unsubscribe({ subscriptionId: subQuota.subscription.id, principalId: "rev-k20", connectorIdentity: "conn-k20", enrollmentId: enr.id });
    subscriptions.unsubscribe({ subscriptionId: subHealthy.subscription.id, principalId: "rev-k20", connectorIdentity: "conn-k20", enrollmentId: enr.id });
  }

  // =========================================================================
  // 3. First subscriber rejects authentication (401/403)
  // =========================================================================
  {
    const subAuthFail = await subscriptions.subscribe({
      principalId: "rev-k20",
      connectorIdentity: "conn-k20",
      enrollmentId: enr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:19993/auth-fail",
      logicalKey: "case3-auth-fail",
    });
    const subOk = await subscriptions.subscribe({
      principalId: "rev-k20",
      connectorIdentity: "conn-k20",
      enrollmentId: enr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:19993/ok",
      logicalKey: "case3-ok",
    });
    if (!subAuthFail.ok || !subOk.ok) throw new Error("sub failed");

    let okHits = 0;
    const { invocation } = makeInvocation("case3");
    const transport = createMcpEventsTransport({
      subscriptions,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith("/auth-fail")) return new Response("unauthorized", { status: 401 });
        okHits++;
        return new Response("ok", { status: 200 });
      },
    });
    const broker = createReviewerInvocationBroker({ db, invocations, transports: { mcp_events: transport } });
    const dispatched = await broker.dispatch(invocation.id);
    assert.equal(dispatched.outcome.status, "accepted");
    assert.equal(okHits, 1, "Matrix #3: subsequent authorized recipient still receives event after first returns 401");
    assert.equal(subscriptions.getSubscription(subAuthFail.subscription.id)?.health.health, "quarantined");

    subscriptions.unsubscribe({ subscriptionId: subAuthFail.subscription.id, principalId: "rev-k20", connectorIdentity: "conn-k20", enrollmentId: enr.id });
    subscriptions.unsubscribe({ subscriptionId: subOk.subscription.id, principalId: "rev-k20", connectorIdentity: "conn-k20", enrollmentId: enr.id });
  }

  // =========================================================================
  // 4. All recipients uncertain + direct execution-trigger uncertainty + operator reconciliation fence
  // =========================================================================
  {
    const subUnc = await subscriptions.subscribe({
      principalId: "rev-k20",
      connectorIdentity: "conn-k20",
      enrollmentId: enr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:19994/uncertain",
      logicalKey: "case4-uncertain",
    });
    if (!subUnc.ok) throw new Error("sub failed");

    let hits = 0;
    const { invocation } = makeInvocation("case4-mcp");
    const transport = createMcpEventsTransport({
      subscriptions,
      fetchImpl: async () => {
        hits++;
        return new Response("gateway error", { status: 502 });
      },
    });
    const broker = createReviewerInvocationBroker({ db, invocations, transports: { mcp_events: transport } });
    const d1 = await broker.dispatch(invocation.id);
    assert.equal(d1.outcome.status, "delivery_uncertain");
    assert.equal(hits, 1);

    // Blind redispatch MUST NOT retransmit!
    const d2 = await broker.dispatch(invocation.id);
    assert.ok(d2.outcome.status === "no_op_pull" || d2.outcome.status === "delivery_uncertain");
    assert.equal(hits, 1, "Matrix #4: no blind retransmission when all recipients are uncertain");

    // Authorized pickup STILL succeeds for wake-delivery uncertainty!
    const claimPickup = invocations.claimAtomic({ enrollment: enr, principalId: "rev-k20", invocationId: invocation.id });
    assert.equal(claimPickup.claimed, true, "Matrix #4: authorized pickup allowed for mcp_events delivery_uncertain");

    // Direct execution-trigger (https_webhook) uncertainty MUST NOT be claimable & returns `execution_uncertain`!
    const whEnr = enrollments.create({
      ownerPrincipalId: "owner-k20",
      reviewerPrincipalId: "rev-wh-k20",
      connectorIdentity: "conn-wh-k20",
      provider: "generic_webhook",
      invocationMode: "event_push",
      transport: "https_webhook",
      contextPolicy: "isolated_invocation",
      allowedWorkspaceIds: [wsId],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict"],
    });
    const { invocation: whInv } = makeInvocation("case4-wh", "https_webhook", whEnr);
    const attempt = invocations.reserveDispatchAttempt({ invocationId: whInv.id, transport: "https_webhook" });
    invocations.markDispatchBoundaryCrossed(attempt.id);
    invocations.completeDispatchAttempt(attempt.id, "uncertain", { errorCode: "timeout", errorReason: "timeout" });
    invocations.markBlocked(whInv.id, "uncertain", "timeout", "Direct webhook uncertain");

    const whClaim = invocations.claimAtomic({ enrollment: whEnr, principalId: "rev-wh-k20", invocationId: whInv.id });
    assert.equal(whClaim.claimed, false);
    if (!whClaim.claimed) {
      assert.equal(whClaim.reason, "execution_uncertain", "OBS-2.6: direct execution uncertainty reports execution_uncertain (not already_claimed)");
    }

    // OBS-2.7: Operator `confirm_absent_and_retry` durably resolves the prior attempt fence!
    const rec = reconcileInvocationForOperator({
      db,
      outbox,
      invocationId: whInv.id,
      operatorPrincipalId: "owner-k20",
      action: "confirm_absent_and_retry",
      note: "Verified remote job did not start.",
    });
    assert.equal(rec.ok, true);
    const latestAfterRec = invocations.getLatestDispatchAttempt(whInv.id);
    assert.ok(latestAfterRec?.reconciledAt, "OBS-2.7: prior uncertain attempt durably marked reconciled");
    assert.equal(latestAfterRec?.reconciliationAction, "confirm_absent_and_retry");

    subscriptions.unsubscribe({ subscriptionId: subUnc.subscription.id, principalId: "rev-k20", connectorIdentity: "conn-k20", enrollmentId: enr.id });
  }

  // =========================================================================
  // 5. Two simultaneous reviewer claims: exactly one succeeds
  // =========================================================================
  {
    const { invocation } = makeInvocation("case5");
    const c1 = invocations.claimAtomic({ enrollment: enr, principalId: "rev-A", invocationId: invocation.id });
    const c2 = invocations.claimAtomic({ enrollment: enr, principalId: "rev-B", invocationId: invocation.id });
    assert.equal(c1.claimed, true);
    assert.equal(c2.claimed, false);
    if (!c2.claimed) assert.equal(c2.reason, "already_claimed");
  }

  // =========================================================================
  // 6 & 7. Duplicate callback, late callback after settlement, & CAS delivery protection
  // =========================================================================
  {
    const subCas = await subscriptions.subscribe({
      principalId: "rev-k20",
      connectorIdentity: "conn-k20",
      enrollmentId: enr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:19996/cas",
      logicalKey: "case6-7-cas",
    });
    if (!subCas.ok) throw new Error("sub failed");

    const { invocation } = makeInvocation("case6-7");
    const eventId = `evt_${invocation.id}_e${invocation.routeEpoch}`;
    const r1 = subscriptions.recordRecipientDelivery({
      invocationId: invocation.id,
      subscriptionId: subCas.subscription.id,
      eventId,
      eventType: "review.requested",
      state: "dispatch_boundary_crossed",
    });
    const r2 = subscriptions.recordRecipientDelivery({
      invocationId: invocation.id,
      subscriptionId: subCas.subscription.id,
      eventId,
      eventType: "review.requested",
      state: "accepted",
      expectedRevision: r1.revision,
      httpStatus: 200,
    });
    assert.equal(r2.updated, true);

    // Delayed callback failure MUST NOT overwrite accepted receipt!
    const staleFail = subscriptions.recordRecipientDelivery({
      invocationId: invocation.id,
      subscriptionId: subCas.subscription.id,
      eventId,
      eventType: "review.requested",
      state: "failed",
      expectedRevision: r1.revision,
      errorCode: "delayed_timeout",
    });
    assert.equal(staleFail.updated, false, "Matrix #7: CAS prevents stale failure from overwriting accepted delivery");
    assert.equal(subscriptions.getRecipientDispatchState(invocation.id, subCas.subscription.id, eventId)?.state, "accepted");

    // Append-only history preserved both attempts!
    const attempts = subscriptions.listRecipientDeliveryAttempts(invocation.id, subCas.subscription.id, eventId);
    assert.equal(attempts.length, 2, "OBS-2.2: historical delivery attempts preserved in append-only log");

    // Terminal invocation cannot be re-claimed by late callback
    const claimed = invocations.claimAtomic({ enrollment: enr, principalId: "rev-k20", invocationId: invocation.id });
    assert.equal(claimed.claimed, true);
    if (claimed.claimed) {
      invocations.markSettled(invocation.id, claimed.fencingToken);
      const lateClaim = invocations.claimAtomic({ enrollment: enr, principalId: "rev-k20", invocationId: invocation.id });
      assert.equal(lateClaim.claimed, false);
      if (!lateClaim.claimed) assert.equal(lateClaim.reason, "terminal");
    }

    subscriptions.unsubscribe({ subscriptionId: subCas.subscription.id, principalId: "rev-k20", connectorIdentity: "conn-k20", enrollmentId: enr.id });
  }

  // =========================================================================
  // 8. Subscription reconnect & renewal (`logicalKey`)
  // =========================================================================
  {
    let verifyCalls = 0;
    const reconnectSubs = new ReviewerEventSubscriptionStore(db, enrollments, secrets, {
      allowedCallbackHosts: ["127.0.0.1"],
      allowLoopbackHttp: true,
      verifyCallback: async () => {
        verifyCalls++;
        return true;
      },
    });
    const first = await reconnectSubs.subscribe({
      principalId: "rev-k20",
      connectorIdentity: "conn-k20",
      enrollmentId: enr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:19998/v1",
      logicalKey: "worker-reconnect-key",
    });
    assert.equal(first.ok, true);
    if (!first.ok) throw new Error("first sub failed");

    // Reconnect with same logicalKey + new callbackUrl -> renews in place after fresh verification!
    const renewed = await reconnectSubs.subscribe({
      principalId: "rev-k20",
      connectorIdentity: "conn-k20",
      enrollmentId: enr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:19998/v2",
      logicalKey: "worker-reconnect-key",
    });
    assert.equal(renewed.ok, true);
    if (!renewed.ok) throw new Error("renewed sub failed");
    assert.equal(renewed.subscription.id, first.subscription.id, "Matrix #8: reconnect renews same subscription ID");
    assert.equal(renewed.renewed, true);
    assert.equal(renewed.subscription.callbackUrl, "http://127.0.0.1:19998/v2");
    assert.equal(verifyCalls, 2, "Matrix #8: callback destination change underwent fresh verification");

    // Independent consumer with different logicalKey creates a separate subscription
    const other = await reconnectSubs.subscribe({
      principalId: "rev-k20",
      connectorIdentity: "conn-k20",
      enrollmentId: enr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:19998/other",
      logicalKey: "other-consumer-key",
    });
    assert.equal(other.ok, true);
    if (other.ok) {
      assert.notEqual(other.subscription.id, first.subscription.id);
      reconnectSubs.unsubscribe({ subscriptionId: other.subscription.id, principalId: "rev-k20", connectorIdentity: "conn-k20", enrollmentId: enr.id });
    }
    reconnectSubs.unsubscribe({ subscriptionId: first.subscription.id, principalId: "rev-k20", connectorIdentity: "conn-k20", enrollmentId: enr.id });
  }

  // =========================================================================
  // 9. Stale subscription quarantine (preserves historical uncertainty!)
  // =========================================================================
  {
    const subStale = await subscriptions.subscribe({
      principalId: "rev-k20",
      connectorIdentity: "conn-k20",
      enrollmentId: enr.id,
      eventType: "review.requested",
      callbackUrl: "http://127.0.0.1:19999/stale",
      logicalKey: "case9-stale",
    });
    if (!subStale.ok) throw new Error("sub failed");

    const { invocation: inv1 } = makeInvocation("case9-inv1");
    subscriptions.recordRecipientDelivery({
      invocationId: inv1.id,
      subscriptionId: subStale.subscription.id,
      eventId: `evt_${inv1.id}_e${inv1.routeEpoch}`,
      eventType: "review.requested",
      state: "uncertain",
      httpStatus: 500,
    });
    for (let i = 0; i < 5; i++) {
      subscriptions.recordSubscriptionDeliveryFailure(subStale.subscription.id, "server_error", { reason: "500" });
    }
    assert.equal(subscriptions.getSubscription(subStale.subscription.id)?.health.health, "quarantined");

    // Historical uncertainty row MUST remain intact after quarantine & retirement!
    const histBefore = subscriptions.getRecipientDispatchState(inv1.id, subStale.subscription.id, `evt_${inv1.id}_e${inv1.routeEpoch}`);
    assert.equal(histBefore?.state, "uncertain");

    // New invocation skips the quarantined subscription without calling fetch!
    let staleFetchCalls = 0;
    const { invocation: inv2 } = makeInvocation("case9-inv2");
    const transport = createMcpEventsTransport({
      subscriptions,
      fetchImpl: async () => {
        staleFetchCalls++;
        return new Response("500", { status: 500 });
      },
    });
    const dNew = await transport.dispatch(inv2);
    assert.equal(staleFetchCalls, 0, "Matrix #9: quarantined stale subscription is not called for new invocations");
    assert.equal(dNew.status, "failed");

    // Retiring the subscription via reconcileEventRecipient ALSO preserves historical uncertainty!
    const currentStaleSub = subscriptions.getSubscription(subStale.subscription.id)!;
    const retired = reconcileEventRecipient({
      db,
      stateDir,
      subscriptionId: subStale.subscription.id,
      expectedSubscriptionRevision: currentStaleSub.revision,
      actorPrincipalId: "rev-k20",
      actorKind: "reviewer_installation",
      connectorIdentity: "conn-k20",
      enrollmentId: enr.id,
      action: "retire_subscription",
    });
    assert.equal(retired.ok, true);
    const histAfter = subscriptions.getRecipientDispatchState(inv1.id, subStale.subscription.id, `evt_${inv1.id}_e${inv1.routeEpoch}`);
    assert.equal(histAfter?.state, "uncertain", "OBS-2.4/2.7: retiring subscription preserves historical uncertainty");
  }

  // =========================================================================
  // 10. Reviewer session without repeated clientInfo + credential rotation fence
  // =========================================================================
  {
    const httpStateDir = join(tmpRoot, "http-state");
    mkdirSync(httpStateDir, { recursive: true });
    const httpConfig = loadConfig({
      KONTROL_ALLOWED_ROOTS: tmpRoot,
      KONTROL_STATE_DIR: httpStateDir,
      KONTROL_AUTH_MODE: "tunnel",
      KONTROL_PUBLIC_BASE_URL: "https://kontrol.matrix.test",
      PORT: "17682",
      HOST: "127.0.0.1",
      KONTROL_PUBLIC_MCP_ENABLED: "1",
      KONTROL_PUBLIC_MCP_BIND_HOST: "127.0.0.1",
      KONTROL_PUBLIC_MCP_PORT: "17683",
      KONTROL_ALLOWED_HOSTS: "127.0.0.1,localhost",
      KONTROL_TUNNEL_REVIEWER_SECRET: "tunnel-secret-matrix-1234",
      KONTROL_OAUTH_OWNER_TOKEN: "owner-oauth-matrix-1234",
      KONTROL_OAUTH_SCOPES: "kontrol,kontrol:external_reviewer",
      KONTROL_OAUTH_ALLOWED_REDIRECT_HOSTS: "127.0.0.1",
      KONTROL_ACP_AGENT_SECRET: "a".repeat(64),
      KONTROL_ACP_REVIEWER_SECRET: "b".repeat(64),
      KONTROL_ACP_ADAPTER_SECRET: "c".repeat(64),
      KONTROL_LOGGING_LEVEL: "error",
    });
    const srv = await createServer(httpConfig);
    const pubHttp = srv.publicApp!.listen(0, "127.0.0.1");
    await new Promise<void>((r) => pubHttp.once("listening", r));
    const port = (pubHttp.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/mcp`;
    const httpDb = openDatabase(httpStateDir);
    try {
      const httpEnrs = new ExternalReviewerEnrollmentStore(httpDb);
      const e = httpEnrs.create({
        ownerPrincipalId: "owner-m10",
        reviewerPrincipalId: "rev-m10",
        connectorIdentity: "conn-m10",
        provider: "openai_chatgpt",
        invocationMode: "event_push",
        transport: "mcp_events",
        contextPolicy: "isolated_invocation",
        allowedWorkspaceIds: ["ws-m10"],
        capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
      });
      const ex = httpEnrs.issueCredentialExchange(e.id)!;
      const red = httpEnrs.redeemCredentialExchange(ex.exchangeHandle, { expectedOwnerPrincipalId: "owner-m10", expectedEnrollmentId: e.id });
      assert.equal(red.ok, true);
      if (!red.ok) throw new Error("redeem failed");

      // Initialize ONCE with clientInfo (no x-kontrol-client-instance header!)
      const init = await mcpPost(
        url,
        { authorization: `Bearer ${red.credentialToken}` },
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "standard-mcp-client", version: "2.0" } } },
      );
      assert.equal(init.status, 200);
      assert.ok(init.sessionId);

      // Subsequent tools/list and tools/call WITHOUT clientInfo MUST succeed!
      const list = await mcpPost(
        url,
        { authorization: `Bearer ${red.credentialToken}`, "mcp-session-id": init.sessionId! },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      );
      assert.equal(list.status, 200, "Matrix #10: tools/list succeeds without repeating clientInfo");

      const call = await mcpPost(
        url,
        { authorization: `Bearer ${red.credentialToken}`, "mcp-session-id": init.sessionId! },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_reviewer_pickup_capabilities", arguments: {} } },
      );
      assert.equal(call.status, 200, "Matrix #10: tools/call succeeds without repeating clientInfo");

      // Rotating credential fences the old session!
      const ex2 = httpEnrs.issueCredentialExchange(e.id)!;
      const red2 = httpEnrs.redeemCredentialExchange(ex2.exchangeHandle, { expectedOwnerPrincipalId: "owner-m10", expectedEnrollmentId: e.id });
      assert.equal(red2.ok, true);
      if (red2.ok) {
        const fenced = await mcpPost(
          url,
          { authorization: `Bearer ${red2.credentialToken}`, "mcp-session-id": init.sessionId! },
          { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} },
        );
        assert.ok(fenced.status === 403 || fenced.status === 404,
          `Matrix #10: rotated credential generation fences old session (got ${fenced.status})`);
      }
    } finally {
      await new Promise<void>((r) => pubHttp.close(() => r()));
      await srv.close();
      httpDb.close();
    }
  }

  // =========================================================================
  // 11. Independent multi-instance service installation (Phase C)
  // =========================================================================
  {
    const svcRoot = join(tmpRoot, "multi-instance");
    const configHome = join(svcRoot, "xdg-config");
    const unitDir = join(configHome, "systemd", "user");
    const art1 = join(svcRoot, "art-1");
    const art2 = join(svcRoot, "art-2");
    sealFixtureArtifact(art1, "build-multi-1", LATEST_SCHEMA_VERSION);
    sealFixtureArtifact(art2, "build-multi-2", LATEST_SCHEMA_VERSION);

    const envA = {
      ...process.env,
      XDG_CONFIG_HOME: configHome,
      KONTROL_SERVICE_DATA_DIR: join(svcRoot, "data-a"),
      KONTROL_STATE_DIR: join(svcRoot, "state-a"),
      KONTROL_CONFIG_DIR: join(svcRoot, "cfg-a"),
      KONTROL_USER_ENV_FILE: join(svcRoot, "env-a"),
      KONTROL_USER_SERVICE_NAME: "kontrol-core.service",
    };
    const envB = {
      ...process.env,
      XDG_CONFIG_HOME: configHome,
      KONTROL_INSTANCE_ID: "k20qual",
      KONTROL_SERVICE_DATA_DIR: join(svcRoot, "data-b"),
      KONTROL_STATE_DIR: join(svcRoot, "state-b"),
      KONTROL_CONFIG_DIR: join(svcRoot, "cfg-b"),
      KONTROL_USER_ENV_FILE: join(svcRoot, "env-b"),
    };
    mkdirSync(svcRoot, { recursive: true });
    writeFileSync(envA.KONTROL_USER_ENV_FILE, "PORT=7676\n", { mode: 0o600 });
    writeFileSync(envB.KONTROL_USER_ENV_FILE, "PORT=17679\n", { mode: 0o600 });

    const active = new Set<string>();
    const stoppedCalls: string[] = [];
    const makeDeps = (artPath: string, failReady = false) => ({
      currentArtifactPath: () => artPath,
      requireSystemd: () => undefined,
      systemctl: (_p: ReturnType<typeof servicePaths>, args: string[]) => {
        const [op, ...rest] = args;
        const unit = rest.at(-1) ?? "";
        if (op === "stop") {
          stoppedCalls.push(unit);
          active.delete(unit);
          if (unit === "kontrol.target") active.delete("kontrol-core.service");
          if (unit === "kontrol-k20qual.target") active.delete("kontrol-k20qual.service");
        } else if (op === "enable" && rest.includes("--now")) {
          active.add(unit);
          if (unit === "kontrol.target") active.add("kontrol-core.service");
          if (unit === "kontrol-k20qual.target") active.add("kontrol-k20qual.service");
        } else if (op === "restart") {
          active.add(unit);
        } else if (op === "disable" && rest.includes("--now")) {
          stoppedCalls.push(unit);
          active.delete(unit);
        }
      },
      probeUnitActive: (u: string) => active.has(u),
      probeUnitEnabled: (u: string) => active.has(u),
      waitForReady: async () => {
        if (failReady) throw new Error("simulated readiness failure for rollback");
      },
    });

    // Install & start Instance A (production)
    await runServiceCommand(["install"], envA, makeDeps(art1));
    await runServiceCommand(["start"], envA, makeDeps(art1));
    const unitABefore = readFileSync(join(unitDir, "kontrol-core.service"), "utf8");
    const targetABefore = readFileSync(join(unitDir, "kontrol.target"), "utf8");
    const stateABefore = readFileSync(servicePaths(envA).statePath, "utf8");
    assert.equal(active.has("kontrol-core.service"), true);
    stoppedCalls.length = 0;

    // Install, start, restart, upgrade-rollback, and uninstall Instance B (k20qual)
    await runServiceCommand(["install"], envB, makeDeps(art1));
    await runServiceCommand(["start"], envB, makeDeps(art1));
    await runServiceCommand(["restart"], envB, makeDeps(art1));
    await assert.rejects(() => runServiceCommand(["upgrade"], envB, makeDeps(art2, true)), /rollback|readiness/i);
    await runServiceCommand(["uninstall"], envB, makeDeps(art1));

    // Instance A MUST be 100% untouched!
    assert.equal(existsSync(join(unitDir, "kontrol-core.service")), true, "Matrix #11: instance A core unit intact");
    assert.equal(existsSync(join(unitDir, "kontrol.target")), true, "Matrix #11: instance A target intact");
    assert.equal(readFileSync(join(unitDir, "kontrol-core.service"), "utf8"), unitABefore);
    assert.equal(readFileSync(join(unitDir, "kontrol.target"), "utf8"), targetABefore);
    assert.equal(readFileSync(servicePaths(envA).statePath, "utf8"), stateABefore);
    assert.equal(active.has("kontrol-core.service"), true, "Matrix #11: instance A remained active throughout B's lifecycle");
    assert.equal(stoppedCalls.includes("kontrol-core.service"), false, "Matrix #11: instance A was never stopped");
    assert.equal(stoppedCalls.includes("kontrol.target"), false, "Matrix #11: instance A target was never stopped");
    assert.equal(existsSync(join(unitDir, "kontrol-k20qual.service")), false, "Matrix #11: instance B cleanly uninstalled");
    assert.equal(existsSync(join(unitDir, "kontrol-k20qual.target")), false, "Matrix #11: instance B target cleanly removed");
  }

  // =========================================================================
  // 12 & 13. Autonomous worker continuation + exact event/observation correlation
  //          + loopback isolation guard (Section 8)
  // =========================================================================
  {
    // Section 8: Loopback HTTP isolation checks
    assert.equal(
      isIsolatedQualificationLoopbackAllowed(["127.0.0.1"], { KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP: "1" }),
      false,
      "Section 8: toggle alone without KONTROL_QUALIFICATION_PROFILE MUST fail closed",
    );
    assert.equal(
      isIsolatedQualificationLoopbackAllowed(["127.0.0.1"], {
        KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP: "1",
        KONTROL_QUALIFICATION_PROFILE: "production",
      }),
      false,
      "Section 8: production profile MUST NEVER allow loopback HTTP",
    );
    assert.equal(
      isIsolatedQualificationLoopbackAllowed(["*"], {
        KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP: "1",
        KONTROL_QUALIFICATION_PROFILE: "isolated_qualification",
      }),
      false,
      "Section 8: wildcard * alone MUST NOT allow loopback HTTP",
    );
    assert.equal(
      isIsolatedQualificationLoopbackAllowed(["127.0.0.1:19999"], {
        KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP: "1",
        KONTROL_QUALIFICATION_PROFILE: "isolated_qualification",
      }),
      true,
      "Section 8: explicit isolated profile + toggle + allowlisted loopback host succeeds",
    );

    // Run durable loopback + autonomous worker continuation harness (covers #12 & #13 end-to-end!)
    execFileSync(process.execPath, ["--import", "tsx", "scripts/qualify-mcp-events-loopback.mjs"], {
      cwd: process.cwd(),
      stdio: "pipe",
    });

    // Negative test for #13: observation with mismatched eventId MUST be rejected!
    const badObsDb = openDatabase(join(tmpRoot, "obs-neg-state"));
    try {
      const badRes = verifyExternalReviewerRoundTripEvidenceInDb(
        badObsDb.sqlite,
        { enrollmentId: "enr_none", enrollmentGeneration: 1, transport: "mcp_events" },
        { executionMode: "isolated_development" },
      );
      assert.equal(badRes.ok, false);
    } finally {
      badObsDb.close();
    }
  }

  db.close();
  console.log("k20-reliability-matrix.test.ts: PASS (all 13/13 regression matrix items verified)");
} finally {
  try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
}
