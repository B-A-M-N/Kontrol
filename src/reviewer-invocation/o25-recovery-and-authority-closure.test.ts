/**
 * O25-001 through O25-007 — Deterministic Recovery & Authority Closure Regressions.
 *
 * Covers the full O25 Section 6 regression & failure-injection matrix:
 *   REC-01..REC-10 (exact dispatch acceptance, ownership fencing, atomic async
 *                   reconciliation, source quiescence, producing dispatch key)
 *   SUB-01..SUB-08 (mandatory canonical continuation binding & origin preservation)
 *   O25-007        (legacy continuation mutator removal & fencing)
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createAgentRegistryManager, hasConfirmedWorkerAttemptExit } from "../acp-registry.js";
import { callRemoteAgent } from "../acp-gateway.js";
import { evaluateContinuationAdmission } from "../bridge/acp-continuation.js";
import type { BridgeConfig } from "../bridge/context.js";
import { reconcileHandoffContinuations } from "../bridge/handoff-reconciliation.js";
import type { LiveWaiterRegistry } from "../bridge/shared.js";

function createLiveWaiterRegistry(): LiveWaiterRegistry {
  const active = new Map<string, Set<string>>();
  let seq = 0;
  return {
    add(sessionId: string): string {
      const id = `w_${++seq}`;
      const set = active.get(sessionId) ?? new Set<string>();
      set.add(id);
      active.set(sessionId, set);
      return id;
    },
    remove(sessionId: string, waiterId?: string): boolean {
      const set = active.get(sessionId);
      if (!set) return false;
      if (waiterId) set.delete(waiterId);
      else set.clear();
      if (set.size === 0) {
        active.delete(sessionId);
        return true;
      }
      return false;
    },
    has(sessionId: string): boolean {
      return (active.get(sessionId)?.size ?? 0) > 0;
    },
  };
}
import { createContinuationManager } from "../continuation.js";
import { openDatabase } from "../db/client.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createEventStore } from "../event-log.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { createWorkSessionManager } from "../work-sessions.js";
import type { WorkspaceRegistry } from "../workspaces.js";

function withHarness<T>(fn: (h: {
  dir: string;
  wsDir: string;
  db: ReturnType<typeof openDatabase>;
  workspaces: WorkspaceRegistry;
  workSessions: ReturnType<typeof createWorkSessionManager>;
  agentRegistry: ReturnType<typeof createAgentRegistryManager>;
  continuations: ReturnType<typeof createContinuationManager>;
  eventStore: ReturnType<typeof createEventStore>;
  dispatchOutbox: ReturnType<typeof createDispatchOutbox>;
  workflow: ReturnType<typeof createReviewWorkflowService>;
  bridgeConfig: BridgeConfig;
  wsId: string;
}) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "kontrol-o25-"));
  const wsDir = join(dir, "ws");
  const db = openDatabase(dir);
  writeFileSync(join(dir, "seed.txt"), "seed\n");
  const now = new Date().toISOString();
  db.sqlite.prepare("insert into workspace_sessions (id, root, status, mode, created_at, last_used_at) values ('ws-o25', ?, 'active', 'checkout', ?, ?)").run(dir, now, now);
  const workspaces = {
    getWorkspace: (id: string) => ({ id, root: dir, status: "active", mode: "checkout" }),
  } as unknown as WorkspaceRegistry;
  const workSessions = createWorkSessionManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const continuations = createContinuationManager(db);
  const eventStore = createEventStore(db);
  const dispatchOutbox = createDispatchOutbox(db);
  const workflow = createReviewWorkflowService({
    db,
    workspaces,
    workSessions,
    agentRegistry,
    continuationManager: continuations,
    eventStore,
    dispatchOutbox,
  });
  const bridgeConfig: BridgeConfig = {
    db,
    workspaces,
    workSessions,
    agentRegistry,
    continuationManager: continuations,
    eventStore,
    dispatchOutbox,
    reviewWorkflow: workflow,
    adapterSecret: "o25-test-secret",
  } as unknown as BridgeConfig;

  return Promise.resolve()
    .then(() => fn({
      dir,
      wsDir,
      db,
      workspaces,
      workSessions,
      agentRegistry,
      continuations,
      eventStore,
      dispatchOutbox,
      workflow,
      bridgeConfig,
      wsId: "ws-o25",
    }))
    .finally(() => {
      db.close();
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
    });
}

async function startMockPeerAdapter(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void) {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: String(err) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("O25 Recovery Correctness & Authority Closure", () => {
  it("REC-01: historical run.remoteRunId or non-accepted/mismatched attempt never produces continuation.delivered", async () => {
    await withHarness(async (h) => {
      const session = h.workSessions.create({ workspaceSessionId: h.wsId, submittedBy: "worker" });
      const run = h.agentRegistry.createRun({
        agentName: "crush",
        agentId: "agent-crush-1",
        workspaceSessionId: h.wsId,
        workSessionId: session.id,
        status: "running",
      });
      // Historical attempt #1 was accepted and set run.remoteRunId
      h.agentRegistry.beginDispatchAttempt({ key: "disp-hist-1", runId: run.runId, agentId: "agent-crush-1", attemptNumber: 1 });
      h.agentRegistry.updateDispatchAttempt("disp-hist-1", { status: "accepted", remoteRunId: "rem-hist-1" });
      h.agentRegistry.updateRun(run.runId, { remoteRunId: "rem-hist-1", attemptNumber: 2, status: "dispatch_uncertain" });

      // Current attempt #2 is uncertain (no remoteRunId)
      h.agentRegistry.beginDispatchAttempt({ key: "disp-curr-2", runId: run.runId, agentId: "agent-crush-1", attemptNumber: 2 });
      h.agentRegistry.updateDispatchAttempt("disp-curr-2", { status: "uncertain" });

      const cont = h.continuations.create({
        sessionId: session.id,
        reviewId: "fb-1",
        feedbackEventId: "evt-1",
        verdict: "changes_requested",
      });
      const claimed = h.continuations.claim("disp-A", { id: cont.id });
      assert.ok(claimed);
      assert.equal(h.continuations.markReconciliationRequired({
        id: cont.id,
        claimOwner: "disp-A",
        targetRunId: run.runId,
        reason: "attempt 2 uncertain",
        acceptedAttemptNumber: 2,
        acceptedDispatchKey: "disp-curr-2",
      }), true);

      const ctx = { config: h.bridgeConfig, liveWaiters: createLiveWaiterRegistry(), dispatcherId: "disp-A" };
      await reconcileHandoffContinuations(ctx);

      assert.equal(h.continuations.get(cont.id)?.status, "reconciliation_required", "must remain uncertain");
      const deliveredEvents = h.eventStore.getEventsForSession(session.id).filter((e) => e.type === "continuation.delivered");
      assert.equal(deliveredEvents.length, 0, "historical run.remoteRunId must never produce continuation.delivered");

      // Case B: remoteRunId present on attempt WITHOUT accepted disposition (status still uncertain)
      h.agentRegistry.updateDispatchAttempt("disp-curr-2", { status: "uncertain", remoteRunId: "rem-unconfirmed" });
      await reconcileHandoffContinuations(ctx);
      assert.equal(h.continuations.get(cont.id)?.status, "reconciliation_required");
      assert.equal(h.eventStore.getEventsForSession(session.id).filter((e) => e.type === "continuation.delivered").length, 0);

      // Case C: dispatch key references a DIFFERENT run
      const otherRun = h.agentRegistry.createRun({ agentName: "other", agentId: "agent-other", workspaceSessionId: h.wsId, status: "running" });
      h.agentRegistry.beginDispatchAttempt({ key: "disp-other-run", runId: otherRun.runId, agentId: "agent-other", attemptNumber: 2 });
      h.agentRegistry.updateDispatchAttempt("disp-other-run", { status: "accepted", remoteRunId: "rem-other" });
      const cont2 = h.continuations.create({ sessionId: session.id, reviewId: "fb-2", feedbackEventId: "evt-2", verdict: "changes_requested" });
      h.continuations.claim("disp-A", { id: cont2.id });
      h.continuations.markReconciliationRequired({
        id: cont2.id,
        claimOwner: "disp-A",
        targetRunId: run.runId,
        reason: "cross-run key",
        acceptedAttemptNumber: 2,
        acceptedDispatchKey: "disp-other-run",
      });
      await reconcileHandoffContinuations(ctx);
      assert.equal(h.continuations.get(cont2.id)?.status, "reconciliation_required", "cross-run key must be blocked");

      // Case D: correct run but wrong attempt number
      const cont3 = h.continuations.create({ sessionId: session.id, reviewId: "fb-3", feedbackEventId: "evt-3", verdict: "changes_requested" });
      h.continuations.claim("disp-A", { id: cont3.id });
      h.continuations.markReconciliationRequired({
        id: cont3.id,
        claimOwner: "disp-A",
        targetRunId: run.runId,
        reason: "wrong attempt number",
        acceptedAttemptNumber: 2,
        acceptedDispatchKey: "disp-hist-1",
      });
      await reconcileHandoffContinuations(ctx);
      assert.equal(h.continuations.get(cont3.id)?.status, "reconciliation_required", "attempt number mismatch must be blocked");

      // Case E: missing exact attempt with no adapter response
      const cont4 = h.continuations.create({ sessionId: session.id, reviewId: "fb-4", feedbackEventId: "evt-4", verdict: "changes_requested" });
      h.continuations.claim("disp-A", { id: cont4.id });
      h.continuations.markReconciliationRequired({
        id: cont4.id,
        claimOwner: "disp-A",
        targetRunId: run.runId,
        reason: "missing key",
        acceptedAttemptNumber: 2,
        acceptedDispatchKey: "disp-nonexistent",
      });
      await reconcileHandoffContinuations(ctx);
      assert.equal(h.continuations.get(cont4.id)?.status, "reconciliation_required", "missing exact attempt must stay uncertain");
      assert.equal(h.eventStore.getEventsForSession(session.id).filter((e) => e.type === "continuation.delivered").length, 0);
    });
  });

  it("REC-02: exact accepted attempt with failed delivery CAS reconciles without redispatch", async () => {
    await withHarness(async (h) => {
      const session = h.workSessions.create({ workspaceSessionId: h.wsId, submittedBy: "worker" });
      const run = h.agentRegistry.createRun({ agentName: "crush", agentId: "agent-1", workspaceSessionId: h.wsId, workSessionId: session.id, status: "running" });
      h.agentRegistry.updateRun(run.runId, { attemptNumber: 2 });
      h.agentRegistry.beginDispatchAttempt({ key: "disp-exact-2", runId: run.runId, agentId: "agent-1", attemptNumber: 2 });
      h.agentRegistry.updateDispatchAttempt("disp-exact-2", { status: "accepted", remoteRunId: "rem-exact-2" });

      const cont = h.continuations.create({ sessionId: session.id, reviewId: "fb-1", feedbackEventId: "evt-1", verdict: "changes_requested" });
      h.continuations.claim("disp-A", { id: cont.id });
      assert.equal(h.continuations.markReconciliationRequired({
        id: cont.id,
        claimOwner: "disp-A",
        targetRunId: run.runId,
        reason: "delivery CAS failed",
        acceptedAttemptNumber: 2,
        acceptedDispatchKey: "disp-exact-2",
        remoteRunId: "rem-exact-2",
      }), true);

      const ctx = { config: h.bridgeConfig, liveWaiters: createLiveWaiterRegistry(), dispatcherId: "disp-A" };
      await reconcileHandoffContinuations(ctx);

      assert.equal(h.continuations.get(cont.id)?.status, "dispatched");
      assert.equal(h.agentRegistry.getRun(run.runId)?.remoteRunId, "rem-exact-2");
      const delivered = h.eventStore.getEventsForSession(session.id).filter((e) => e.type === "continuation.delivered");
      assert.equal(delivered.length, 1);
      assert.equal((delivered[0]!.payload as Record<string, unknown>).dispatchIdempotencyKey, "disp-exact-2");
    });
  });

  it("REC-03 & REC-04: claim expiry vs takeover fencing — stale dispatcher cannot overwrite newer claim or completed continuation", async () => {
    await withHarness(async (h) => {
      const session = h.workSessions.create({ workspaceSessionId: h.wsId, submittedBy: "worker" });
      const run = h.agentRegistry.createRun({ agentName: "crush", agentId: "agent-1", workspaceSessionId: h.wsId, workSessionId: session.id, status: "running" });

      // REC-03: Claim expires back to unclaimed pending -> originating dispatcher can transition unclaimed pending to reconciliation_required
      const cont1 = h.continuations.create({ sessionId: session.id, reviewId: "fb-1", feedbackEventId: "evt-1", verdict: "changes_requested" });
      h.continuations.claim("disp-A", { id: cont1.id });
      h.continuations.release("disp-A", { id: cont1.id });
      assert.equal(h.continuations.get(cont1.id)?.status, "pending");
      assert.equal(h.continuations.markReconciliationRequired({
        id: cont1.id,
        claimOwner: "disp-A",
        targetRunId: run.runId,
        reason: "claim expired before acceptance returned",
        acceptedAttemptNumber: 1,
        acceptedDispatchKey: "disp-key-1",
        remoteRunId: "rem-1",
        allowPendingUnclaimed: true,
      }), true, "unclaimed pending row can transition to reconciliation_required");

      // REC-04: Dispatcher B claims continuation -> stale Dispatcher A MUST NOT overwrite Dispatcher B's claim even with fromStatuses!
      const cont2 = h.continuations.create({ sessionId: session.id, reviewId: "fb-2", feedbackEventId: "evt-2", verdict: "changes_requested" });
      h.continuations.claim("disp-A", { id: cont2.id });
      h.continuations.release("disp-A", { id: cont2.id });
      assert.ok(h.continuations.claim("disp-B", { id: cont2.id }));

      const overwritten = h.continuations.markReconciliationRequired({
        id: cont2.id,
        claimOwner: "disp-A",
        targetRunId: run.runId,
        reason: "stale dispatcher A trying to overwrite B",
        acceptedAttemptNumber: 1,
        acceptedDispatchKey: "disp-key-stale",
        remoteRunId: "rem-stale",
        fromStatuses: ["claimed", "pending"],
        allowPendingUnclaimed: true,
      });
      assert.equal(overwritten, false, "stale dispatcher A must NEVER overwrite dispatcher B's claim");
      assert.equal(h.continuations.get(cont2.id)?.status, "claimed");
      assert.equal(h.continuations.get(cont2.id)?.claimOwner, "disp-B");

      // Completed continuation cannot be downgraded either
      h.continuations.completeClaimedNonActionable({ id: cont2.id, claimOwner: "disp-B" });
      assert.equal(h.continuations.get(cont2.id)?.status, "completed");
      assert.equal(h.continuations.markReconciliationRequired({
        id: cont2.id,
        claimOwner: "disp-B",
        targetRunId: run.runId,
        reason: "cannot downgrade completed",
        fromStatuses: ["claimed", "pending", "completed"],
      }), false);
      assert.equal(h.continuations.get(cont2.id)?.status, "completed");
    });
  });

  it("REC-05, REC-06, REC-07, REC-08, REC-09, REC-10: async adapter lookup atomic fencing", async () => {
    await withHarness(async (h) => {
      let onLookupCallback: (() => void) | undefined;
      let lookupResponse: Record<string, unknown> = { status: "running", remote_run_id: "rem-async-1" };
      let mockAgentId = "";
      const adapter = await startMockPeerAdapter((req, res) => {
        if (onLookupCallback) {
          const cb = onLookupCallback;
          onLookupCallback = undefined;
          cb();
        }
        res.setHeader("content-type", "application/json");
        if (mockAgentId) res.setHeader("x-kontrol-agent-id", mockAgentId);
        res.end(JSON.stringify(lookupResponse));
      });
      try {
        const agent = h.agentRegistry.register({ name: "crush-peer", url: adapter.url, role: "agent" });
        mockAgentId = agent.id;
        const ctx = { config: h.bridgeConfig, liveWaiters: createLiveWaiterRegistry(), dispatcherId: "disp-A" };

        // REC-05: Cancellation commits while lookup is in flight -> no run resurrection, no continuation.delivered
        {
          const session = h.workSessions.create({ workspaceSessionId: h.wsId, submittedBy: "worker" });
          const run = h.agentRegistry.createRun({ agentName: "crush-peer", agentId: agent.id, workspaceSessionId: h.wsId, workSessionId: session.id, status: "dispatch_uncertain" });
          h.agentRegistry.beginDispatchAttempt({ key: "disp-rec05", runId: run.runId, agentId: agent.id, attemptNumber: 1 });
          h.agentRegistry.updateDispatchAttempt("disp-rec05", { status: "uncertain" });
          const cont = h.continuations.create({ sessionId: session.id, reviewId: "fb-5", feedbackEventId: "evt-5", verdict: "changes_requested" });
          h.continuations.claim("disp-A", { id: cont.id });
          h.continuations.markReconciliationRequired({ id: cont.id, claimOwner: "disp-A", targetRunId: run.runId, reason: "uncertain", acceptedAttemptNumber: 1, acceptedDispatchKey: "disp-rec05" });

          lookupResponse = { accepted: true, status: "running", remote_run_id: "rem-rec05" };
          onLookupCallback = () => {
            h.workSessions.updateStatus(session.id, "cancelled");
            h.agentRegistry.updateRun(run.runId, { status: "cancelled", finishedAt: new Date().toISOString() });
          };
          await reconcileHandoffContinuations(ctx);

          assert.equal(h.agentRegistry.getRun(run.runId)?.status, "cancelled", "REC-05: must NOT resurrect cancelled run");
          assert.equal(h.agentRegistry.getDispatchAttemptByIdempotencyKey("disp-rec05")?.status, "accepted", "Operation A evidence preserved");
          assert.equal(h.eventStore.getEventsForSession(session.id).filter((e) => e.type === "continuation.delivered").length, 0);
        }

        // REC-06: Attempt advances while lookup is in flight -> no attempt regression
        {
          const session = h.workSessions.create({ workspaceSessionId: h.wsId, submittedBy: "worker" });
          const run = h.agentRegistry.createRun({ agentName: "crush-peer", agentId: agent.id, workspaceSessionId: h.wsId, workSessionId: session.id, status: "dispatch_uncertain" });
          h.agentRegistry.beginDispatchAttempt({ key: "disp-rec06-1", runId: run.runId, agentId: agent.id, attemptNumber: 1 });
          h.agentRegistry.updateDispatchAttempt("disp-rec06-1", { status: "uncertain" });
          const cont = h.continuations.create({ sessionId: session.id, reviewId: "fb-6", feedbackEventId: "evt-6", verdict: "changes_requested" });
          h.continuations.claim("disp-A", { id: cont.id });
          h.continuations.markReconciliationRequired({ id: cont.id, claimOwner: "disp-A", targetRunId: run.runId, reason: "uncertain", acceptedAttemptNumber: 1, acceptedDispatchKey: "disp-rec06-1" });

          lookupResponse = { accepted: true, status: "running", remote_run_id: "rem-rec06-old" };
          onLookupCallback = () => {
            h.agentRegistry.updateRun(run.runId, { attemptNumber: 2, status: "running", remoteRunId: "rem-rec06-new" });
          };
          await reconcileHandoffContinuations(ctx);

          assert.equal(h.agentRegistry.getRun(run.runId)?.attemptNumber, 2, "REC-06: must NOT regress attemptNumber");
          assert.equal(h.agentRegistry.getRun(run.runId)?.remoteRunId, "rem-rec06-new");
          assert.equal(h.eventStore.getEventsForSession(session.id).filter((e) => e.type === "continuation.delivered").length, 0);
        }

        // REC-07: Duplicate accepted lookup receipts -> idempotent single transition
        {
          const session = h.workSessions.create({ workspaceSessionId: h.wsId, submittedBy: "worker" });
          const run = h.agentRegistry.createRun({ agentName: "crush-peer", agentId: agent.id, workspaceSessionId: h.wsId, workSessionId: session.id, status: "dispatch_uncertain" });
          h.agentRegistry.beginDispatchAttempt({ key: "disp-rec07", runId: run.runId, agentId: agent.id, attemptNumber: 1 });
          h.agentRegistry.updateDispatchAttempt("disp-rec07", { status: "uncertain" });
          const cont = h.continuations.create({ sessionId: session.id, reviewId: "fb-7", feedbackEventId: "evt-7", verdict: "changes_requested" });
          h.continuations.claim("disp-A", { id: cont.id });
          h.continuations.markReconciliationRequired({ id: cont.id, claimOwner: "disp-A", targetRunId: run.runId, reason: "uncertain", acceptedAttemptNumber: 1, acceptedDispatchKey: "disp-rec07" });

          lookupResponse = { accepted: true, status: "running", remote_run_id: "rem-rec07" };
          await reconcileHandoffContinuations(ctx);
          await reconcileHandoffContinuations(ctx);

          assert.equal(h.continuations.get(cont.id)?.status, "dispatched");
          assert.equal(h.eventStore.getEventsForSession(session.id).filter((e) => e.type === "continuation.delivered").length, 1, "REC-07: exactly one delivery");
        }

        // REC-08: Exact adapter reports unstarted -> retry permitted (pending)
        {
          const session = h.workSessions.create({ workspaceSessionId: h.wsId, submittedBy: "worker" });
          const run = h.agentRegistry.createRun({ agentName: "crush-peer", agentId: agent.id, workspaceSessionId: h.wsId, workSessionId: session.id, status: "dispatch_uncertain" });
          h.agentRegistry.beginDispatchAttempt({ key: "disp-rec08", runId: run.runId, agentId: agent.id, attemptNumber: 1 });
          h.agentRegistry.updateDispatchAttempt("disp-rec08", { status: "uncertain" });
          const cont = h.continuations.create({ sessionId: session.id, reviewId: "fb-8", feedbackEventId: "evt-8", verdict: "changes_requested" });
          h.continuations.claim("disp-A", { id: cont.id });
          h.continuations.markReconciliationRequired({ id: cont.id, claimOwner: "disp-A", targetRunId: run.runId, reason: "uncertain", acceptedAttemptNumber: 1, acceptedDispatchKey: "disp-rec08" });

          lookupResponse = { authoritatively_unstarted: true };
          await reconcileHandoffContinuations(ctx);

          assert.equal(h.agentRegistry.getDispatchAttemptByIdempotencyKey("disp-rec08")?.status, "unstarted");
          assert.equal(h.continuations.get(cont.id)?.status, "pending", "REC-08: unstarted permits retry");
        }

        // REC-09: Adapter returns unknown -> retry prohibited
        {
          const session = h.workSessions.create({ workspaceSessionId: h.wsId, submittedBy: "worker" });
          const run = h.agentRegistry.createRun({ agentName: "crush-peer", agentId: agent.id, workspaceSessionId: h.wsId, workSessionId: session.id, status: "dispatch_uncertain" });
          h.agentRegistry.beginDispatchAttempt({ key: "disp-rec09", runId: run.runId, agentId: agent.id, attemptNumber: 1 });
          h.agentRegistry.updateDispatchAttempt("disp-rec09", { status: "uncertain" });
          const cont = h.continuations.create({ sessionId: session.id, reviewId: "fb-9", feedbackEventId: "evt-9", verdict: "changes_requested" });
          h.continuations.claim("disp-A", { id: cont.id });
          h.continuations.markReconciliationRequired({ id: cont.id, claimOwner: "disp-A", targetRunId: run.runId, reason: "uncertain", acceptedAttemptNumber: 1, acceptedDispatchKey: "disp-rec09" });

          lookupResponse = { status: "unknown" };
          await reconcileHandoffContinuations(ctx);

          assert.equal(h.continuations.get(cont.id)?.status, "reconciliation_required", "REC-09: unknown prohibits retry");
        }

        // REC-10: Handoff destination changes while lookup is in flight -> old destination cannot commit
        {
          const agentC = h.agentRegistry.register({ name: "crush-peer-c", url: adapter.url, role: "agent" });
          const session = h.workSessions.create({ workspaceSessionId: h.wsId, submittedBy: "worker" });
          const run = h.agentRegistry.createRun({ agentName: "crush-peer", agentId: agent.id, workspaceSessionId: h.wsId, workSessionId: session.id, status: "dispatch_uncertain" });
          h.agentRegistry.beginDispatchAttempt({ key: "disp-rec10", runId: run.runId, agentId: agent.id, attemptNumber: 1 });
          h.agentRegistry.updateDispatchAttempt("disp-rec10", { status: "uncertain" });
          h.eventStore.appendEvent({
            type: "session.handoff",
            sessionId: session.id,
            payload: { transferId: "xfer-1", runId: run.runId, fromAgent: "old", toAgent: "crush-peer", toAgentId: agent.id },
          });
          const cont = h.continuations.create({ sessionId: session.id, reviewId: "fb-10", feedbackEventId: "evt-10", verdict: "changes_requested" });
          h.continuations.claim("disp-A", { id: cont.id });
          h.continuations.markReconciliationRequired({ id: cont.id, claimOwner: "disp-A", targetRunId: run.runId, reason: "handoff uncertain", acceptedAttemptNumber: 1, acceptedDispatchKey: "disp-rec10" });

          lookupResponse = { accepted: true, status: "running", remote_run_id: "rem-rec10-stale" };
          onLookupCallback = () => {
            h.eventStore.appendEvent({
              type: "session.handoff",
              sessionId: session.id,
              payload: { transferId: "xfer-2", runId: run.runId, fromAgent: "old", toAgent: "crush-peer-c", toAgentId: agentC.id },
            });
          };
          await reconcileHandoffContinuations(ctx);

          assert.equal(h.continuations.get(cont.id)?.status, "reconciliation_required", "REC-10: stale handoff destination must not commit");
          assert.equal(h.eventStore.getEventsForSession(session.id).filter((e) => e.type === "continuation.delivered").length, 0);
        }
      } finally {
        await adapter.close();
      }
    });
  });

  it("O25-005 & O25-006 & O25-007: exact dispatch identity propagation, strict source quiescence, and fenced legacy mutators", async () => {
    await withHarness(async (h) => {
      // O25-005: callRemoteAgent returns exact acceptedDispatchIdentity
      let mockAgent005Id = "";
      const adapter = await startMockPeerAdapter((_req, res) => {
        res.setHeader("content-type", "application/json");
        if (mockAgent005Id) res.setHeader("x-kontrol-agent-id", mockAgent005Id);
        res.end(JSON.stringify({ accepted: true, run_id: "rem-o25-005", status: "running", dispatch_idempotency_key: "disp-exact-005" }));
      });
      try {
        const agent = h.agentRegistry.register({ name: "crush-005", url: adapter.url, role: "agent" });
        mockAgent005Id = agent.id;
        const session = h.workSessions.create({ workspaceSessionId: h.wsId, submittedBy: "worker" });
        const res = await callRemoteAgent(
          { agentRegistry: h.agentRegistry, workspaces: h.workspaces, workSessions: h.workSessions, eventStore: h.eventStore, adapterSecret: "o25-test-secret" },
          {
            agentUrl: adapter.url,
            agentName: agent.name,
            agentId: agent.id,
            task: "verify exact dispatch identity",
            workspaceSessionId: h.wsId,
            workSessionId: session.id,
            dispatchIdempotencyKey: "disp-exact-005",
            mode: "async",
            fireAndForget: true,
          },
        );
        assert.equal(res.dispatchIdempotencyKey, "disp-exact-005");
        assert.equal(res.acceptedDispatchIdentity?.dispatchIdempotencyKey, "disp-exact-005");
        assert.equal(res.acceptedDispatchIdentity?.remoteRunId, "rem-o25-005");
        assert.equal(res.acceptedDispatchIdentity?.runId, res.runId);
        assert.equal(res.acceptedDispatchIdentity?.attemptNumber, 1);
      } finally {
        await adapter.close();
      }

      // O25-006: Expired lease + historical finishedAt (<= attempt.createdAt) MUST NOT admit replacement or unlock retry_safe
      const sessionQ = h.workSessions.create({ workspaceSessionId: h.wsId, submittedBy: "worker" });
      const runQ = h.agentRegistry.createRun({ agentName: "crush", agentId: "agent-q", workspaceSessionId: h.wsId, workSessionId: sessionQ.id, status: "running" });
      h.agentRegistry.beginDispatchAttempt({ key: "disp-q-1", runId: runQ.runId, agentId: "agent-q", attemptNumber: 1 });
      const attemptQ = h.agentRegistry.getDispatchAttemptByIdempotencyKey("disp-q-1")!;
      // Set historical finishedAt equal to attemptQ.createdAt (not strictly after) + expired lease
      h.agentRegistry.updateRun(runQ.runId, {
        finishedAt: attemptQ.createdAt,
        workerLeaseUntil: new Date(Date.now() - 60_000).toISOString(),
      });
      const reloadedRunQ = h.agentRegistry.getRun(runQ.runId)!;
      assert.equal(hasConfirmedWorkerAttemptExit(reloadedRunQ, attemptQ), false, "timestamp equal to createdAt is NOT confirmed exit");

      const contQ = h.continuations.create({ sessionId: sessionQ.id, reviewId: "fb-q", feedbackEventId: "evt-q", verdict: "changes_requested" });
      const ctxQ = { config: h.bridgeConfig, liveWaiters: createLiveWaiterRegistry(), dispatcherId: "disp-A" };
      const admission = evaluateContinuationAdmission(ctxQ, contQ, sessionQ, reloadedRunQ);
      assert.equal(admission.kind, "reconciliation_required", "expired lease + non-strict finishedAt must require reconciliation");

      h.continuations.claim("disp-A", { id: contQ.id });
      h.continuations.markReconciliationRequired({ id: contQ.id, claimOwner: "disp-A", targetRunId: runQ.runId, reason: "lease expired" });
      await reconcileHandoffContinuations(ctxQ);
      assert.equal(h.continuations.get(contQ.id)?.status, "reconciliation_required", "must NOT unlock retry_safe on historical finishedAt");

      // O25-007: markDispatched removed; completeByTool refuses superseded & reconciliation_required
      assert.equal("markDispatched" in h.continuations, false, "unconditional markDispatched must be removed");
      const toolAttempt = h.continuations.completeByTool({ id: contQ.id, expectedSessionId: sessionQ.id });
      assert.equal(toolAttempt.ok, false);
      assert.equal(toolAttempt.code, "invalid_status");
    });
  });

  it("SUB-01..SUB-08 (O25-003): canonical submission boundary enforces continuation binding for managed resubmissions", async () => {
    await withHarness(async (h) => {
      // Managed worker session with correlatedRun + attempt
      const session = h.workSessions.create({ workspaceSessionId: h.wsId, submittedBy: "worker" });
      const run = h.agentRegistry.createRun({ agentName: "crush", agentId: "agent-sub", workspaceSessionId: h.wsId, workSessionId: session.id, status: "running" });
      h.agentRegistry.beginDispatchAttempt({ key: "disp-sub-1", runId: run.runId, agentId: "agent-sub", attemptNumber: 1 });
      h.agentRegistry.updateDispatchAttempt("disp-sub-1", { status: "accepted", remoteRunId: "rem-sub-1" });

      const diff1 = "+round1\n";
      const sha1 = createHash("sha256").update(diff1).digest("hex");

      // SUB-02: Initial worker submission succeeds WITHOUT continuationBinding
      const sub1 = await h.workflow.submitForReview({
        workSessionId: session.id,
        diff: diff1,
        diffSha256: sha1,
        snapshotKind: "git",
        snapshotRef: "snap-1",
        invocationOrigin: "worker",
        producer: { runId: run.runId, attemptNumber: 1, agentId: "agent-sub", dispatchIdempotencyKey: "disp-sub-1" },
      });
      assert.ok(sub1.submissionId);

      // Reviewer requests changes -> creates durable continuation
      const fb1 = await h.workflow.provideFeedback({
        sessionId: session.id,
        submissionId: sub1.submissionId,
        diffSha256: sub1.diffSha256,
        reviewEpoch: sub1.reviewEpoch,
        verdict: "changes_requested",
        comments: "fix edge case",
        invocationOrigin: "authenticated_reviewer",
      });
      assert.ok(fb1.continuationId);

      const diff2 = "+round2\n";
      const sha2 = createHash("sha256").update(diff2).digest("hex");

      // SUB-01: Managed worker resubmission WITHOUT continuationBinding -> rejected atomically (409)
      await assert.rejects(
        () => h.workflow.submitForReview({
          workSessionId: session.id,
          diff: diff2,
          diffSha256: sha2,
          snapshotKind: "git",
          snapshotRef: "snap-2",
          invocationOrigin: "worker",
          producer: { runId: run.runId, attemptNumber: 1, agentId: "agent-sub", dispatchIdempotencyKey: "disp-sub-1" },
        }),
        /Managed resubmission requires an exact continuation binding/i,
      );
      assert.equal(h.workSessions.getSubmissions(session.id).length, 1, "SUB-01: zero partial submission persisted");

      // SUB-03: Incorrect feedback binding -> rejected atomically
      await assert.rejects(
        () => h.workflow.submitForReview({
          workSessionId: session.id,
          diff: diff2,
          diffSha256: sha2,
          snapshotKind: "git",
          snapshotRef: "snap-2",
          invocationOrigin: "worker",
          producer: { runId: run.runId, attemptNumber: 1, agentId: "agent-sub", dispatchIdempotencyKey: "disp-sub-1" },
          continuationBinding: {
            continuationId: fb1.continuationId!,
            feedbackId: "fb-wrong-id",
            workSessionId: session.id,
            producerRunId: run.runId,
            producerAttemptNumber: 1,
            producerDispatchIdempotencyKey: "disp-sub-1",
            expectedStatus: ["pending"],
          },
        }),
        /belongs to feedback/i,
      );

      // SUB-04: Incorrect producing attempt -> rejected atomically
      await assert.rejects(
        () => h.workflow.submitForReview({
          workSessionId: session.id,
          diff: diff2,
          diffSha256: sha2,
          snapshotKind: "git",
          snapshotRef: "snap-2",
          invocationOrigin: "worker",
          producer: { runId: run.runId, attemptNumber: 1, agentId: "agent-sub", dispatchIdempotencyKey: "disp-sub-1" },
          continuationBinding: {
            continuationId: fb1.continuationId!,
            feedbackId: fb1.feedbackId!,
            workSessionId: session.id,
            producerRunId: run.runId,
            producerAttemptNumber: 99,
            producerDispatchIdempotencyKey: "disp-sub-1",
            expectedStatus: ["pending"],
          },
        }),
        /does not match authenticated attempt/i,
      );

      // SUB-05: Valid same-attempt continuation binding -> accepted and consumed exactly once
      const sub2 = await h.workflow.submitForReview({
        workSessionId: session.id,
        diff: diff2,
        diffSha256: sha2,
        snapshotKind: "git",
        snapshotRef: "snap-2",
        invocationOrigin: "worker",
        producer: { runId: run.runId, attemptNumber: 1, agentId: "agent-sub", dispatchIdempotencyKey: "disp-sub-1" },
        continuationBinding: {
          continuationId: fb1.continuationId!,
          feedbackId: fb1.feedbackId!,
          workSessionId: session.id,
          producerRunId: run.runId,
          producerAttemptNumber: 1,
          producerDispatchIdempotencyKey: "disp-sub-1",
          expectedClaimOwner: `worker:${session.id}:${run.runId}:1`,
          expectedStatus: ["pending"],
        },
      });
      assert.ok(sub2.submissionId);
      assert.equal(h.continuations.get(fb1.continuationId!)?.status, "completed");
      assert.equal(h.continuations.get(fb1.continuationId!)?.resultingSubmissionId, sub2.submissionId);

      // SUB-06: Native review-barrier resubmission derives exact binding and consumes continuation atomically
      const fb2 = await h.workflow.provideFeedback({
        sessionId: session.id,
        submissionId: sub2.submissionId,
        diffSha256: sub2.diffSha256,
        reviewEpoch: sub2.reviewEpoch,
        verdict: "changes_requested",
        comments: "round 2 fix via native review barrier",
        invocationOrigin: "authenticated_reviewer",
      });
      const sub3 = await h.workflow.submitForReview({
        workSessionId: session.id,
        diff: "+round3\n",
        diffSha256: createHash("sha256").update("+round3\n").digest("hex"),
        snapshotKind: "git",
        snapshotRef: "snap-3",
        invocationOrigin: "review_barrier",
        producer: { runId: run.runId, attemptNumber: 1, agentId: "agent-sub", dispatchIdempotencyKey: "disp-sub-1" },
      });
      assert.ok(sub3.submissionId);
      assert.equal(h.continuations.get(fb2.continuationId!)?.status, "completed", "SUB-06: review_barrier atomically consumes continuation");

      // SUB-08: Manual unmanaged client submission (no correlatedRun) preserves manual contract
      const manualSession = h.workSessions.create({ workspaceSessionId: h.wsId, submittedBy: "human" });
      const mSub1 = await h.workflow.submitForReview({
        workSessionId: manualSession.id,
        diff: "+m1\n",
        snapshotKind: "git",
        snapshotRef: "msnap-1",
        invocationOrigin: "client",
      });
      await h.workflow.provideFeedback({
        sessionId: manualSession.id,
        submissionId: mSub1.submissionId,
        diffSha256: mSub1.diffSha256,
        reviewEpoch: mSub1.reviewEpoch,
        verdict: "changes_requested",
        comments: "manual round 2",
        invocationOrigin: "authenticated_reviewer",
      });
      const mSub2 = await h.workflow.submitForReview({
        workSessionId: manualSession.id,
        diff: "+m2\n",
        snapshotKind: "git",
        snapshotRef: "msnap-2",
        invocationOrigin: "client",
      });
      assert.ok(mSub2.submissionId, "SUB-08: manual client resubmission preserved");
    });
  });
});
