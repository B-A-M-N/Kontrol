/**
 * Fencing regression: an unresolved handoff transfer must not be silently
 * superseded by a second operator request. Idempotent replay and a no-op
 * "unchanged" request stay allowed; a settled transfer permits a fresh one.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { createWorkSessionHandoffService } from "./service.js";

function startHealthyAgent(): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url?.startsWith("/runs/by-dispatch-id/")) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { code: "not_found" } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: "not_found" } }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no listen address");
      resolve({ url: `http://127.0.0.1:${address.port}`, server });
    });
  });
}

const { url, server } = await startHealthyAgent();
try {
  const events: Array<{ type: string; sessionId?: string; payload: Record<string, unknown>; createdAt: string }> = [];
  const store = {
    appendEvent: (event: { type: string; sessionId?: string; payload: Record<string, unknown> }) => {
      events.push({ ...event, createdAt: new Date().toISOString() });
      return event as never;
    },
    getLatestEventForSession: (sessionId: string, type: string, match?: { field: string; value: string }) => {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i];
        if (event.sessionId !== sessionId) continue;
        if (event.type !== type) continue;
        if (match && event.payload[match.field] !== match.value) continue;
        return event as never;
      }
      return undefined;
    },
  };
  const service = createWorkSessionHandoffService({
    workSessions: {
      get: () => ({ id: "session-1", title: "fence regression", status: "in_progress" }) as never,
      getLatestSubmission: () => undefined as never,
      getLatestFeedback: () => undefined as never,
    },
    agentRegistry: {
      listAlive: () => [{ id: "agent-hermes", name: "hermes", role: "agent", url }] as never,
      get: (id: string) => ({ id, name: "hermes" }) as never,
      getRunByWorkSessionId: () => ({ runId: "run-1", agentId: "agent-muse", agentName: "muse" }) as never,
      getLatestDispatchAttemptForRun: () => ({ agentId: "agent-muse" }) as never,
    },
    eventStore: store as never,
  });

  const first = await service.requestHandoff({ sessionId: "session-1", toAgent: "hermes", idempotencyKey: "op-1" });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.ok && first.status, "requested");
  const transferId = first.ok ? first.transferId : undefined;
  assert.ok(transferId);

  // Same logical operation replays the original transfer even while unresolved.
  const replay = await service.requestHandoff({ sessionId: "session-1", toAgent: "hermes", idempotencyKey: "op-1" });
  assert.equal(replay.ok && replay.replayed, true, "idempotent replay stays available while unresolved");

  // A distinct unresolved request is fenced with a machine-readable code.
  const blocked = await service.requestHandoff({ sessionId: "session-1", toAgent: "hermes", idempotencyKey: "op-2" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.ok ? "" : blocked.code, "handoff_in_progress");
  assert.match(blocked.ok ? "" : blocked.message, /already in progress/);
  assert.equal(events.filter((e) => e.type === "session.handoff").length, 1, "no second transfer event was created");

  // A settled transfer permits a fresh request.
  store.appendEvent({
    type: "session.handoff.state",
    sessionId: "session-1",
    payload: { transferId, state: "committed", toAgent: "hermes" },
  });
  const afterCommit = await service.requestHandoff({ sessionId: "session-1", toAgent: "hermes", idempotencyKey: "op-3" });
  assert.equal(afterCommit.ok, true, JSON.stringify(afterCommit));
  assert.equal(events.filter((e) => e.type === "session.handoff").length, 2, "a settled transfer allows a new one");
  assert.notEqual(afterCommit.ok ? afterCommit.transferId : undefined, transferId);

  // P0 #3 regression: standalone requestHandoff must fail with handoff_too_late
  // when a non-awaiting_review session's latest continuation has already been
  // claimed or delivered to the previous worker.
  const tooLateService = createWorkSessionHandoffService({
    workSessions: {
      get: () => ({ id: "session-late", title: "too late regression", status: "changes_requested" }) as never,
      getLatestSubmission: () => undefined as never,
      getLatestFeedback: () => undefined as never,
    },
    agentRegistry: {
      listAlive: () => [{ id: "agent-hermes", name: "hermes", role: "agent", url }] as never,
      get: (id: string) => ({ id, name: "hermes" }) as never,
      getRunByWorkSessionId: () => ({ runId: "run-late", agentId: "agent-muse", agentName: "muse" }) as never,
      getLatestDispatchAttemptForRun: () => ({ agentId: "agent-muse" }) as never,
    },
    continuationManager: {
      listForSession: () => [{ id: "cont-1", status: "claimed", reviewEpoch: 1 }] as never,
    },
    eventStore: store as never,
  });
  const tooLate = await tooLateService.requestHandoff({
    sessionId: "session-late",
    toAgent: "hermes",
    idempotencyKey: "op-too-late",
  });
  assert.equal(tooLate.ok, false);
  assert.equal(tooLate.ok ? "" : tooLate.code, "handoff_too_late");
  assert.match(tooLate.ok ? "" : tooLate.message, /already advanced to claimed/);

  const advancedSameExecutorService = createWorkSessionHandoffService({
    workSessions: {
      get: () => ({ id: "session-same-advanced", title: "same executor", status: "changes_requested" }) as never,
      getLatestSubmission: () => undefined as never,
      getLatestFeedback: () => undefined as never,
    },
    agentRegistry: {
      listAlive: () => [{ id: "agent-hermes", name: "hermes", role: "agent", url }] as never,
      get: (id: string) => ({ id, name: "hermes" }) as never,
      getRunByWorkSessionId: () => ({ runId: "run-same-advanced", agentId: "agent-hermes", agentName: "hermes" }) as never,
      getLatestDispatchAttemptForRun: () => ({ agentId: "agent-hermes" }) as never,
    },
    continuationManager: {
      listForSession: () => [{ id: "cont-advanced", status: "claimed", reviewEpoch: 1 }] as never,
    },
    eventStore: store as never,
  });
  const unchanged = await advancedSameExecutorService.requestHandoff({
    sessionId: "session-same-advanced", toAgent: "hermes",
  });
  assert.equal(unchanged.ok, true, JSON.stringify(unchanged));
  assert.equal(unchanged.ok && unchanged.status, "unchanged", "same executor is unchanged even after continuation advancement");

  const pendingContinuationService = createWorkSessionHandoffService({
    workSessions: {
      get: () => ({ id: "session-pending-transfer", title: "pending continuation", status: "changes_requested" }) as never,
      getLatestSubmission: () => undefined as never,
      getLatestFeedback: () => undefined as never,
    },
    agentRegistry: {
      listAlive: () => [{ id: "agent-hermes", name: "hermes", role: "agent", url }] as never,
      get: (id: string) => ({ id, name: "hermes" }) as never,
      getRunByWorkSessionId: () => ({ runId: "run-pending-transfer", agentId: "agent-muse", agentName: "muse" }) as never,
      getLatestDispatchAttemptForRun: () => ({ agentId: "agent-muse" }) as never,
    },
    continuationManager: {
      listForSession: () => [{ id: "cont-pending", status: "pending", reviewEpoch: 1 }] as never,
    },
    eventStore: store as never,
  });
  const requested = await pendingContinuationService.requestHandoff({
    sessionId: "session-pending-transfer", toAgent: "hermes",
  });
  assert.equal(requested.ok, true, JSON.stringify(requested));
  assert.equal(requested.ok && requested.status, "requested", "a different executor can be selected while the continuation is pending");
} finally {
  server.close();
}

// P0 #3 live-dispatcher concurrency regression:
// When ContinuationDispatcher is actively subscribed to eventStore (`continuation.created`),
// calling provideFeedback({ verdict: "changes_requested", preparedHandoff }) commits
// `session.handoff` inside the SQLite transaction BEFORE `continuation.created` fires.
// The dispatcher therefore routes attempt #2 strictly to the destination agent with
// ZERO second dispatch attempts to the source agent.
{
  const { mkdtempSync, realpathSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openDatabase } = await import("../db/client.js");
  const { SqliteWorkspaceStore } = await import("../workspace-store.js");
  const { createWorkSessionManager } = await import("../work-sessions.js");
  const { createEventStore } = await import("../event-log.js");
  const { createContinuationManager } = await import("../continuation.js");
  const { createDispatchOutbox } = await import("../dispatch-outbox.js");
  const { createAgentRegistryManager } = await import("../acp-registry.js");
  const { createReviewWorkflowService } = await import("../review-workflow.js");
  const { createContinuationDispatcher } = await import("../bridge/dispatcher.js");

  const sourceDispatches: Array<Record<string, unknown>> = [];
  const destDispatches: Array<Record<string, unknown>> = [];

  const startRecordingAgent = (bucket: Array<Record<string, unknown>>, agentLabel: string): Promise<{ url: string; server: Server }> => {
    const srv = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url?.startsWith("/runs/by-dispatch-id/")) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: { code: "not_found" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/runs") {
        let body = "";
        req.on("data", (chunk) => { body += String(chunk); });
        req.on("end", () => {
          const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
          bucket.push(parsed);
          res.statusCode = 202;
          res.end(JSON.stringify({
            run_id: `${agentLabel}-remote-${bucket.length}`,
            accepted: true,
            status: "accepted",
            dispatch_idempotency_key: parsed.dispatch_idempotency_key,
          }));
        });
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { code: "not_found" } }));
    });
    return new Promise((resolve) => {
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        if (!addr || typeof addr === "string") throw new Error("no listen address");
        resolve({ url: `http://127.0.0.1:${addr.port}`, server: srv });
      });
    });
  };

  const sourceSrv = await startRecordingAgent(sourceDispatches, "source-crush");
  const destSrv = await startRecordingAgent(destDispatches, "dest-hermes");
  const rawDir = mkdtempSync(join(tmpdir(), "kontrol-atomic-handoff-"));
  const dir = typeof realpathSync.native === "function" ? realpathSync.native(rawDir) : realpathSync(rawDir);
  const db = openDatabase(dir);
  const workspaceStore = new SqliteWorkspaceStore(db);
  const workSessions = createWorkSessionManager(db);
  const eventStore = createEventStore(db);
  const continuationManager = createContinuationManager(db);
  const dispatchOutbox = createDispatchOutbox(db);
  const agentRegistry = createAgentRegistryManager(db);
  const reviewWorkflow = createReviewWorkflowService({
    db,
    workSessions,
    eventStore,
    continuationManager,
    dispatchOutbox,
    agentRegistry,
  });
  const handoffDeps = {
    workSessions,
    agentRegistry,
    eventStore,
    continuationManager,
  };
  const { prepareWorkSessionHandoff } = await import("./service.js");

  const liveWaiters = {
    add: () => "w",
    remove: () => false,
    has: () => false,
  };
  const dispatcher = createContinuationDispatcher({
    db,
    workspaces: {
      getWorkspace: () => ({ id: "ws-atomic-handoff", root: dir, mode: "checkout" }) as never,
    } as never,
    workSessions,
    reviewCheckpoints: {} as never,
    agentRegistry,
    eventStore,
    continuationManager,
    reviewWorkflow,
    dispatchOutbox,
    liveWaiters,
    knownAgents: [],
  });
  dispatcher.start();

  try {
    const ws = workspaceStore.createSession({ id: "ws-atomic-handoff", root: dir });
    const sourceAgent = agentRegistry.register({
      name: "cli-coding-agent",
      url: sourceSrv.url,
      role: "agent",
      capabilities: ["code"],
    });
    const destAgent = agentRegistry.register({
      name: "hermes-agent",
      url: destSrv.url,
      role: "agent",
      capabilities: ["code"],
    });

    const session = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "cli-coding-agent",
      completionPolicy: "webui_approval_required",
      title: "Atomic feedback + handoff test",
    });
    const run = agentRegistry.createRun({
      agentName: sourceAgent.name,
      agentId: sourceAgent.id,
      workspaceSessionId: ws.id,
      workSessionId: session.id,
      inputTask: "initial task",
    });
    agentRegistry.beginDispatchAttempt({
      key: "attempt-1-key",
      runId: run.runId,
      agentId: sourceAgent.id,
      attemptNumber: 1,
    });
    agentRegistry.updateDispatchAttempt("attempt-1-key", {
      status: "completed",
      remoteRunId: "source-remote-1",
    });
    agentRegistry.updateRun(run.runId, { status: "completed", remoteRunId: "source-remote-1", finishedAt: new Date(Date.now() + 10).toISOString() });

    const sub1 = workSessions.submitForReview({
      workSessionId: session.id,
      diff: "",
      diffSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      snapshotKind: "git",
      snapshotRef: "a".repeat(40),
      message: "initial submission from source",
    });

    // Pre-validate handoff target and atomically commit provideFeedback + handoff.
    const prepared = await prepareWorkSessionHandoff(
      handoffDeps,
      {
        sessionId: session.id,
        toAgent: "hermes-agent",
        reason: "atomic handoff test",
      },
    );
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    if (!prepared.ok || prepared.prepared.replayed) throw new Error("expected fresh prepared handoff");

    const fbResult = await reviewWorkflow.provideFeedback({
      sessionId: session.id,
      submissionId: sub1.id,
      diffSha256: sub1.diffSha256 ?? undefined,
      reviewEpoch: sub1.reviewEpoch,
      verdict: "changes_requested",
      comments: "Hand off to hermes-agent atomically",
      invocationOrigin: "authenticated_reviewer",
      preparedHandoff: prepared.prepared,
    });
    assert.equal(fbResult.status, "changes_requested", JSON.stringify(fbResult));
    assert.equal(fbResult.workerHandoff?.toAgent, "hermes-agent");
    assert.equal(fbResult.workerHandoff?.status, "requested");

    // Wait for ContinuationDispatcher (triggered synchronously by continuation.created) to finish draining.
    // The dispatcher drain spans multiple async hops (continuation.created publish → drainOnce →
    // claimNext → claim CAS → lease acquire → probeAgent (3s timeout) → HTTP POST). Under heavy
    // machine load a single drain can exceed a fixed 5s window, so wait on the DURABLE attempt row
    // with a deadline that bounds the full dispatch path (probe 2×3s + HTTP + lease) before asserting.
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const att = db.sqlite
        .prepare("select status from acp_run_dispatch_attempts where run_id = ? and attempt_number = 2")
        .get(run.runId) as { status?: string } | undefined;
      if (att?.status === "accepted") break;
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(sourceDispatches.length, 0, "source agent must receive ZERO continuation dispatches after atomic handoff");
    const diag = () => JSON.stringify({
      events: eventStore.getEventsForSession(session.id).map((e) => ({ type: e.type, payload: e.payload })),
      continuations: continuationManager.listForSession(session.id),
      outbox: db.sqlite.prepare("select * from dispatch_outbox").all(),
      attempts: db.sqlite.prepare("select * from acp_run_dispatch_attempts where run_id = ?").all(run.runId),
    });
    if (destDispatches.length !== 1) {
      assert.equal(destDispatches.length, 1, `destination agent must receive exactly 1 continuation dispatch: ${diag()}`);
    }

    const attempts = db.sqlite
      .prepare("select attempt_number, agent_id, status from acp_run_dispatch_attempts where run_id = ? order by attempt_number asc")
      .all(run.runId) as Array<{ attempt_number: number; agent_id: string; status: string }>;
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0]?.attempt_number, 1);
    assert.equal(attempts[0]?.agent_id, sourceAgent.id);
    assert.equal(attempts[1]?.attempt_number, 2);
    assert.equal(attempts[1]?.agent_id, destAgent.id);
    assert.equal(attempts[1]?.status, "accepted");
  } finally {
    await dispatcher.stop();
    workspaceStore.close();
    db.close();
    sourceSrv.server.close();
    destSrv.server.close();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (err) {
      if (process.platform !== "win32") throw err;
    }
  }
}
console.log("service.handoff-fence.test.ts: all assertions passed");
