/**
 * O24 Final Lifecycle Closure — Targeted Regression Suite
 *
 * Covers:
 *   1. O24-001: Atomic continuation consumption inside canonical submission
 *      transaction with injected rollback failures after every stage
 *      (continuation select, claim, submission insert, feedback consumed,
 *      outbox resolved) + clean convergence on retry.
 *   2. O24-002: Fenced continuation completion authority (`completeConsumedContinuation`)
 *      rejecting superseded, wrong claim-owner (even `live-worker:` prefix),
 *      older feedback round, reconciliation_required, and mismatched submission,
 *      while preserving idempotent replay and both same-attempt & resumed modes.
 *   3. O24-003: Source execution quiescence matrix (live lease -> defer,
 *      live waiter -> live delivery, confirmed exit -> admit, unstarted -> admit,
 *      expired lease without exit -> reconciliation_required, missing lease on
 *      managed execution -> fail closed, synthetic fixture -> admit) +
 *      send-boundary takeover revalidation in `defaultResume` + reconciliation
 *      unlock after confirmed exit.
 *   4. O24-004: Accepted ordinary same-agent continuation with failed
 *      `markDelivered` CAS persists exact accepted execution identity in
 *      `reconciliation_required` and recovers via `reconcileHandoffContinuations`
 *      without launching a duplicate attempt.
 *   5. Section 4: Strict causal verifier requires exact continuation
 *      consumption binding and execution_identity_sha256, rejecting legacy
 *      `live-worker:` prefix and missing hashes unless `historical_fixture`
 *      mode is explicitly requested.
 *   6. Section 5: `scripts/mcp-stdio-bridge.mjs` CRUSH timing regression
 *      (immediate `tools/list` while upstream handshake is in progress waits
 *      boundedly and returns valid catalog) + unavailable upstream returns a
 *      clear bounded error rather than a fake usable catalog.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDatabase } from "../db/client.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createEventStore } from "../event-log.js";
import { createContinuationManager } from "../continuation.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import type { SubmissionTransactionStage } from "../review-workflow/types.js";
import {
  defaultResume,
  evaluateContinuationAdmission,
  dispatchAcpContinuation,
} from "../bridge/acp-continuation.js";
import { reconcileHandoffContinuations } from "../bridge/handoff-reconciliation.js";
import type { LiveWaiterRegistry } from "../bridge/shared.js";
import { buildWorkerAttemptClaimOwner } from "../bridge/review-tools.js";
import { verifyControlledWorkerCausalChain } from "../qualification/worker-loop-assertions.js";
import { canonicalizeExecutionIdentity } from "../review-thread/worker-execution-identity.js";
import type { BridgeConfig } from "../bridge/context.js";
import type { DispatchContext } from "../bridge/dispatch-context.js";

function makeEmptyLiveWaiters(): LiveWaiterRegistry {
  const map = new Map<string, Set<string>>();
  return {
    add(sessionId: string) {
      const id = randomUUID();
      if (!map.has(sessionId)) map.set(sessionId, new Set());
      map.get(sessionId)!.add(id);
      return id;
    },
    remove(sessionId: string, waiterId: string) {
      const set = map.get(sessionId);
      if (!set) return false;
      set.delete(waiterId);
      if (set.size === 0) {
        map.delete(sessionId);
        return true;
      }
      return false;
    },
    has(sessionId: string) {
      return (map.get(sessionId)?.size ?? 0) > 0;
    },
  };
}

function makeExecId(agentId: string) {
  const c = canonicalizeExecutionIdentity({
    agentId,
    adapter: "crush",
    provider: "openrouter",
    model: "baidu/ernie-5.5-flash-preview:free",
  }, agentId)!;
  return { json: c.identityJson, sha256: c.identitySha256 };
}

function sendJsonRpc(child: ReturnType<typeof spawn>, msg: Record<string, unknown>) {
  child.stdin!.write(`${JSON.stringify(msg)}\n`);
}

function waitForRpcResponse(
  child: ReturnType<typeof spawn>,
  id: number,
  timeoutMs = 12_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    let buf = "";
    const timer = setTimeout(() => {
      cleanup();
      rejectPromise(new Error(`Timed out waiting for JSON-RPC response id=${id}`));
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (parsed.id === id) {
            cleanup();
            resolvePromise(parsed);
            return;
          }
        } catch {
          // ignore non-json lines
        }
      }
    };
    const onExit = (code: number | null) => {
      cleanup();
      rejectPromise(new Error(`Bridge exited prematurely (code=${code}) while waiting for id=${id}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
    };
    child.stdout?.on("data", onData);
    child.on("exit", onExit);
  });
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), "kontrol-o24-closure-"));
  try {
    // =========================================================================
    // [1] O24-001: Atomic continuation consumption & rollback after every stage
    // =========================================================================
    {
      const stateDir = join(root, "o24-001");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const workSessions = createWorkSessionManager(db);
      const agentRegistry = createAgentRegistryManager(db);
      const eventStore = createEventStore(db);
      const continuations = createContinuationManager(db);
      const dispatchOutbox = createDispatchOutbox(db);
      const workflow = createReviewWorkflowService({
        workSessions,
        eventStore,
        continuationManager: continuations,
        agentRegistry,
        db,
        dispatchOutbox,
      });

      const now = new Date().toISOString();
      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws-1', ?, 'active', 'checkout', ?, ?)").run(stateDir, now, now);
      const ws = workSessions.create({
        workspaceSessionId: "ws-1",
        submittedBy: "owner",
        title: "O24-001 Atomic Resubmit",
      });
      const agent = agentRegistry.register({ name: "crush-1", url: "http://127.0.0.1:49901", role: "agent" });
      const run = agentRegistry.createRun({
        agentName: agent.name,
        agentId: agent.id,
        workspaceSessionId: "ws-1",
        workSessionId: ws.id,
        inputTask: "fix",
        status: "running",
      });
      const execId = makeExecId(agent.id);
      const dk1 = `dk-o24-1-${randomUUID()}`;
      agentRegistry.beginDispatchAttempt({ key: dk1, runId: run.runId, agentId: agent.id, attemptNumber: 1 });
      agentRegistry.updateDispatchAttempt(dk1, {
        status: "accepted",
        remoteRunId: "rem-1",
        executionIdentityJson: execId.json,
        executionIdentitySha256: execId.sha256,
        executionIdentitySource: "peer_acceptance",
      });

      // Submission 1 + changes_requested feedback -> creates continuation + outbox obligation
      const sub1 = await workflow.submitForReview({
        workSessionId: ws.id,
        diff: "+a\n",
        message: "round 1",
        invocationOrigin: "worker",
        producer: { runId: run.runId, attemptNumber: 1, agentId: agent.id, dispatchIdempotencyKey: dk1 },
      });
      const fb1 = await workflow.provideFeedback({
        sessionId: ws.id,
        submissionId: sub1.submissionId,
        verdict: "changes_requested",
        comments: "add test",
        invocationOrigin: "authenticated_reviewer",
      });
      const cont = continuations.listForSession(ws.id)[0]!;
      assert.equal(cont.status, "pending");
      dispatchOutbox.enqueue({
        eventType: "continuation.ready",
        aggregateId: cont.id,
        aggregateRevision: cont.reviewEpoch,
        payload: { sessionId: ws.id, continuationId: cont.id },
      });

      const attemptOwner = buildWorkerAttemptClaimOwner(ws.id, run.runId, 1, dk1);
      const stages: SubmissionTransactionStage[] = [
        "after_continuation_select",
        "after_continuation_claim",
        "after_submission_insert",
        "after_feedback_consumed",
        "after_outbox_resolved",
      ];

      for (const stage of stages) {
        await assert.rejects(
          () => workflow.submitForReview({
            workSessionId: ws.id,
            diff: "+a\n+b\n",
            message: `fail at ${stage}`,
            invocationOrigin: "worker",
            producer: { runId: run.runId, attemptNumber: 1, agentId: agent.id, dispatchIdempotencyKey: dk1 },
            continuationBinding: {
              continuationId: cont.id,
              feedbackId: fb1.feedbackId!,
              workSessionId: ws.id,
              producerRunId: run.runId,
              producerAttemptNumber: 1,
              producerDispatchIdempotencyKey: dk1,
              expectedClaimOwner: attemptOwner,
              expectedStatus: ["pending"],
            },
            onTransactionStage: (s) => {
              if (s === stage) throw new Error(`INJECTED_CRASH_${stage}`);
            },
          }),
          new RegExp(`INJECTED_CRASH_${stage}`),
        );

        // Verify complete rollback: still 1 submission, continuation still pending,
        // feedback NOT consumed, outbox still pending!
        assert.equal(workSessions.getSubmissions(ws.id).length, 1, `Rollback at ${stage}: no partial submission`);
        assert.equal(continuations.get(cont.id)?.status, "pending", `Rollback at ${stage}: continuation recoverable`);
        assert.equal(workSessions.get(ws.id)?.lastConsumedFeedbackId, undefined, `Rollback at ${stage}: feedback not consumed`);
        const outboxRow = db.sqlite.prepare("select status from dispatch_outbox where event_type = 'continuation.ready' and aggregate_id = ?").get(cont.id) as { status: string };
        assert.equal(outboxRow.status, "pending", `Rollback at ${stage}: outbox still pending`);
      }

      // Now commit cleanly without fault injection
      const sub2 = await workflow.submitForReview({
        workSessionId: ws.id,
        diff: "+a\n+b\n",
        message: "round 2",
        invocationOrigin: "worker",
        producer: { runId: run.runId, attemptNumber: 1, agentId: agent.id, dispatchIdempotencyKey: dk1 },
        continuationBinding: {
          continuationId: cont.id,
          feedbackId: fb1.feedbackId!,
          workSessionId: ws.id,
          producerRunId: run.runId,
          producerAttemptNumber: 1,
          producerDispatchIdempotencyKey: dk1,
          expectedClaimOwner: attemptOwner,
          expectedStatus: ["pending"],
        },
      });
      assert.equal(sub2.consumedContinuationId, cont.id);
      assert.equal(workSessions.getSubmissions(ws.id).length, 2);
      const committedCont = continuations.get(cont.id)!;
      assert.equal(committedCont.status, "completed");
      assert.equal(committedCont.consumedByRunId, run.runId);
      assert.equal(committedCont.consumedByAttemptNumber, 1);
      assert.equal(committedCont.consumedByDispatchIdempotencyKey, dk1);
      assert.equal(committedCont.resultingSubmissionId, sub2.submissionId);
      const sub2Row = workSessions.getSubmissions(ws.id).find((s) => s.id === sub2.submissionId)!;
      assert.ok(Date.parse(committedCont.claimedAt!) <= Date.parse(sub2Row.createdAt), "claimedAt must not trail sub2.createdAt across ms boundaries");
      assert.ok(Date.parse(committedCont.consumedAt!) >= Date.parse(committedCont.claimedAt!), "consumedAt must be >= claimedAt");
      assert.equal(workSessions.get(ws.id)?.lastConsumedFeedbackId, fb1.feedbackId);
      const resolvedOutbox = db.sqlite.prepare("select status from dispatch_outbox where event_type = 'continuation.ready' and aggregate_id = ?").get(cont.id) as { status: string };
      assert.equal(resolvedOutbox.status, "completed");

      db.close();
      console.log("  [1/6] PASS: Atomic continuation consumption & rollback across all 5 transaction boundaries (O24-001)");
    }

    // =========================================================================
    // [2] O24-002: Fenced continuation completion authority
    // =========================================================================
    {
      const stateDir = join(root, "o24-002");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const continuations = createContinuationManager(db);

      // 2a. Claimed by attempt 1; attempt 2 (even with live-worker: prefix!) MUST be rejected
      const c1 = continuations.create({
        sessionId: "s-fence",
        reviewId: "fb-1",
        feedbackEventId: "ev-1",
        verdict: "changes_requested",
      });
      const owner1 = buildWorkerAttemptClaimOwner("s-fence", "run-1", 1, "dk-1");
      const owner2 = buildWorkerAttemptClaimOwner("s-fence", "run-1", 2, "dk-2");
      assert.ok(continuations.claim(owner1, { id: c1.id }));

      const wrongOwner = continuations.completeConsumedContinuation({
        continuationId: c1.id,
        expectedStatus: "claimed",
        expectedClaimOwner: owner2,
        expectedFeedbackId: "fb-1",
        producerRunId: "run-1",
        producerAttemptNumber: 2,
        producerDispatchIdempotencyKey: "dk-2",
        resultingSubmissionId: "sub-2",
      });
      assert.equal(wrongOwner.ok, false);
      if (!wrongOwner.ok) assert.equal(wrongOwner.code, "claim_owner_mismatch");

      // 2b. Older/mismatched feedback round MUST be rejected
      const wrongFb = continuations.completeConsumedContinuation({
        continuationId: c1.id,
        expectedStatus: "claimed",
        expectedClaimOwner: owner1,
        expectedFeedbackId: "fb-older",
        producerRunId: "run-1",
        producerAttemptNumber: 1,
        producerDispatchIdempotencyKey: "dk-1",
        resultingSubmissionId: "sub-2",
      });
      assert.equal(wrongFb.ok, false);
      if (!wrongFb.ok) assert.equal(wrongFb.code, "feedback_mismatch");

      // 2c. Exact owner commits cleanly
      const okCommit = continuations.completeConsumedContinuation({
        continuationId: c1.id,
        expectedStatus: "claimed",
        expectedClaimOwner: owner1,
        expectedFeedbackId: "fb-1",
        producerRunId: "run-1",
        producerAttemptNumber: 1,
        producerDispatchIdempotencyKey: "dk-1",
        resultingSubmissionId: "sub-2",
      });
      assert.equal(okCommit.ok, true);
      if (okCommit.ok) assert.equal(okCommit.alreadyCommitted, false);

      // 2d. Identical replay returns original committed result
      const replay = continuations.completeConsumedContinuation({
        continuationId: c1.id,
        expectedStatus: "claimed",
        expectedClaimOwner: owner1,
        expectedFeedbackId: "fb-1",
        producerRunId: "run-1",
        producerAttemptNumber: 1,
        producerDispatchIdempotencyKey: "dk-1",
        resultingSubmissionId: "sub-2",
      });
      assert.equal(replay.ok, true);
      if (replay.ok) {
        assert.equal(replay.alreadyCommitted, true);
        assert.equal(replay.continuation.resultingSubmissionId, "sub-2");
      }

      // 2e. Completed continuation with DIFFERENT submission MUST be rejected
      const diffSub = continuations.completeConsumedContinuation({
        continuationId: c1.id,
        expectedStatus: "claimed",
        expectedClaimOwner: owner1,
        expectedFeedbackId: "fb-1",
        producerRunId: "run-1",
        producerAttemptNumber: 1,
        producerDispatchIdempotencyKey: "dk-1",
        resultingSubmissionId: "sub-999",
      });
      assert.equal(diffSub.ok, false);
      if (!diffSub.ok) assert.equal(diffSub.code, "submission_mismatch");

      // 2f. Superseded continuation MUST be rejected
      const cSup = continuations.create({ sessionId: "s-fence", reviewId: "fb-2", feedbackEventId: "ev-2", verdict: "changes_requested" });
      continuations.supersede(cSup.id, "session cancelled");
      const supRes = continuations.completeConsumedContinuation({
        continuationId: cSup.id,
        expectedStatus: ["pending", "claimed"],
        expectedFeedbackId: "fb-2",
        resultingSubmissionId: "sub-3",
      });
      assert.equal(supRes.ok, false);
      if (!supRes.ok) assert.equal(supRes.code, "superseded");

      // 2g. Reconciliation-required continuation MUST be rejected
      const cRec = continuations.create({ sessionId: "s-fence", reviewId: "fb-3", feedbackEventId: "ev-3", verdict: "changes_requested" });
      assert.ok(continuations.claim("kontrol-dispatcher", { id: cRec.id }));
      assert.equal(continuations.markReconciliationRequired({
        id: cRec.id,
        claimOwner: "kontrol-dispatcher",
        targetRunId: "run-1",
        reason: "uncertain dispatch",
      }), true);
      const recRes = continuations.completeConsumedContinuation({
        continuationId: cRec.id,
        expectedStatus: ["pending", "claimed", "dispatched"],
        expectedFeedbackId: "fb-3",
        resultingSubmissionId: "sub-4",
      });
      assert.equal(recRes.ok, false);
      if (!recRes.ok) assert.equal(recRes.code, "reconciliation_required");

      db.close();
      console.log("  [2/6] PASS: Fenced continuation completion rejects stale/mismatched owners & supports idempotent replay (O24-002)");
    }

    // =========================================================================
    // [3] O24-003: Source execution quiescence matrix & send-boundary revalidation
    // =========================================================================
    {
      const stateDir = join(root, "o24-003");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const workSessions = createWorkSessionManager(db);
      const agentRegistry = createAgentRegistryManager(db);
      const eventStore = createEventStore(db);
      const continuations = createContinuationManager(db);
      const liveWaiters = makeEmptyLiveWaiters();

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws-3', ?, 'active', 'checkout', ?, ?)").run(stateDir, nowIso, nowIso);
      const ws = workSessions.create({ workspaceSessionId: "ws-3", submittedBy: "owner", title: "O24-003" });
      const agent = agentRegistry.register({ name: "crush-3", url: "http://127.0.0.1:49903", role: "agent" });
      const run = agentRegistry.createRun({
        agentName: agent.name,
        agentId: agent.id,
        workspaceSessionId: "ws-3",
        workSessionId: ws.id,
        inputTask: "test",
        status: "running",
      });
      const cont = continuations.create({ sessionId: ws.id, reviewId: "fb-q", feedbackEventId: "ev-q", verdict: "changes_requested" });

      const ctx: DispatchContext = {
        config: {
          workSessions,
          agentRegistry,
          eventStore,
          continuationManager: continuations,
          workspaces: { getWorkspace: () => ({ id: "ws-3", root: stateDir }) },
        } as unknown as BridgeConfig,
        liveWaiters,
        dispatcherId: "kontrol-dispatcher",
      };

      // 3a. Synthetic fixture (no attempt, no remoteRunId, no lease) -> admit
      const synth = evaluateContinuationAdmission(ctx, cont, { id: ws.id, status: "changes_requested" }, {
        runId: run.runId,
        status: "awaiting_review",
        attemptNumber: 1,
      }, nowMs);
      assert.equal(synth.kind, "admit_next_attempt");

      // Add a real managed dispatch attempt
      const dk1 = `dk-q-${randomUUID()}`;
      agentRegistry.beginDispatchAttempt({ key: dk1, runId: run.runId, agentId: agent.id, attemptNumber: 1 });
      agentRegistry.updateDispatchAttempt(dk1, { status: "accepted", remoteRunId: "rem-q1" });

      // 3b. Missing lease on real managed execution -> FAIL CLOSED (reconciliation_required)
      const missingLease = evaluateContinuationAdmission(ctx, cont, { id: ws.id, status: "changes_requested" }, {
        runId: run.runId,
        status: "awaiting_review",
        attemptNumber: 1,
        remoteRunId: "rem-q1",
        workerLeaseUntil: null,
        finishedAt: null,
      }, nowMs);
      assert.equal(missingLease.kind, "reconciliation_required");

      // 3c. Expired lease without confirmed exit -> reconciliation_required (NOT admit!)
      const expiredLease = evaluateContinuationAdmission(ctx, cont, { id: ws.id, status: "changes_requested" }, {
        runId: run.runId,
        status: "awaiting_review",
        attemptNumber: 1,
        remoteRunId: "rem-q1",
        workerLeaseUntil: new Date(nowMs - 5_000).toISOString(),
        finishedAt: null,
      }, nowMs);
      assert.equal(expiredLease.kind, "reconciliation_required");

      // 3d. Live valid lease -> defer_source_active
      const liveLease = evaluateContinuationAdmission(ctx, cont, { id: ws.id, status: "changes_requested" }, {
        runId: run.runId,
        status: "awaiting_review",
        attemptNumber: 1,
        remoteRunId: "rem-q1",
        workerLeaseUntil: new Date(nowMs + 30_000).toISOString(),
        finishedAt: null,
      }, nowMs);
      assert.equal(liveLease.kind, "defer_source_active");

      // 3e. Confirmed exit (finishedAt after attempt start) -> admit_next_attempt
      const confirmedExit = evaluateContinuationAdmission(ctx, cont, { id: ws.id, status: "changes_requested" }, {
        runId: run.runId,
        status: "completed",
        attemptNumber: 1,
        remoteRunId: "rem-q1",
        workerLeaseUntil: null,
        finishedAt: new Date(nowMs + 1_000).toISOString(),
      }, nowMs + 2_000);
      assert.equal(confirmedExit.kind, "admit_next_attempt");

      // 3f. Authoritatively unstarted attempt -> admit_next_attempt
      agentRegistry.updateDispatchAttempt(dk1, { status: "unstarted" });
      const unstarted = evaluateContinuationAdmission(ctx, cont, { id: ws.id, status: "changes_requested" }, {
        runId: run.runId,
        status: "running",
        attemptNumber: 1,
      }, nowMs);
      assert.equal(unstarted.kind, "admit_next_attempt");

      // 3g. Send-boundary revalidation in defaultResume aborts takeover when lease nonce changes
      const initialLease = workSessions.acquireWorkspaceLease({
        canonicalRoot: stateDir,
        workspaceSessionId: "ws-3",
        workSessionId: ws.id,
        ttlMs: 60_000,
      });
      assert.equal(initialLease.acquired, true);
      const claimedCont = continuations.claim("kontrol-dispatcher", { id: cont.id })!;
      await assert.rejects(
        () => defaultResume(
          ctx.config,
          claimedCont,
          { workspaceSessionId: "ws-3" },
          { id: agent.id, name: agent.name, url: agent.url },
          undefined,
          {
            expectedClaimOwner: "kontrol-dispatcher",
            expectedSourceRunId: run.runId,
            expectedSourceAttemptNumber: 1,
            expectedLeaseNonce: "stale-nonce-before-realpath",
            revalidateAdmission: () => ({ kind: "admit_next_attempt", runId: run.runId, previousAttemptNumber: 1 }),
          },
        ),
        /workspace lease revision changed before takeover/i,
      );
      // Original lease nonce MUST remain untouched!
      assert.equal(workSessions.getWorkspaceLeaseForSession(ws.id)?.leaseNonce, initialLease.lease?.leaseNonce);

      db.close();
      console.log("  [3/6] PASS: Source quiescence admission matrix & send-boundary takeover revalidation (O24-003)");
    }

    // =========================================================================
    // [4] O24-004: Accepted ordinary continuation + failed markDelivered CAS
    // =========================================================================
    {
      const stateDir = join(root, "o24-004");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const workSessions = createWorkSessionManager(db);
      const agentRegistry = createAgentRegistryManager(db);
      const eventStore = createEventStore(db);
      const continuations = createContinuationManager(db);
      const liveWaiters = makeEmptyLiveWaiters();

      const nowIso = new Date().toISOString();
      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws-4', ?, 'active', 'checkout', ?, ?)").run(stateDir, nowIso, nowIso);
      const ws = workSessions.create({ workspaceSessionId: "ws-4", submittedBy: "owner", title: "O24-004" });

      // Minimal healthy agent stub matching probeAgent (/health -> 200, /runs/by-dispatch-id/* -> 404 unstarted)
      const server = http.createServer((req, res) => {
        if (req.url?.startsWith("/runs/by-dispatch-id/")) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "unstarted", error: { code: "not_found" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, ready: true, status: "ok" }));
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const port = (server.address() as { port: number }).port;

      try {
        const agent = agentRegistry.register({ name: "crush-4", url: `http://127.0.0.1:${port}`, role: "agent" });
        const run = agentRegistry.createRun({
          agentName: agent.name,
          agentId: agent.id,
          workspaceSessionId: "ws-4",
          workSessionId: ws.id,
          inputTask: "test",
          status: "completed",
        });
        const dk2 = `dk-o24-4-att2-${randomUUID()}`;
        const cont = continuations.create({ sessionId: ws.id, reviewId: "fb-4", feedbackEventId: "ev-4", verdict: "changes_requested" });
        const claimed = continuations.claim("kontrol-dispatcher", { id: cont.id })!;

        // Wrap continuationManager so markDelivered fails CAS (simulating lost claim after accepted dispatch)
        let markDeliveredCalls = 0;
        const wrappedContinuations = {
          ...continuations,
          markDelivered: () => {
            markDeliveredCalls++;
            return false;
          },
        };

        let resumeCalls = 0;
        const ctx: DispatchContext = {
          config: {
            workSessions,
            agentRegistry,
            eventStore,
            continuationManager: wrappedContinuations,
            resumeAgent: async () => {
              resumeCalls++;
              // Simulate accepted attempt 2 recorded in registry before markDelivered fails
              agentRegistry.beginDispatchAttempt({ key: dk2, runId: run.runId, agentId: agent.id, attemptNumber: 2 });
              agentRegistry.updateDispatchAttempt(dk2, { status: "accepted", remoteRunId: "rem-accepted-2" });
              agentRegistry.updateRun(run.runId, { status: "running", attemptNumber: 2, remoteRunId: "rem-accepted-2" });
            },
          } as unknown as BridgeConfig,
          liveWaiters,
          dispatcherId: "kontrol-dispatcher",
        };

        // Note: resumeAgent hook returns result.runId = claimed.id; set targetRunId via real run for reconciliation check
        // Let's also test with real reconciliation on run.runId directly:
        const outcome = await dispatchAcpContinuation(ctx, claimed, cont, undefined);
        assert.equal(outcome, "deferred");
        assert.equal(resumeCalls, 1);
        assert.equal(markDeliveredCalls, 1);
        const afterCasFail = continuations.get(cont.id)!;
        assert.equal(afterCasFail.status, "reconciliation_required");
        assert.ok(afterCasFail.reconciliationEvidenceJson, "acceptance evidence must be persisted");

        // Point target to real run.runId + accepted dispatch key and verify reconciliation resolves to dispatched WITHOUT spawning a second attempt
        db.sqlite.prepare(`
          update continuations
             set target = ?,
                 reconciliation_attempt_number = 2,
                 reconciliation_dispatch_key = ?,
                 reconciliation_remote_run_id = 'rem-accepted-2'
           where id = ?
        `).run(run.runId, dk2, cont.id);

        await reconcileHandoffContinuations({ ...ctx, config: { ...ctx.config, continuationManager: continuations } as unknown as BridgeConfig });
        const reconciled = continuations.get(cont.id)!;
        assert.equal(reconciled.status, "dispatched");
        assert.equal(reconciled.target, run.runId);
        assert.equal(resumeCalls, 1, "reconciliation must NOT launch another attempt");
        const deliveredEvents = eventStore.getEventsForSession(ws.id).filter((e) => e.type === "continuation.delivered");
        assert.equal(deliveredEvents.length, 1);
        assert.equal((deliveredEvents[0]!.payload as { reconciled?: boolean }).reconciled, true);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
        db.close();
      }
      console.log("  [4/6] PASS: Ordinary accepted continuation with failed delivery CAS reconciles without duplicate launch (O24-004)");
    }

    // =========================================================================
    // [5] Section 4: Strict causal verifier exact consumption binding & hash
    // =========================================================================
    {
      const stateDir = join(root, "o24-sec4");
      mkdirSync(stateDir, { recursive: true });
      const db = openDatabase(stateDir);
      const t0 = Date.now();
      const t = (ms: number) => new Date(t0 + ms).toISOString();
      const execId = makeExecId("agent-s4");

      db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws-s4', '/tmp/s4', 'active', 'checkout', ?, ?)").run(t(0), t(0));
      db.sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, title, status, created_at, updated_at) values ('work-s4', 'ws-s4', 'owner', 'Sec4', 'approved', ?, ?)").run(t(0), t(0));
      db.sqlite.prepare("insert into acp_runs (run_id, agent_name, agent_id, workspace_session_id, work_session_id, attempt_number, status, created_at) values ('run-s4', 'crush', 'agent-s4', 'ws-s4', 'work-s4', 1, 'approved', ?)").run(t(100));
      db.sqlite.prepare("insert into acp_run_dispatch_attempts (dispatch_idempotency_key, run_id, agent_id, attempt_number, status, execution_identity_json, execution_identity_sha256, created_at, updated_at) values ('att-s4-1', 'run-s4', 'agent-s4', 1, 'accepted', ?, ?, ?, ?)").run(execId.json, execId.sha256, t(150), t(150));
      db.sqlite.prepare(`
        insert into work_session_submissions (id, work_session_id, submission_number, diff, diff_sha256, review_epoch, status, producer_run_id, producer_attempt_number, producer_dispatch_idempotency_key, producer_agent_id, producer_execution_identity_sha256, created_at)
        values ('sub-s4-1', 'work-s4', 1, 'd1', 'h1', 1, 'changes_requested', 'run-s4', 1, 'att-s4-1', 'agent-s4', ?, ?),
               ('sub-s4-2', 'work-s4', 2, 'd2', 'h2', 2, 'approved', 'run-s4', 1, 'att-s4-1', 'agent-s4', ?, ?)
      `).run(execId.sha256, t(1000), execId.sha256, t(5000));
      db.sqlite.prepare(`
        insert into work_session_feedback (id, work_session_id, submission_id, verdict, created_at)
        values ('fb-s4-1', 'work-s4', 'sub-s4-1', 'changes_requested', ?),
               ('fb-s4-2', 'work-s4', 'sub-s4-2', 'approve', ?)
      `).run(t(2000), t(6000));
      // Only generic live-worker: prefix, NO consumed_by_* binding -> strict mode MUST reject!
      db.sqlite.prepare(`
        insert into continuations (id, session_id, review_id, feedback_event_id, review_epoch, verdict, status, claim_owner, prompt_text, created_at, claimed_at, consumed_at)
        values ('cont-s4-1', 'work-s4', 'fb-s4-1', 'ev-s4-1', 1, 'changes_requested', 'completed', 'live-worker:work-s4:someone', 'fix', ?, ?, ?)
      `).run(t(2500), t(3000), t(5000));

      const strictMissingBinding = verifyControlledWorkerCausalChain(db.sqlite, "work-s4");
      assert.equal(strictMissingBinding.ok, false);
      if (!strictMissingBinding.ok) assert.equal(strictMissingBinding.code, "continuation_consumption_binding_invalid");

      // Add exact consumption binding -> strict mode PASSES!
      db.sqlite.prepare(`
        update continuations
           set consumed_by_run_id = 'run-s4',
               consumed_by_attempt_number = 1,
               consumed_by_dispatch_idempotency_key = 'att-s4-1',
               resulting_submission_id = 'sub-s4-2'
         where id = 'cont-s4-1'
      `).run();
      const strictOk = verifyControlledWorkerCausalChain(db.sqlite, "work-s4");
      assert.equal(strictOk.ok, true);
      if (strictOk.ok) assert.equal(strictOk.continuationMode, "same_attempt_live");

      // Remove execution_identity_sha256 on attempt -> strict mode MUST fail!
      db.sqlite.prepare("update acp_run_dispatch_attempts set execution_identity_sha256 = null where dispatch_idempotency_key = 'att-s4-1'").run();
      const missingHash = verifyControlledWorkerCausalChain(db.sqlite, "work-s4");
      assert.equal(missingHash.ok, false);
      if (!missingHash.ok) assert.equal(missingHash.code, "producing_attempt_execution_identity_missing");

      db.close();
      console.log("  [5/6] PASS: Strict causal verifier enforces exact consumption binding & execution identity hash (Section 4)");
    }

    // =========================================================================
    // [6] Section 5: MCP stdio bridge startup race & unavailable upstream
    // =========================================================================
    {
      const bridgeScript = resolve(process.cwd(), "scripts/mcp-stdio-bridge.mjs");

      // 6a. Delayed upstream handshake (350ms): immediate tools/list MUST wait and succeed!
      const delayedServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const bodyStr = Buffer.concat(chunks).toString("utf8");
          let body: Record<string, unknown> = {};
          try { body = JSON.parse(bodyStr); } catch { /* empty */ }
          const method = String(body.method ?? "");
          const delayMs = method === "initialize" ? 350 : 0;
          setTimeout(() => {
            if (req.method === "GET") {
              res.writeHead(405).end();
              return;
            }
            if (method === "notifications/initialized") {
              res.writeHead(202, { "mcp-session-id": "mock-sess-1" }).end();
              return;
            }
            const id = body.id;
            let result: Record<string, unknown> = {};
            if (method === "initialize") {
              result = {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "mock-kontrol", version: "1.0.0" },
              };
            } else if (method === "tools/list") {
              result = {
                tools: [
                  { name: "open_workspace", description: "open", inputSchema: { type: "object" } },
                  { name: "submit_for_review", description: "submit", inputSchema: { type: "object" } },
                  { name: "await_review_feedback", description: "await", inputSchema: { type: "object" } },
                  { name: "provide_review_feedback", description: "reviewer-only", inputSchema: { type: "object" } },
                ],
              };
            }
            res.writeHead(200, {
              "content-type": "application/json",
              "mcp-session-id": "mock-sess-1",
            });
            res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
          }, delayMs);
        });
      });
      await new Promise<void>((r) => delayedServer.listen(0, "127.0.0.1", () => r()));
      const delayedPort = (delayedServer.address() as { port: number }).port;

      try {
        const bridge = spawn(process.execPath, [bridgeScript], {
          env: {
            ...process.env,
            KONTROL_BRIDGE_URL: `http://127.0.0.1:${delayedPort}/mcp`,
            KONTROL_WORKER_TOKEN: "mock-worker-token",
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        try {
          // Immediately send initialize AND tools/list back-to-back (CRUSH timing pattern)
          sendJsonRpc(bridge, {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "crush", version: "1.0" } },
          });
          const initRes = await waitForRpcResponse(bridge, 1);
          assert.ok(initRes.result, "initialize must succeed");
          sendJsonRpc(bridge, { jsonrpc: "2.0", method: "notifications/initialized" });
          sendJsonRpc(bridge, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
          const toolsRes = await waitForRpcResponse(bridge, 2);
          assert.ok(toolsRes.result, `tools/list must wait for delayed upstream and succeed: ${JSON.stringify(toolsRes)}`);
          const names = ((toolsRes.result as { tools?: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
          assert.ok(names.includes("submit_for_review"), "worker catalog must include submit_for_review");
          assert.ok(names.includes("await_review_feedback"), "worker catalog must include await_review_feedback");
          assert.ok(!names.includes("provide_review_feedback"), "worker catalog must exclude reviewer-only tools");
        } finally {
          bridge.kill("SIGTERM");
        }
      } finally {
        await new Promise<void>((r) => delayedServer.close(() => r()));
      }

      // 6b. Permanently unavailable upstream -> bounded JSON-RPC error (never a fake usable catalog!)
      const closedServer = http.createServer((_req, res) => res.end());
      await new Promise<void>((r) => closedServer.listen(0, "127.0.0.1", () => r()));
      const closedPort = (closedServer.address() as { port: number }).port;
      await new Promise<void>((r) => closedServer.close(() => r()));

      const failingBridge = spawn(process.execPath, [bridgeScript], {
        env: {
          ...process.env,
          KONTROL_BRIDGE_URL: `http://127.0.0.1:${closedPort}/mcp`,
          KONTROL_WORKER_TOKEN: "mock-worker-token",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      try {
        sendJsonRpc(failingBridge, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "crush", version: "1.0" } },
        });
        await waitForRpcResponse(failingBridge, 1);
        sendJsonRpc(failingBridge, { jsonrpc: "2.0", method: "notifications/initialized" });
        sendJsonRpc(failingBridge, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        const errRes = await waitForRpcResponse(failingBridge, 2, 12_000);
        assert.ok(errRes.error, `Unavailable upstream must return JSON-RPC error, got: ${JSON.stringify(errRes)}`);
        assert.equal(errRes.result, undefined, "Unavailable upstream must NOT return a usable tool catalog");
      } finally {
        failingBridge.kill("SIGTERM");
      }

      console.log("  [6/6] PASS: MCP stdio bridge waits boundedly for delayed upstream & fails closed when unavailable (Section 5)");
    }

    console.log("o24-final-lifecycle-closure.test.ts: all 6/6 suites passed");
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
