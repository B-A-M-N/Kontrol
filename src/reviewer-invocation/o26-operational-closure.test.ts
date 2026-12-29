/**
 * O26-001 through O26-010 — Operational Routing, Evidence Integrity, Event
 * Emission Atomicity, Promotion Identity Binding, and Residual Recovery Regressions.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { createAgentRegistryManager } from "../acp-registry.js";
import type { BridgeConfig } from "../bridge/context.js";
import { reconcileHandoffContinuations } from "../bridge/handoff-reconciliation.js";
import type { LiveWaiterRegistry } from "../bridge/shared.js";
import { createContinuationManager } from "../continuation.js";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore } from "../event-log.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createReviewerInvocationBroker } from "./broker.js";
import {
  AUTHORITATIVE_EVENT_COVERAGE_MATRIX,
  projectInvocationActivationStages,
} from "./event-classification.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import {
  ensureProviderInstallationPromotionTable,
  recordProviderInstallationPromotion,
  resolveInstallationConfigIdentity,
  resolveInstallationReadiness,
} from "./providers/installation-readiness.js";
import type { ReviewerInvocation } from "./types.js";

function makeWaiters(): LiveWaiterRegistry {
  return { add: () => "w", remove: () => false, has: () => false };
}

async function startMockPeerAdapter(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void) {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: String(err) }));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

describe("O26 Operational & Residual Recovery Closure", () => {
  it("O26-001 & O26-005: production broker admission blocks notification-only autonomous routes and enforces build + credential generation binding", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kontrol-o26-broker-"));
    const db = openDatabase(dir);
    try {
      const outbox = createDispatchOutbox(db);
      const invocations = new ReviewerInvocationStore(db);
      const now = new Date().toISOString();

      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws_o26', ?, 'active', 'checkout', ?, ?)").run(dir, now, now);
      db.sqlite.prepare("insert into work_sessions (id, workspace_session_id, status, submitted_by, created_at, updated_at) values ('wsess_o26', 'ws_o26', 'review', 'owner', ?, ?)").run(now, now);

      // O26-001: Slack notification-only adapter configured with executionAuthorization=true MUST be blocked in production broker dispatch
      db.sqlite.prepare("insert into reviewer_transport_configs (id, owner_principal_id, kind, provider_adapter_id, config_json, status, created_at, updated_at) values ('tc_slack_exec', 'owner', 'https_webhook', 'slack_notification', ?, 'active', ?, ?)").run(
        JSON.stringify({ executionAuthorization: "external_execution", endpointRef: "https://slack.com/api/chat.postMessage", credentialRef: "cred_slack", slackTeamId: "T1", channelId: "C1", triggerMode: "notification_only" }),
        now,
        now,
      );
      db.sqlite.prepare("insert into external_reviewer_enrollments (id, owner_principal_id, reviewer_principal_id, connector_identity, provider, invocation_mode, transport, transport_config_id, status, generation, allowed_workspace_ids_json, capabilities_json, created_at, updated_at) values ('enr_slack_exec', 'owner', 'rev-1', 'conn-1', 'slack', 'event_push', 'https_webhook', 'tc_slack_exec', 'active', 1, '[\"ws_o26\"]', '[\"claim_review\"]', ?, ?)").run(now, now);
      db.sqlite.prepare("insert into review_routes (id, work_session_id, owner_principal_id, owner_context_id, status, route_epoch, enrollment_id, created_at, updated_at) values ('route_slack', 'wsess_o26', 'owner', 'ctx', 'active', 1, 'enr_slack_exec', ?, ?)").run(now, now);

      const broker = createReviewerInvocationBroker({
        db,
        invocations,
        dispatchOutbox: outbox,
        transports: {},
        currentBuildId: "build_v2",
        resolveCredentialGeneration: () => 2,
      });
      const enqSlack = broker.enqueue({
        routeId: "route_slack",
        routeEpoch: 1,
        resourceKind: "review",
        resourceId: "sub_slack_1",
        resourceRevision: 1,
        workSessionId: "wsess_o26",
        workspaceSessionId: "ws_o26",
        submissionId: "sub_slack_1",
        reviewEpoch: 1,
        packetSha256: "a".repeat(64),
        enrollmentId: "enr_slack_exec",
        invocationMode: "event_push",
        transport: "https_webhook",
        contextPolicy: "isolated_invocation",
      });
      const resSlack = await broker.dispatch(enqSlack.invocation.id);
      assert.equal(resSlack.outcome.status, "blocked_auth");
      assert.equal(resSlack.outcome.code, "provider_notification_only", "O26-001: production broker must reject notification-only adapter for autonomous execution");

      // O26-005: Promoted installation bound to build_v1 / credGen 1 MUST fail when runtime build or credential generation changes
      db.sqlite.prepare("insert into reviewer_transport_configs (id, owner_principal_id, kind, provider_adapter_id, config_json, status, created_at, updated_at) values ('tc_prom', 'owner', 'https_webhook', 'generic_webhook', ?, 'active', ?, ?)").run(
        JSON.stringify({ executionAuthorization: "external_execution", endpointRef: "https://hooks.example.test/exec", credentialRef: "cred_prom" }),
        now,
        now,
      );
      db.sqlite.prepare("insert into external_reviewer_enrollments (id, owner_principal_id, reviewer_principal_id, connector_identity, provider, invocation_mode, transport, transport_config_id, status, generation, allowed_workspace_ids_json, capabilities_json, created_at, updated_at) values ('enr_prom', 'owner', 'rev-2', 'conn-2', 'generic', 'event_push', 'https_webhook', 'tc_prom', 'active', 1, '[\"ws_o26\"]', '[\"claim_review\"]', ?, ?)").run(now, now);
      db.sqlite.prepare("insert into work_sessions (id, workspace_session_id, status, submitted_by, created_at, updated_at) values ('wsess_o26_2', 'ws_o26', 'review', 'owner', ?, ?)").run(now, now);
      db.sqlite.prepare("insert into review_routes (id, work_session_id, owner_principal_id, owner_context_id, status, route_epoch, enrollment_id, created_at, updated_at) values ('route_prom', 'wsess_o26_2', 'owner', 'ctx', 'active', 1, 'enr_prom', ?, ?)").run(now, now);
      db.sqlite.prepare(`
        insert into runtime_qualification_receipts (
          id, kind, build_id, server_version, tool_surface_version, subject_fingerprint,
          evidence_json, evidence_sha256, status, assurance_class, contract_version, created_at
        ) values ('rq_o26_1', 'external_reviewer_round_trip', 'build_v1', '1.0.4', 't1', 'fp1', ?, 'deadbeef', 'passed', 'deployment_qualification', 1, ?)
      `).run(JSON.stringify({ verifiedTransportConfigId: "tc_prom" }), now);

      ensureProviderInstallationPromotionTable(db.sqlite);
      const iden = resolveInstallationConfigIdentity(db.sqlite, "tc_prom")!;
      recordProviderInstallationPromotion(db.sqlite, {
        providerAdapterId: "generic_webhook",
        transportConfigId: "tc_prom",
        transportConfigRevision: iden.revision,
        credentialRefId: "cred_prom",
        credentialGeneration: 1,
        buildId: "build_v1",
        qualificationReceiptId: "rq_o26_1",
        authorizedByPrincipalId: "owner",
        promotedAt: now,
      });

      // Strict readiness rejects missing identity binding
      const missingIdentity = resolveInstallationReadiness(db.sqlite, {
        providerAdapterId: "generic_webhook",
        transportConfigId: "tc_prom",
        requireIdentityBinding: true,
      });
      assert.equal(missingIdentity.operationallyQualified, false, "O26-005: strict readiness must fail closed when build/cred identity unavailable");

      // Broker on build_v2 / credGen 2 rejects promotion bound to build_v1 / credGen 1
      const enqProm = broker.enqueue({
        routeId: "route_prom",
        routeEpoch: 1,
        resourceKind: "review",
        resourceId: "sub_prom_1",
        resourceRevision: 1,
        workSessionId: "wsess_o26_2",
        workspaceSessionId: "ws_o26",
        submissionId: "sub_prom_1",
        reviewEpoch: 1,
        packetSha256: "b".repeat(64),
        enrollmentId: "enr_prom",
        invocationMode: "event_push",
        transport: "https_webhook",
        contextPolicy: "isolated_invocation",
      });
      const resProm = await broker.dispatch(enqProm.invocation.id);
      assert.equal(resProm.outcome.status, "blocked_auth");
      assert.equal(resProm.outcome.code, "installation_not_promoted");
    } finally {
      db.close();
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
    }
  });

  it("O26-002: missing adapterCapabilities defaults fail-closed and scheduled_pull is separate from transportAccepted", () => {
    const now = new Date().toISOString();
    const baseInv: ReviewerInvocation = {
      id: "inv_o26_2",
      routeId: "r1",
      routeEpoch: 1,
      resourceKind: "review",
      resourceRevision: 1,
      workSessionId: "ws1",
      workspaceSessionId: "wss1",
      protocol: "kontrol.review-browser-prompt.v1",
      purpose: "review_loop",
      invocationMode: "event_push",
      transport: "https_webhook",
      contextPolicy: "isolated_invocation",
      state: "accepted",
      revision: 1,
      claimGeneration: 0,
      recoveryAttempts: 0,
      externalExecutionId: "exec-99",
      acceptedAt: now,
      createdAt: now,
      updatedAt: now,
    };

    // Omitted adapterCapabilities MUST NOT default to true
    const noCaps = projectInvocationActivationStages({ invocation: baseInv, providerContractVerified: true });
    assert.equal(noCaps.providerExecutionAccepted, false, "O26-002: missing adapterCapabilities must default false");

    // scheduled_pull sets scheduledPullAvailable=true and transportAccepted=false
    const pull = projectInvocationActivationStages({
      invocation: { ...baseInv, transport: "scheduled_pull", invocationMode: "scheduled_pull", dispatchedAt: now },
    });
    assert.equal(pull.scheduledPullAvailable, true);
    assert.equal(pull.transportAccepted, false, "O26-002: pull availability is not outbound transport acceptance");
  });

  it("O26-003: transaction-backed workflow emission creates reviewer_invocations + reviewer.invocation.ready outbox atomically and rolls back on failure", async () => {
    // Verify all sourceModule entries in AUTHORITATIVE_EVENT_COVERAGE_MATRIX exist on disk
    for (const entry of AUTHORITATIVE_EVENT_COVERAGE_MATRIX) {
      assert.equal(existsSync(resolve(process.cwd(), entry.sourceModule)), true, `matrix module exists: ${entry.sourceModule}`);
    }

    const dir = mkdtempSync(join(tmpdir(), "kontrol-o26-emit-"));
    const db = openDatabase(dir);
    try {
      const workSessions = createWorkSessionManager(db);
      const agentRegistry = createAgentRegistryManager(db);
      const continuations = createContinuationManager(db);
      const eventStore = createEventStore(db);
      const outbox = createDispatchOutbox(db);
      const reviewRoutes = createReviewRouteStore(db, { dispatchOutbox: outbox });
      const workflow = createReviewWorkflowService({
        db,
        workSessions,
        agentRegistry,
        continuationManager: continuations,
        eventStore,
        dispatchOutbox: outbox,
        reviewRoutes,
      });

      const now = new Date().toISOString();
      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws_emit', ?, 'active', 'checkout', ?, ?)").run(dir, now, now);
      const sess = workSessions.create({ workspaceSessionId: "ws_emit", submittedBy: "owner" });
      db.sqlite.prepare(`
        insert into review_routes (
          id, work_session_id, owner_principal_id, owner_context_id, status,
          mode, delivery_transport, reviewer_transport, invocation_mode, context_policy,
          route_epoch, enrollment_id, max_review_rounds, created_at, updated_at
        ) values (
          'route_emit_1', ?, 'owner', 'ctx-1', 'active',
          'isolated_per_round', 'mcp_events', 'mcp_events', 'event_push', 'isolated_invocation',
          1, 'enr_emit_1', 3, ?, ?
        )
      `).run(sess.id, now, now);

      db.sqlite.prepare(`
        insert into review_threads (
          id, route_id, route_epoch, work_session_id, owner_principal_id, status, max_rounds, created_at
        ) values (
          'thread_emit_1', 'route_emit_1', 1, ?, 'owner', 'active', 3, ?
        )
      `).run(sess.id, now);

      // Fault-injected rollback: ZERO invocation and ZERO outbox rows committed
      await assert.rejects(
        () => workflow.submitForReview({
          workSessionId: sess.id,
          diff: "+fail\n",
          diffSha256: createHash("sha256").update("+fail\n").digest("hex"),
          snapshotKind: "git",
          snapshotRef: "snap-fail",
          invocationOrigin: "client",
          onTransactionStage: (stage) => {
            if (stage === "after_submission_insert") throw new Error("injected_tx_abort");
          },
        }),
        /injected_tx_abort/,
      );
      const afterAbortOutbox = db.sqlite.prepare("select count(*) as n from dispatch_outbox where event_type = 'reviewer.invocation.ready'").get() as { n: number };
      const afterAbortInv = db.sqlite.prepare("select count(*) as n from reviewer_invocations").get() as { n: number };
      assert.equal(afterAbortOutbox.n, 0, "aborted tx must emit zero outbox events");
      assert.equal(afterAbortInv.n, 0, "aborted tx must persist zero invocations");

      // Committed submission: exact reviewer.invocation.ready outbox event + invocation committed
      const sub = await workflow.submitForReview({
        workSessionId: sess.id,
        diff: "+ok\n",
        diffSha256: createHash("sha256").update("+ok\n").digest("hex"),
        snapshotKind: "git",
        snapshotRef: "snap-ok",
        invocationOrigin: "client",
      });
      assert.ok(sub.submissionId);
      const committedOutbox = db.sqlite.prepare("select event_type from dispatch_outbox where event_type = 'reviewer.invocation.ready'").all();
      const committedInv = db.sqlite.prepare("select id from reviewer_invocations where work_session_id = ?").all(sess.id);
      assert.equal(committedOutbox.length, 1, "O26-003: submission emits exact reviewer.invocation.ready outbox event");
      assert.equal(committedInv.length, 1, "O26-003: submission persists durable reviewer invocation");
    } finally {
      db.close();
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
    }
  });

  it("O26-007, O26-008, O26-009, O26-010: contradictory lookup, run CAS rollback, mandatory reconciliation fence, and missing required continuation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kontrol-o26-rec-"));
    const db = openDatabase(dir);
    let mockAgentId = "";
    let onLookup: (() => void) | undefined;
    let lookupBody: Record<string, unknown> = { authoritatively_unstarted: true };
    const adapter = await startMockPeerAdapter((_req, res) => {
      if (onLookup) {
        const cb = onLookup;
        onLookup = undefined;
        cb();
      }
      res.setHeader("content-type", "application/json");
      if (mockAgentId) res.setHeader("x-kontrol-agent-id", mockAgentId);
      res.end(JSON.stringify(lookupBody));
    });
    try {
      const workSessions = createWorkSessionManager(db);
      const agentRegistry = createAgentRegistryManager(db);
      const continuations = createContinuationManager(db);
      const eventStore = createEventStore(db);
      const outbox = createDispatchOutbox(db);
      const workflow = createReviewWorkflowService({
        db,
        workSessions,
        agentRegistry,
        continuationManager: continuations,
        eventStore,
        dispatchOutbox: outbox,
      });
      const now = new Date().toISOString();
      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws_r', ?, 'active', 'checkout', ?, ?)").run(dir, now, now);
      const agent = agentRegistry.register({ name: "peer-o26", url: adapter.url, role: "agent" });
      mockAgentId = agent.id;

      const bridgeConfig = {
        db,
        workSessions,
        agentRegistry,
        continuationManager: continuations,
        eventStore,
        dispatchOutbox: outbox,
        adapterSecret: "o26-sec",
      } as unknown as BridgeConfig;
      const ctx = { config: bridgeConfig, liveWaiters: makeWaiters(), dispatcherId: "disp-A" };

      // O26-007: Lookup starts on uncertain attempt; another path marks attempt accepted; delayed lookup returns unstarted -> MUST NOT allow retry_safe!
      {
        const s = workSessions.create({ workspaceSessionId: "ws_r", submittedBy: "worker" });
        const run = agentRegistry.createRun({ agentName: "peer-o26", agentId: agent.id, workspaceSessionId: "ws_r", workSessionId: s.id, status: "dispatch_uncertain" });
        agentRegistry.beginDispatchAttempt({ key: "disp-o26-007", runId: run.runId, agentId: agent.id, attemptNumber: 1 });
        agentRegistry.updateDispatchAttempt("disp-o26-007", { status: "uncertain" });
        const cont = continuations.create({ sessionId: s.id, reviewId: "fb-007", feedbackEventId: "evt-007", verdict: "changes_requested" });
        continuations.claim("disp-A", { id: cont.id });
        continuations.markReconciliationRequired({
          id: cont.id,
          claimOwner: "disp-A",
          targetRunId: run.runId,
          reason: "uncertain",
          acceptedAttemptNumber: 1,
          acceptedDispatchKey: "disp-o26-007",
        });

        lookupBody = { authoritatively_unstarted: true };
        onLookup = () => {
          agentRegistry.updateDispatchAttempt("disp-o26-007", { status: "accepted", remoteRunId: "rem-already-started" });
        };
        await reconcileHandoffContinuations(ctx);

        assert.equal(continuations.get(cont.id)?.status, "reconciliation_required", "O26-007: contradictory unstarted lookup must NEVER unlock retry_safe on accepted attempt");
        assert.equal(agentRegistry.getDispatchAttemptByIdempotencyKey("disp-o26-007")?.status, "accepted");
        const conflicts = eventStore.getEventsForSession(s.id).filter((e) => e.type === "continuation.reconciliation_conflict");
        assert.equal(conflicts.length, 1, "O26-007: contradictory observation recorded durably");
      }

      // O26-008: Failed updateRunIfCurrent CAS rolls back continuation resolution while preserving Operation A attempt evidence
      {
        const s = workSessions.create({ workspaceSessionId: "ws_r", submittedBy: "worker" });
        const run = agentRegistry.createRun({ agentName: "peer-o26", agentId: agent.id, workspaceSessionId: "ws_r", workSessionId: s.id, status: "dispatch_uncertain" });
        agentRegistry.beginDispatchAttempt({ key: "disp-o26-008", runId: run.runId, agentId: agent.id, attemptNumber: 1 });
        agentRegistry.updateDispatchAttempt("disp-o26-008", { status: "uncertain" });
        const cont = continuations.create({ sessionId: s.id, reviewId: "fb-008", feedbackEventId: "evt-008", verdict: "changes_requested" });
        continuations.claim("disp-A", { id: cont.id });
        continuations.markReconciliationRequired({
          id: cont.id,
          claimOwner: "disp-A",
          targetRunId: run.runId,
          reason: "uncertain",
          acceptedAttemptNumber: 1,
          acceptedDispatchKey: "disp-o26-008",
        });

        const casFailRegistry = { ...agentRegistry, updateRunIfCurrent: () => false };
        const casFailCtx = {
          config: { ...bridgeConfig, agentRegistry: casFailRegistry } as unknown as BridgeConfig,
          liveWaiters: makeWaiters(),
          dispatcherId: "disp-A",
        };
        lookupBody = { accepted: true, status: "running", remote_run_id: "rem-o26-008" };
        await reconcileHandoffContinuations(casFailCtx);

        assert.equal(agentRegistry.getDispatchAttemptByIdempotencyKey("disp-o26-008")?.status, "accepted", "O26-008: Operation A attempt evidence preserved");
        assert.equal(continuations.get(cont.id)?.status, "reconciliation_required", "O26-008: failed run CAS must roll back continuation transition");
        assert.equal(eventStore.getEventsForSession(s.id).filter((e) => e.type === "continuation.delivered").length, 0);
      }

      // O26-009: markReconciliationRequired rejects arbitrary non-authorized statuses (e.g. dispatched)
      {
        const s = workSessions.create({ workspaceSessionId: "ws_r", submittedBy: "worker" });
        const cont = continuations.create({ sessionId: s.id, reviewId: "fb-009", feedbackEventId: "evt-009", verdict: "changes_requested" });
        continuations.claim("disp-A", { id: cont.id });
        continuations.markDelivered({ id: cont.id, expectedStatus: "claimed", claimOwner: "disp-A", targetRunId: "run-009" });
        assert.equal(continuations.markReconciliationRequired({
          id: cont.id,
          claimOwner: "disp-A",
          targetRunId: "run-009",
          reason: "dispatched cannot be overwritten",
          fromStatuses: ["dispatched"],
        }), false, "O26-009: arbitrary extraSafeStatuses bypass removed");
      }

      // O26-010: Missing continuation row for active managed changes_requested feedback -> fail closed (409)
      {
        const s = workSessions.create({ workspaceSessionId: "ws_r", submittedBy: "worker" });
        const run = agentRegistry.createRun({ agentName: "peer-o26", agentId: agent.id, workspaceSessionId: "ws_r", workSessionId: s.id, status: "running" });
        agentRegistry.beginDispatchAttempt({ key: "disp-o26-010", runId: run.runId, agentId: agent.id, attemptNumber: 1 });
        agentRegistry.updateDispatchAttempt("disp-o26-010", { status: "accepted", remoteRunId: "rem-010" });
        const sub1 = await workflow.submitForReview({
          workSessionId: s.id,
          diff: "+r1\n",
          diffSha256: createHash("sha256").update("+r1\n").digest("hex"),
          snapshotKind: "git",
          snapshotRef: "snap-010-1",
          invocationOrigin: "worker",
          producer: { runId: run.runId, attemptNumber: 1, agentId: agent.id, dispatchIdempotencyKey: "disp-o26-010" },
        });
        const fb1 = await workflow.provideFeedback({
          sessionId: s.id,
          submissionId: sub1.submissionId,
          diffSha256: sub1.diffSha256,
          reviewEpoch: sub1.reviewEpoch,
          verdict: "changes_requested",
          comments: "fix",
          invocationOrigin: "authenticated_reviewer",
        });
        // Simulate missing continuation row (persistence/recovery defect)
        db.sqlite.prepare("delete from continuations where id = ?").run(fb1.continuationId);

        await assert.rejects(
          () => workflow.submitForReview({
            workSessionId: s.id,
            diff: "+r2\n",
            diffSha256: createHash("sha256").update("+r2\n").digest("hex"),
            snapshotKind: "git",
            snapshotRef: "snap-010-2",
            invocationOrigin: "worker",
            producer: { runId: run.runId, attemptNumber: 1, agentId: agent.id, dispatchIdempotencyKey: "disp-o26-010" },
          }),
          /requires an active continuation record, but none exists; reconciliation required/i,
        );
      }
    } finally {
      await adapter.close();
      db.close();
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
    }
  });
});
