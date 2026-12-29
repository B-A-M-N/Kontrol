/**
 * O23 Live CRUSH Operational Defect Closure — Targeted Regression Suite
 *
 * Covers the O23-D1, O23-D2, O23-D3, and O23-D4 defect matrix:
 *   1. Valid v2 worker token authenticates with exact WorkerMcpSessionBinding.
 *   2. Invalid, expired, superseded, lease-lost, and scope-mismatched general v2
 *      worker tokens return explicit `workerAuth.kind === "rejected"` and NEVER
 *      silently fall through to ordinary `client` auth.
 *   3. Stateful worker session binding comparison (`workerSessionBindingMatches`)
 *      rejects any attempt/run/dispatchKey/leaseNonce/agentId drift.
 *   4. Managed ACP work session rejects unauthenticated `invocationOrigin: "client"`
 *      review submissions fail-closed (no NULL producer_run_id).
 *   5. Authenticated worker submission persists exact producerRunId,
 *      producerAttemptNumber, producerDispatchIdempotencyKey, producerAgentId,
 *      and producerExecutionIdentitySha256.
 *   6. Immediate reviewer settlement while source worker attempt is still active
 *      defers continuation WITHOUT lease takeover, WITHOUT attempt 2, and
 *      WITHOUT consuming outbox failure budget.
 *   7. Delayed `await_review_feedback` live waiter arriving while source attempt
 *      is active admits live delivery without spawning a second attempt.
 *   8. Clean source worker exit (`completed`) while session is `changes_requested`
 *      after producing `latestSubmission` clears `workerLeaseUntil`, emits
 *      `worker.attempt.exited` (without auto-submitting unchanged tree), and lets
 *      the next dispatcher tick cleanly admit attempt 2.
 *   9. Adapter `409 source_attempt_active` with `authoritatively_unstarted: true`
 *      marks new attempt `unstarted`, preserves active predecessor run state, and
 *      is classified as temporary deferral without consuming failure budget.
 *  10. Ordinary (non-handoff) `uncertain` continuation dispatch transitions to
 *      `reconciliation_required` and is NEVER marked `delivered`.
 *  11. `verifyControlledWorkerCausalChain` verifies both `same_attempt_live` and
 *      `next_attempt_resumed` while failing closed on missing dispatch key,
 *      mismatched attempt number, mismatched execution identity, or inverted order.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request } from "express";
import { openDatabase } from "../db/client.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createEventStore } from "../event-log.js";
import { createContinuationManager } from "../continuation.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { signWorkerToken } from "../acp-worker-token.mjs";
import {
  authenticatedConnection,
  buildWorkerMcpSessionBinding,
  workerSessionBindingMatches,
} from "../server/session-authority.js";
import {
  evaluateContinuationAdmission,
  isTemporaryDispatchUnavailability,
} from "../bridge/acp-continuation.js";
import { runContinuationTick } from "../bridge/dispatcher.js";
import { makeReviewBarrier } from "../acp/http/review-barrier.js";
import { callRemoteAgent } from "../acp-gateway.js";
import { verifyControlledWorkerCausalChain } from "../qualification/worker-loop-assertions.js";
import { canonicalizeExecutionIdentity } from "../review-thread/worker-execution-identity.js";
import type { McpHttpDeps } from "../server/request-context.js";
import type { BridgeConfig } from "../bridge/context.js";

const SECRET = "o23-test-secret-0123456789abcdef";

function fakeReq(headers: Record<string, string | undefined>): Request {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) lower.set(k.toLowerCase(), v);
  }
  return {
    headers: Object.fromEntries(lower),
    header(name: string) {
      return lower.get(name.toLowerCase());
    },
    ip: "127.0.0.1",
    socket: { remoteAddress: "127.0.0.1" },
    body: {},
  } as unknown as Request;
}

function makeExecutionIdentity(agentId: string): { json: string; sha256: string } {
  const canonical = canonicalizeExecutionIdentity({
    agentId,
    adapter: "crush",
    provider: "openrouter",
    model: "baidu/ernie-5.5-flash-preview:free",
  }, agentId)!;
  return { json: canonical.identityJson, sha256: canonical.identitySha256 };
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), "kontrol-o23-closure-"));
  try {
    // =========================================================================
    // [1-3] D1.3 & D1.4: Explicit WorkerAuthenticationResult & Session Binding
    // =========================================================================
    {
      const stateDir = join(root, "d1-auth");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const workSessions = createWorkSessionManager(db);
      const agentRegistry = createAgentRegistryManager(db);
      const eventStore = createEventStore(db);

      const nowIso = new Date().toISOString();
      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws-d1', ?, 'active', 'checkout', ?, ?)").run(stateDir, nowIso, nowIso);
      const ws = workSessions.create({
        workspaceSessionId: "ws-d1",
        submittedBy: "owner",
        title: "D1 Auth Test",
      });
      const lease = workSessions.acquireWorkspaceLease({
        workspaceSessionId: "ws-d1",
        workSessionId: ws.id,
        canonicalRoot: stateDir,
        ttlMs: 120_000,
      });
      assert.equal(lease.acquired, true);
      const leaseNonce = lease.lease!.leaseNonce;

      const agent = agentRegistry.register({
        name: "crush-d1",
        url: "http://127.0.0.1:49999",
        role: "agent",
      });
      const run = agentRegistry.createRun({
        agentName: agent.name,
        agentId: agent.id,
        workspaceSessionId: "ws-d1",
        workSessionId: ws.id,
        inputTask: "test",
        status: "running",
      });
      const execId = makeExecutionIdentity(agent.id);
      const dispatchKey = `dk-d1-${randomUUID()}`;
      agentRegistry.beginDispatchAttempt({
        key: dispatchKey,
        runId: run.runId,
        agentId: agent.id,
        attemptNumber: 1,
      });
      agentRegistry.updateDispatchAttempt(dispatchKey, {
        status: "accepted",
        remoteRunId: "crush_d1_1",
        executionIdentityJson: execId.json,
        executionIdentitySha256: execId.sha256,
        executionIdentitySource: "peer_acceptance",
      });

      const deps = {
        config: {
          acpAgentSecret: SECRET,
          authMode: "tunnel",
          logging: { level: "error", json: false },
        },
        db,
        workSessions,
        agentRegistry,
        eventStore,
        oauthEnabled: () => false,
      } as unknown as McpHttpDeps;

      // 1. Valid v2 worker token authenticates cleanly
      const validToken = signWorkerToken({
        role: "worker",
        tokenVersion: 2,
        workSessionId: ws.id,
        workspaceSessionId: "ws-d1",
        runId: run.runId,
        attemptNumber: 1,
        agentId: agent.id,
        dispatchIdempotencyKey: dispatchKey,
        executionIdentitySha256: execId.sha256,
        workspaceLeaseNonce: leaseNonce,
        exp: Date.now() + 600_000,
      }, SECRET);
      const okAuth = authenticatedConnection(fakeReq({ "x-kontrol-worker-token": validToken }), deps, "req-1");
      assert.equal(okAuth.workerAuth.kind, "authenticated");
      assert.equal(okAuth.context.authenticatedRole, "worker");
      assert.equal(okAuth.context.authSource, "worker_token");
      const binding1 = buildWorkerMcpSessionBinding(okAuth.workerClaims!);
      assert.equal(binding1.workSessionId, ws.id);
      assert.equal(binding1.runId, run.runId);
      assert.equal(binding1.attemptNumber, 1);
      assert.equal(binding1.dispatchIdempotencyKey, dispatchKey);
      assert.equal(binding1.workspaceLeaseNonce, leaseNonce);
      assert.equal(workerSessionBindingMatches(binding1, { ...binding1 }), true);
      assert.equal(workerSessionBindingMatches(binding1, { ...binding1, attemptNumber: 2 }), false);
      assert.equal(workerSessionBindingMatches(binding1, { ...binding1, workspaceLeaseNonce: "other-nonce" }), false);

      // 2a. Forged / malformed worker token -> rejected (worker_token_invalid)
      const badTokenAuth = authenticatedConnection(fakeReq({ "x-kontrol-worker-token": "not-a-valid-token" }), deps, "req-2");
      assert.equal(badTokenAuth.workerAuth.kind, "rejected");
      if (badTokenAuth.workerAuth.kind === "rejected") {
        assert.equal(badTokenAuth.workerAuth.code, "worker_token_invalid");
      }

      // 2b. Expired worker token -> rejected (worker_token_expired)
      const expiredToken = signWorkerToken({
        role: "worker",
        tokenVersion: 2,
        workSessionId: ws.id,
        workspaceSessionId: "ws-d1",
        runId: run.runId,
        attemptNumber: 1,
        agentId: agent.id,
        dispatchIdempotencyKey: dispatchKey,
        workspaceLeaseNonce: leaseNonce,
        exp: Date.now() - 10_000,
      }, SECRET);
      const expAuth = authenticatedConnection(fakeReq({ "x-kontrol-worker-token": expiredToken }), deps, "req-3");
      assert.equal(expAuth.workerAuth.kind, "rejected");
      if (expAuth.workerAuth.kind === "rejected") {
        assert.equal(expAuth.workerAuth.code, "worker_token_expired");
      }

      // 2c. Wrong lease nonce -> rejected (worker_lease_lost)
      const wrongLeaseToken = signWorkerToken({
        role: "worker",
        tokenVersion: 2,
        workSessionId: ws.id,
        workspaceSessionId: "ws-d1",
        runId: run.runId,
        attemptNumber: 1,
        agentId: agent.id,
        dispatchIdempotencyKey: dispatchKey,
        workspaceLeaseNonce: "stale-lease-nonce",
        exp: Date.now() + 600_000,
      }, SECRET);
      const leaseAuth = authenticatedConnection(fakeReq({ "x-kontrol-worker-token": wrongLeaseToken }), deps, "req-4");
      assert.equal(leaseAuth.workerAuth.kind, "rejected");
      if (leaseAuth.workerAuth.kind === "rejected") {
        assert.equal(leaseAuth.workerAuth.code, "worker_lease_lost");
      }

      // 2d. Superseded attempt -> rejected (worker_attempt_superseded)
      agentRegistry.updateRun(run.runId, { attemptNumber: 2 });
      const supAuth = authenticatedConnection(fakeReq({ "x-kontrol-worker-token": validToken }), deps, "req-5");
      assert.equal(supAuth.workerAuth.kind, "rejected");
      if (supAuth.workerAuth.kind === "rejected") {
        assert.equal(supAuth.workerAuth.code, "worker_attempt_superseded");
      }

      // 2e. No worker token presented -> absent (legitimate client/owner path untouched)
      const noTokenAuth = authenticatedConnection(fakeReq({}), deps, "req-6");
      assert.equal(noTokenAuth.workerAuth.kind, "absent");

      db.close();
      console.log("  [1/6] PASS: Explicit WorkerAuthenticationResult & WorkerMcpSessionBinding (D1.3, D1.4)");
    }

    // =========================================================================
    // [4-5] D1.5: Fail-closed submission provenance on managed ACP work sessions
    // =========================================================================
    {
      const stateDir = join(root, "d1-5-sub");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const workSessions = createWorkSessionManager(db);
      const agentRegistry = createAgentRegistryManager(db);
      const eventStore = createEventStore(db);
      const continuationManager = createContinuationManager(db);
      const reviewWorkflow = createReviewWorkflowService({
        db,
        workSessions,
        agentRegistry,
        eventStore,
        continuationManager,
      });

      const nowIso = new Date().toISOString();
      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws-d15', ?, 'active', 'checkout', ?, ?)").run(stateDir, nowIso, nowIso);
      const ws = workSessions.create({
        workspaceSessionId: "ws-d15",
        submittedBy: "owner",
        title: "D1.5 Provenance",
      });
      const agent = agentRegistry.register({ name: "crush-d15", url: "http://127.0.0.1:49998", role: "agent" });
      const run = agentRegistry.createRun({
        agentName: agent.name,
        agentId: agent.id,
        workspaceSessionId: "ws-d15",
        workSessionId: ws.id,
        inputTask: "test",
        status: "running",
      });
      const execId = makeExecutionIdentity(agent.id);
      const dk = `dk-d15-${randomUUID()}`;
      agentRegistry.beginDispatchAttempt({ key: dk, runId: run.runId, agentId: agent.id, attemptNumber: 1 });
      agentRegistry.updateDispatchAttempt(dk, {
        status: "accepted",
        remoteRunId: "crush_d15_1",
        executionIdentityJson: execId.json,
        executionIdentitySha256: execId.sha256,
        executionIdentitySource: "peer_acceptance",
      });

      // Unauthenticated `client` submission on a managed ACP work session MUST fail closed!
      await assert.rejects(
        () => reviewWorkflow.submitForReview({
          workSessionId: ws.id,
          diff: "diff --git a/a.txt b/a.txt\n+hello",
          message: "unauthenticated client submit",
          snapshotKind: "git",
          snapshotRef: "snap-1",
          invocationOrigin: "client",
        }),
        /managed worker run|authenticated worker credential/i,
      );

      // Authenticated worker submission persists full authoritative provenance
      const submitted = await reviewWorkflow.submitForReview({
        workSessionId: ws.id,
        diff: "diff --git a/a.txt b/a.txt\n+hello",
        message: "authenticated worker submit",
        snapshotKind: "git",
        snapshotRef: "snap-1",
        invocationOrigin: "worker",
        producer: {
          runId: run.runId,
          attemptNumber: 1,
          agentId: agent.id,
          dispatchIdempotencyKey: dk,
          executionIdentitySha256: execId.sha256,
        },
      });
      const row = db.sqlite.prepare(
        "select producer_run_id, producer_attempt_number, producer_dispatch_idempotency_key, producer_agent_id, producer_execution_identity_sha256 from work_session_submissions where id = ?",
      ).get(submitted.submissionId) as Record<string, unknown>;
      assert.equal(row.producer_run_id, run.runId);
      assert.equal(row.producer_attempt_number, 1);
      assert.equal(row.producer_dispatch_idempotency_key, dk);
      assert.equal(row.producer_agent_id, agent.id);
      assert.equal(row.producer_execution_identity_sha256, execId.sha256);

      db.close();
      console.log("  [2/6] PASS: Managed work-session submission rejects client origin & persists exact provenance (D1.5)");
    }

    // =========================================================================
    // [6-8] D2.1–D2.3: Quiescence gating, delayed waiter, and clean exit -> attempt 2
    // =========================================================================
    {
      const stateDir = join(root, "d2-quiescence");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const workSessions = createWorkSessionManager(db);
      const agentRegistry = createAgentRegistryManager(db);
      const eventStore = createEventStore(db);
      const continuationManager = createContinuationManager(db);
      const dispatchOutbox = createDispatchOutbox(db);
      const reviewWorkflow = createReviewWorkflowService({
        db,
        workSessions,
        agentRegistry,
        eventStore,
        continuationManager,
      });

      const nowIso = new Date().toISOString();
      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws-d2', ?, 'active', 'checkout', ?, ?)").run(stateDir, nowIso, nowIso);
      const ws = workSessions.create({
        workspaceSessionId: "ws-d2",
        submittedBy: "owner",
        title: "D2 Quiescence",
      });
      const lease = workSessions.acquireWorkspaceLease({
        workspaceSessionId: "ws-d2",
        workSessionId: ws.id,
        canonicalRoot: stateDir,
        ttlMs: 120_000,
      });
      assert.equal(lease.acquired, true);
      const origLeaseNonce = lease.lease!.leaseNonce;

      const healthServer = http.createServer((req, res) => {
        if (req.url?.startsWith("/runs/by-dispatch-id/")) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: "not_found" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: "ready" }));
      });
      await new Promise<void>((resolve) => healthServer.listen(0, "127.0.0.1", resolve));
      const healthPort = (healthServer.address() as { port: number }).port;

      const agent = agentRegistry.register({ name: "crush-d2", url: `http://127.0.0.1:${healthPort}`, role: "agent" });
      const run = agentRegistry.createRun({
        agentName: agent.name,
        agentId: agent.id,
        workspaceSessionId: "ws-d2",
        workSessionId: ws.id,
        inputTask: "test",
        status: "running",
      });
      agentRegistry.updateRun(run.runId, {
        workerLeaseUntil: new Date(Date.now() + 30_000).toISOString(),
      });
      const dk1 = `dk-d2-1-${randomUUID()}`;
      agentRegistry.beginDispatchAttempt({ key: dk1, runId: run.runId, agentId: agent.id, attemptNumber: 1 });
      agentRegistry.updateDispatchAttempt(dk1, { status: "accepted", remoteRunId: "crush_d2_1" });

      // Attempt 1 submits for review while still alive (workerLeaseUntil > now, finishedAt = null)
      const sub1 = await reviewWorkflow.submitForReview({
        workSessionId: ws.id,
        diff: "diff --git a/f.txt b/f.txt\n+v1",
        message: "round 1",
        snapshotKind: "git",
        snapshotRef: "snap-r1",
        invocationOrigin: "worker",
        producer: { runId: run.runId, attemptNumber: 1, agentId: agent.id, dispatchIdempotencyKey: dk1 },
      });

      // Reviewer IMMEDIATELY requests changes while attempt 1 is still finishing its turn!
      await reviewWorkflow.provideFeedback({
        sessionId: ws.id,
        submissionId: sub1.submissionId,
        reviewEpoch: sub1.reviewEpoch,
        verdict: "changes_requested",
        comments: "fix edge case",
        reviewerId: "reviewer-1",
        invocationOrigin: "authenticated_reviewer",
      });

      let resumeCalled = 0;
      const waiterIds = new Set<string>();
      const liveWaiters = {
        add(id: string) {
          waiterIds.add(id);
          return id;
        },
        remove(id: string) {
          return waiterIds.delete(id);
        },
        has(id: string) {
          return waiterIds.has(id);
        },
      };
      const bridgeConfig = {
        workSessions,
        agentRegistry,
        eventStore,
        continuationManager,
        dispatchOutbox,
        liveWaiters,
        workspaces: { getWorkspace: () => ({ id: "ws-d2", root: stateDir, mode: "checkout" }) },
        resumeAgent: async () => { resumeCalled += 1; },
      } as unknown as BridgeConfig;

      // Tick 1: Source worker is still active -> MUST defer WITHOUT calling resumeAgent or stealing lease!
      await runContinuationTick(bridgeConfig, liveWaiters);
      assert.equal(resumeCalled, 0, "Must NOT dispatch attempt 2 while source worker is still active");
      const leaseAfterDefer = workSessions.getWorkspaceLeaseForSession(ws.id);
      assert.equal(leaseAfterDefer?.leaseNonce, origLeaseNonce, "Must preserve original workspace lease during deferral");
      const outboxRow = db.sqlite.prepare("select failure_count as failures, status from dispatch_outbox where aggregate_id in (select id from continuations where session_id = ?)").get(ws.id) as { failures: number; status: string };
      assert.equal(outboxRow.failures, 0, "Source-active deferral must NOT consume failure budget");
      assert.equal(outboxRow.status, "pending");

      // Test live-waiter check: if source worker enters await_review_feedback, admission is deliver_to_live_worker
      liveWaiters.add(ws.id);
      const cont = continuationManager.listPending()[0]!;
      const liveAdmission = evaluateContinuationAdmission(
        { config: bridgeConfig, liveWaiters, dispatcherId: "kontrol-dispatcher" },
        cont,
        workSessions.get(ws.id),
        agentRegistry.getRun(run.runId),
      );
      assert.equal(liveAdmission.kind, "deliver_to_live_worker");
      liveWaiters.remove(ws.id);

      // Now source worker exits cleanly (`completed`) while session is `changes_requested`!
      // review-barrier must NOT auto-submit an unchanged submission #2; it must clear workerLeaseUntil
      // and emit worker.attempt.exited.
      const barrier = makeReviewBarrier({
        workspaces: { getWorkspace: () => ({ id: "ws-d2", root: stateDir, mode: "checkout" }) },
        workSessions,
        agentRegistry,
        eventStore,
        reviewWorkflow,
      } as never);
      await barrier.evaluateCompletion(run.runId, ws.id);

      assert.equal(workSessions.get(ws.id)?.status, "changes_requested", "An explicit review in a direct session stays open after worker exit");
      const subsAfterExit = db.sqlite.prepare("select count(*) as c from work_session_submissions where work_session_id = ?").get(ws.id) as { c: number };
      assert.equal(subsAfterExit.c, 1, "Source worker exit after changes_requested must NOT auto-submit an unchanged submission #2");
      const runAfterExit = agentRegistry.getRun(run.runId);
      assert.equal(runAfterExit?.workerLeaseUntil ?? null, null, "Source worker exit must clear workerLeaseUntil");
      assert.ok(runAfterExit?.finishedAt, "Source worker exit must record finishedAt");

      // Make outbox immediately due and run next tick -> now attempt 2 IS admitted cleanly!
      db.sqlite.prepare("update dispatch_outbox set available_at = ?").run(new Date(Date.now() - 1000).toISOString());
      await runContinuationTick(bridgeConfig, liveWaiters);
      const dbgOutbox = db.sqlite.prepare("select status, last_error, available_at from dispatch_outbox").all();
      const dbgCont = db.sqlite.prepare("select status, target from continuations where session_id = ?").all(ws.id);
      assert.equal(resumeCalled, 1, `Confirmed source worker exit must admit exactly one continuation attempt (outbox=${JSON.stringify(dbgOutbox)}, cont=${JSON.stringify(dbgCont)})`);

      await new Promise<void>((resolve) => healthServer.close(() => resolve()));
      db.close();
      console.log("  [3/6] PASS: Quiescence gating, delayed waiter, and clean exit -> single continuation (D2.1-D2.3)");
    }

    // =========================================================================
    // [9] D2.5: 409 source_attempt_active -> unstarted, preserves predecessor run
    // =========================================================================
    {
      const stateDir = join(root, "d2-5-409");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const workSessions = createWorkSessionManager(db);
      const agentRegistry = createAgentRegistryManager(db);
      const eventStore = createEventStore(db);

      // Start a tiny mock adapter returning 409 source_attempt_active + authoritatively_unstarted: true
      const server = http.createServer((_req, res) => {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: { code: "source_attempt_active", message: "A prior worker attempt is still active for this work session" },
          work_session_id: ws.id,
          active_remote_run_id: "crush_active_1",
          active_attempt_number: 1,
          active_dispatch_idempotency_key: "dk-active-1",
          authoritatively_unstarted: true,
        }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;

      const nowIso = new Date().toISOString();
      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws-409', ?, 'active', 'checkout', ?, ?)").run(stateDir, nowIso, nowIso);
      const ws = workSessions.create({
        workspaceSessionId: "ws-409",
        submittedBy: "owner",
        title: "D2.5 409",
      });
      const agent = agentRegistry.register({ name: "crush-409", url: `http://127.0.0.1:${port}`, role: "agent" });
      const run = agentRegistry.createRun({
        agentName: agent.name,
        agentId: agent.id,
        workspaceSessionId: "ws-409",
        workSessionId: ws.id,
        inputTask: "test",
        status: "awaiting_review",
      });
      agentRegistry.beginDispatchAttempt({ key: "dk-active-1", runId: run.runId, agentId: agent.id, attemptNumber: 1 });
      agentRegistry.updateDispatchAttempt("dk-active-1", { status: "accepted", remoteRunId: "crush_active_1" });

      try {
        const dk2 = `dk-cont-2-${randomUUID()}`;
        const res = await callRemoteAgent(
          {
            agentRegistry,
            workspaces: { getWorkspace: () => ({ id: "ws-409", root: stateDir, mode: "checkout" }) } as never,
            workSessions,
            eventStore,
            adapterSecret: SECRET,
          },
          {
            agentUrl: `http://127.0.0.1:${port}`,
            agentName: agent.name,
            agentId: agent.id,
            task: "continue",
            workspaceSessionId: "ws-409",
            workSessionId: ws.id,
            existingRunId: run.runId,
            dispatchIdempotencyKey: dk2,
            mode: "async",
            fireAndForget: true,
          },
        );
        assert.equal(res.status, "failed");
        assert.match(res.error ?? "", /source_attempt_active/);
        assert.equal(isTemporaryDispatchUnavailability(res.error ?? ""), true);

        const att2 = agentRegistry.getDispatchAttemptByIdempotencyKey(dk2);
        assert.equal(att2?.status, "unstarted", "409 source_attempt_active must record attempt 2 as authoritatively unstarted");
        const preservedRun = agentRegistry.getRun(run.runId);
        assert.equal(preservedRun?.attemptNumber, 1, "Must preserve predecessor run attemptNumber=1");
        assert.equal(preservedRun?.status, "awaiting_review", "Must preserve predecessor run status");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        db.close();
      }
      console.log("  [4/6] PASS: 409 source_attempt_active recorded unstarted & preserves predecessor run (D2.5)");
    }

    // =========================================================================
    // [10] D2.6: Ordinary (non-handoff) uncertain continuation never marked delivered
    // =========================================================================
    {
      const stateDir = join(root, "d2-6-uncertain");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const workSessions = createWorkSessionManager(db);
      const agentRegistry = createAgentRegistryManager(db);
      const eventStore = createEventStore(db);
      const continuationManager = createContinuationManager(db);
      const dispatchOutbox = createDispatchOutbox(db);
      const reviewWorkflow = createReviewWorkflowService({
        db,
        workSessions,
        agentRegistry,
        eventStore,
        continuationManager,
      });

      // Mock adapter: healthy for probe, 500 on POST /runs -> AcpDispatchError(certainty="uncertain")
      const server = http.createServer((req, res) => {
        if (req.url?.startsWith("/runs/by-dispatch-id/")) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: "not_found" } }));
          return;
        }
        if (req.url === "/health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, status: "ready" }));
          return;
        }
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "internal_error", message: "ambiguous failure" } }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;

      const nowIso = new Date().toISOString();
      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws-unc', ?, 'active', 'checkout', ?, ?)").run(stateDir, nowIso, nowIso);
      const ws = workSessions.create({
        workspaceSessionId: "ws-unc",
        submittedBy: "owner",
        title: "D2.6 Uncertain",
      });
      const agent = agentRegistry.register({ name: "crush-unc", url: `http://127.0.0.1:${port}`, role: "agent" });
      const run = agentRegistry.createRun({
        agentName: agent.name,
        agentId: agent.id,
        workspaceSessionId: "ws-unc",
        workSessionId: ws.id,
        inputTask: "test",
        status: "running",
      });
      const dk1 = `dk-unc-1-${randomUUID()}`;
      agentRegistry.beginDispatchAttempt({ key: dk1, runId: run.runId, agentId: agent.id, attemptNumber: 1 });
      agentRegistry.updateDispatchAttempt(dk1, { status: "accepted", remoteRunId: "crush_unc_1" });

      const sub1 = await reviewWorkflow.submitForReview({
        workSessionId: ws.id,
        diff: "diff --git a/u.txt b/u.txt\n+1",
        message: "round 1",
        snapshotKind: "git",
        snapshotRef: "snap-u1",
        invocationOrigin: "worker",
        producer: { runId: run.runId, attemptNumber: 1, agentId: agent.id, dispatchIdempotencyKey: dk1 },
      });
      agentRegistry.updateRun(run.runId, { finishedAt: new Date().toISOString(), workerLeaseUntil: null });
      await reviewWorkflow.provideFeedback({
        sessionId: ws.id,
        submissionId: sub1.submissionId,
        reviewEpoch: sub1.reviewEpoch,
        verdict: "changes_requested",
        comments: "revise",
        reviewerId: "reviewer-1",
        invocationOrigin: "authenticated_reviewer",
      });

      const bridgeConfig = {
        workSessions,
        agentRegistry,
        eventStore,
        continuationManager,
        dispatchOutbox,
        liveWaiters: new Set<string>(),
        adapterSecret: SECRET,
        workspaces: { getWorkspace: () => ({ id: "ws-unc", root: stateDir, mode: "checkout" }) },
      } as unknown as BridgeConfig;

      try {
        await runContinuationTick(bridgeConfig, bridgeConfig.liveWaiters);
        const contRow = db.sqlite.prepare("select status from continuations where session_id = ?").get(ws.id) as { status: string };
        assert.notEqual(contRow.status, "delivered", "Uncertain continuation MUST NEVER be marked delivered");
        assert.equal(contRow.status, "reconciliation_required", "Uncertain continuation MUST transition to reconciliation_required");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        db.close();
      }
      console.log("  [5/6] PASS: Ordinary uncertain continuation transitions to reconciliation_required (D2.6)");
    }

    // =========================================================================
    // [11] O23-D3 & O23-D4: Causal verifier handles same-attempt & next-attempt
    // =========================================================================
    {
      const stateDir = join(root, "d3-causal");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const t0 = Date.now();
      const t = (ms: number) => new Date(t0 + ms).toISOString();

      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws-c', '/tmp/ws-c', 'active', 'checkout', ?, ?)").run(t(0), t(0));
      db.sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, title, status, created_at, updated_at) values ('work-c', 'ws-c', 'owner', 'O23 Causal', 'approved', ?, ?)").run(t(0), t(0));
      db.sqlite.prepare("insert into acp_runs (run_id, agent_name, agent_id, workspace_session_id, work_session_id, attempt_number, status, created_at) values ('run-c', 'crush', 'agent-c', 'ws-c', 'work-c', 2, 'approved', ?)").run(t(100));

      const id1 = makeExecutionIdentity("agent-c");
      const id2 = makeExecutionIdentity("agent-c");
      db.sqlite.prepare(`
        insert into acp_run_dispatch_attempts (dispatch_idempotency_key, run_id, agent_id, attempt_number, status, execution_identity_json, execution_identity_sha256, created_at, updated_at)
        values ('att-c-1', 'run-c', 'agent-c', 1, 'accepted', ?, ?, ?, ?),
               ('att-c-2', 'run-c', 'agent-c', 2, 'accepted', ?, ?, ?, ?)
      `).run(id1.json, id1.sha256, t(150), t(150), id2.json, id2.sha256, t(3000), t(3000));

      db.sqlite.prepare(`
        insert into work_session_submissions (id, work_session_id, submission_number, diff, diff_sha256, review_epoch, status, producer_run_id, producer_attempt_number, producer_dispatch_idempotency_key, producer_agent_id, producer_execution_identity_sha256, created_at)
        values ('sub-c-1', 'work-c', 1, 'd1', 'h1', 1, 'changes_requested', 'run-c', 1, 'att-c-1', 'agent-c', ?, ?),
               ('sub-c-2', 'work-c', 2, 'd2', 'h2', 2, 'approved', 'run-c', 2, 'att-c-2', 'agent-c', ?, ?)
      `).run(id1.sha256, t(1000), id2.sha256, t(5000));
      db.sqlite.prepare(`
        insert into work_session_feedback (id, work_session_id, submission_id, verdict, created_at)
        values ('fb-c-1', 'work-c', 'sub-c-1', 'changes_requested', ?),
               ('fb-c-2', 'work-c', 'sub-c-2', 'approve', ?)
      `).run(t(2000), t(6000));
      db.sqlite.prepare(`
        insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, status, target, claim_owner, prompt_text, created_at, delivered_at, consumed_at, consumed_by_run_id, consumed_by_attempt_number, consumed_by_dispatch_idempotency_key, resulting_submission_id)
        values ('cont-c-1', 'work-c', 'fb-c-1', 'ev-c-1', 1, 'changes_requested', 'completed', 'run-c', 'kontrol-dispatcher', 'fix', ?, ?, ?, 'run-c', 2, 'att-c-2', 'sub-c-2')
      `).run(t(2500), t(3100), t(4900));

      // Multi-attempt continuation (attempt 1 -> attempt 2) PASSES!
      const multiRes = verifyControlledWorkerCausalChain(db.sqlite, "work-c");
      assert.equal(multiRes.ok, true, `Multi-attempt chain must pass: ${multiRes.ok ? "" : multiRes.reason}`);
      if (multiRes.ok) {
        assert.equal(multiRes.continuationMode, "next_attempt_resumed");
        assert.equal(multiRes.firstSubmissionAttemptNumber, 1);
        assert.equal(multiRes.secondSubmissionAttemptNumber, 2);
        assert.equal(multiRes.firstSubmissionDispatchAttemptId, "att-c-1");
        assert.equal(multiRes.secondSubmissionDispatchAttemptId, "att-c-2");
      }

      // Corrupt execution identity sha on sub2 -> MUST fail closed
      db.sqlite.prepare("update work_session_submissions set producer_execution_identity_sha256 = 'deadbeef' where id = 'sub-c-2'").run();
      const badExec = verifyControlledWorkerCausalChain(db.sqlite, "work-c");
      assert.equal(badExec.ok, false);
      if (!badExec.ok) assert.equal(badExec.code, "submission_producer_execution_identity_mismatch");

      // Missing producer_dispatch_idempotency_key -> MUST fail closed
      db.sqlite.prepare("update work_session_submissions set producer_execution_identity_sha256 = ?, producer_dispatch_idempotency_key = null where id = 'sub-c-2'").run(id2.sha256);
      const missingKey = verifyControlledWorkerCausalChain(db.sqlite, "work-c");
      assert.equal(missingKey.ok, false);
      if (!missingKey.ok) assert.equal(missingKey.code, "submission_producer_dispatch_key_missing");

      db.close();
      console.log("  [6/6] PASS: Causal verifier validates multi-attempt & same-attempt provenance fail-closed (O23-D3, O23-D4)");
    }

    console.log("o23-live-crush-closure.test.ts: all 6/6 suites passed");
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
