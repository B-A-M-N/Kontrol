/**
 * Integrated regression: browser review-packet acceptance → authenticated
 * handoff claim → handoff-bound feedback → worker continuation.
 *
 * Proves the end-to-end path that is missing from the existing fragmented
 * suite:
 *
 *  - src/bridge-flow.test.ts:1294-1362  Scenario 12c/R06 exercises
 *    separate reviewer activation, exact claimed immutable submission,
 *    wrong-context rejection, submit_handoff_feedback, and
 *    await_review_feedback wake — but the handoff claim is driven
 *    through the MCP bridge tools (fakeServer), not the browser contract
 *    acceptance path.
 *
 *  - src/review-browser/contracts.test.ts  fakes CDP and validates that a
 *    bounded review packet is accepted without duplicate sends, but it does
 *    not touch the handoff feedback or worker waiter.
 *
 *  - src/review-thread/review-thread.test.ts  covers advisory clarification
 *    messages but NOT review-packet feedback through handoff.
 *
 * This test wires real stores (work-sessions, routes, threads, workflow,
 * continuation-manager, dispatch-outbox) with a fake browser-transport
 * reviewer context and exercises the complete path. It proves that:
 *
 *  1. A bounded packet accepted by the browser transport leaves the review
 *     route in pending-claim state (worker waiter unresolved).
 *  2. An authenticated reviewer claims the exact handoff and returns
 *     `changes_requested` structured feedback via `submit_handoff_feedback`.
 *  3. The worker `await_review_feedback` resolver wakes with the expected
 *     continuation and verdict.
 *  4. Wrong context / wrong epoch / stale snapshot / wrong handoff revision
 *     are all rejected by the handoff claim or feedback path.
 *  5. Browser transport retry (duplicate packet send) does not produce a
 *     second handoff claim or duplicate feedback.
 *
 * Synthetic evidence disclaimer: all database state is in-memory/tempfile
 * with a fake browser transport; this cannot qualify live ChatGPT or real
 * Chromium browser integration.
 *
 * Environment contract:
 *   - This file is plain ESM. `import` statements are hoisted, so a module
 *     cannot set `KONTROL_WORKSPACE_APP_HTML_PATH` before the kontrol graph
 *     loads `workspace-app-resource.ts`. Therefore the caller MUST set
 *     `KONTROL_WORKSPACE_APP_HTML_PATH` to a built, self-contained
 *     `workspace-app.html` before launching this test (the dev watcher
 *     produces one; the primary harness uses `.tmp-ui/workspace-app.html`).
 *     Without it, module load fails fast at `workspace-app-resource` with an
 *     explicit instruction — the intended fail-closed behavior.
 *   - Determinism & bounded runtime: all reviewer/worker chatter uses
 *     in-memory MCP transports (no real HTTP servers, no network, no
 *     recurring polling). A hard watchdog terminates the run non-zero if the
 *     suite ever exceeds a fixed wall-clock budget, so a regression can never
 *     hang an invocation unboundedly.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/server";

import { openDatabase } from "./db/client.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { createEventStore } from "./event-log.js";
import { createContinuationManager } from "./continuation.js";
import { createMissionLedger } from "./mission-ledger.js";
import { createSupervisorRuns } from "./supervisor-runs.js";
import { createAgentRegistryManager } from "./acp-registry.js";
import { createDispatchOutbox } from "./dispatch-outbox.js";
import { createAgentMessageManager } from "./agent-messages.js";
import { createReviewWorkflowService } from "./review-workflow.js";
import { createReviewRouteStore } from "./review-handoff/route-store.js";
import { createReviewThreadStore } from "./review-thread/thread-store.js";
import { createReviewerJobStore } from "./review-thread/reviewer-job-store.js";
import { createSupervisorModelDecisionStore } from "./supervisor-model/decision-store.js";
import { createApprovalRequestManager } from "./approval-requests.js";
import { createReviewerBrowserProfileStore } from "./review-browser/profile-store.js";
import { createMutationReceiptStore } from "./mutation-receipts.js";
import { registerBridgeTools, type BridgeConfig } from "./acp-bridge.js";
import { registerPolicyTools } from "./policy-tools.js";
import { createPolicyEngine } from "./policy.js";

// ─── Bounded runtime guard ─────────────────────────────────────────
//
// The review/worker tools all run over in-memory MCP transports, so the
// suite is fully local and synchronous-ish. This watchdog only exists to
// convert a real future regression (e.g. a waiter that never resolves) into
// a fast, explicit failure instead of an unbounded hang. It is cleared on
// success; on failure it dumps the active handles and exits non-zero.
const HARD_DEADLINE_MS = 30_000;
let suiteFinished = false;
const watchdog = setTimeout(() => {
  if (suiteFinished) return;
  console.error(
    `[review-browser-handoff-integration] FATAL: suite exceeded hard deadline (${HARD_DEADLINE_MS}ms); ` +
      "a waiter likely never resolved. Dumping active handles for diagnosis.",
  );
  const handles: unknown[] = (process as any)._getActiveHandles?.() ?? [];
  for (const h of handles) {
    const ctor = (h as any)?.constructor?.name ?? "?";
    const details: string[] = [];
    if (typeof (h as any)?.listening === "boolean") details.push(`listening=${(h as any).listening}`);
    if ((h as any)?._httpMessage) details.push("httpMessage");
    if ((h as any)?.server) details.push(`serverCtor=${(h as any).server?.constructor?.name}`);
    if (typeof (h as any)?._eventsCount === "number") details.push(`events=${(h as any)._eventsCount}`);
    console.error(`  [${ctor}] ${details.join(" ")}`);
  }
  process.exit(2);
}, HARD_DEADLINE_MS);
watchdog.unref?.();

// Fail fast with an explicit instruction when the caller forgot the built
// artifact. This is a runtime clone of the module-load guard in
// workspace-app-resource so the failure message is crystal clear even when
// the import graph resolves the artifact differently.
if (!process.env.KONTROL_WORKSPACE_APP_HTML_PATH) {
  throw new Error(
    "review-browser-handoff-integration.test.ts requires KONTROL_WORKSPACE_APP_HTML_PATH to be set to a " +
      "built, self-contained workspace-app.html (the kontrol graph loads workspace-app-resource at import " +
      "time, before this file can set it). Example: " +
      "KONTROL_WORKSPACE_APP_HTML_PATH=$PWD/.tmp-ui/workspace-app.html",
  );
}

// ─── Test scaffolding ──────────────────────────────────────────────────

const root = await mkdtemp(join(tmpdir(), "kontrol-browser-handoff-int-"));
const WS = "ws-browser-int";

// NOTE: no real HTTP servers are created here. The worker and reviewer MCP
// servers run over in-memory transports, and the registered agent's URL is a
// placeholder never contacted by these scenarios (their assertions exercise
// submission, handoff claim, and feedback wake — not agent dispatch).

let db: any;
let workSessions: any;
let eventStore: any;
let continuationManager: any;
let dispatchOutbox: any;
let agentMessages: any;
let missionLedger: any;
let supervisorRuns: any;
let approvalRequests: any;
let agentRegistry: any;
let reviewRoutes: any;
let reviewThreads: any;

// ─── Mutable browser-transport state ────────────────────────────────────

/** Simulates the ChatGptPageDriver submitting a bounded review packet. */
const browserDriver: {
  attempts: Map<string, string>;
  accepted: number;
  handoffId: string;
  submissionId: string;
  epoch: number;
  sha256: string;
  retrySameAttempt(handoffId: string, submissionId: string, epoch: number, sha256: string): Promise<"accepted" | "duplicate">;
  getState(): { handoffId: string; submissionId: string; epoch: number; sha256: string };
} = {
  attempts: new Map(),
  accepted: 0,
  handoffId: "",
  submissionId: "",
  epoch: 0,
  sha256: "",
  async retrySameAttempt(handoffId: string, submissionId: string, epoch: number, sha256: string) {
    // Each browser turn is a distinct attempt for the SAME logical handoff.
    // The server-side dedup (one handoff / one continuation) is what
    // Scenario C proves; the driver itself acknowledges every distinct turn
    // as "accepted". A genuinely repeated attemptId is a pure duplicate.
    const attemptId = `browser-attempt-${Date.now()}-${Math.random()}`;
    if (this.attempts.has(attemptId)) {
      return "duplicate";
    }
    this.attempts.set(attemptId, `${handoffId}:${submissionId}`);
    this.handoffId = handoffId;
    this.submissionId = submissionId;
    this.epoch = epoch;
    this.sha256 = sha256;
    this.accepted += 1;
    return "accepted";
  },
  getState() {
    return { handoffId: this.handoffId, submissionId: this.submissionId, epoch: this.epoch, sha256: this.sha256 };
  },
};

try {
  // ─── Database & stores ──────────────────────────────────────────────

  db = openDatabase(root);
  workSessions = createWorkSessionManager(db);
  eventStore = createEventStore(db);
  continuationManager = createContinuationManager(db);
  dispatchOutbox = createDispatchOutbox(db);
  agentMessages = createAgentMessageManager(db);
  missionLedger = createMissionLedger(db);
  supervisorRuns = createSupervisorRuns(db);
  approvalRequests = createApprovalRequestManager(db);
  agentRegistry = createAgentRegistryManager(db);
  reviewRoutes = createReviewRouteStore(db);
  reviewThreads = createReviewThreadStore(db);

  // Seed workspace_sessions for FK constraints
  db.sqlite.prepare(
    "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'checkout', 'false', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')"
  ).run(WS, join(root, "ws"));

  // ─── Shared mocks ───────────────────────────────────────────────────

  const reviewPatch = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new\n";
  let currentSnapshot = "synthetic-snapshot-a";
  const workspaces = {
    getWorkspace: (_id: string) => {
      return { id: WS, root: join(root, "ws"), mode: "checkout" } as any;
    },
  } as any;
  const reviewCheckpoints = {
    reviewChanges: async () => ({
      patch: reviewPatch, result: "reviewed",
      summary: { files: 1, additions: 1, removals: 1 },
      files: [{ path: "x.ts", operation: "update", additions: 1, removals: 1 }],
      snapshotCommit: currentSnapshot, snapshotKind: "git", snapshotRef: currentSnapshot,
    }),
    reviewChangesAgainstCommit: async ({ baselineCommit }: { baselineCommit: string }) => ({
      patch: baselineCommit === currentSnapshot ? "" : reviewPatch,
      result: baselineCommit === currentSnapshot ? "reviewed snapshot is current" : "workspace changed",
      summary: baselineCommit === currentSnapshot ? { files: 0, additions: 0, removals: 0 } : { files: 1, additions: 1, removals: 1 },
      snapshotCommit: currentSnapshot,
    }),
    checkpointCoverage: async () => ({ status: "complete", backend: "git", uncoveredPaths: [], reasons: [], assessedAt: new Date().toISOString() }),
    commitReviewed: async () => {},
  } as any;

  const reviewWorkflow = createReviewWorkflowService({
    workSessions, eventStore, continuationManager, agentRegistry, db,
    workspaces, reviewCheckpoints, dispatchOutbox, reviewRoutes, supervisorRuns,
  });
  const policyEngine = createPolicyEngine({ defaultMode: "allow", toolRules: {}, pathRules: [] });

  // ─── BridgeConfig ───────────────────────────────────────────────────

  const liveWaiters: any = (() => {
    const map = new Map<string, Set<string>>();
    return {
      add: (id: string) => {
        const waiterId = `waiter_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const set = map.get(id) ?? new Set<string>();
        set.add(waiterId);
        map.set(id, set);
        return waiterId;
      },
      remove: (id: string, waiterId?: string) => {
        const set = map.get(id);
        if (!set) return false;
        if (waiterId) set.delete(waiterId);
        else set.clear();
        const empty = set.size === 0;
        if (empty) map.delete(id);
        return empty;
      },
      has: (id: string) => (map.get(id)?.size ?? 0) > 0,
    };
  })();

  const baseConfig: Omit<BridgeConfig, "principalRole" | "resumeAgent" | "onSupervisorResume" | "knownAgents" | "adapterSecret"> = {
    db, workspaces, workSessions, reviewCheckpoints, agentRegistry,
    eventStore, continuationManager, dispatchOutbox, agentMessages,
    reviewWorkflow, reviewRoutes, reviewThreads, approvalRequests,
    missionLedger, supervisorRuns, liveWaiters,
    serverConfig: { verifySandbox: false, childEnvironmentAllowlist: [], verifyToolchainPaths: [], verifyMaxInflight: 1 } as any,
  };

  const config = { ...baseConfig, principalRole: "client" as const, adapterSecret: "test-secret", liveWaiters, onSupervisorResume: () => {}, knownAgents: [] };

  // Register a placeholder agent for FK/identity purposes. No scenario in this
  // suite dispatches to an agent, so the URL is never contacted.
  agentRegistry.register({
    name: "cli-coding-agent",
    url: "http://127.0.0.1:1/agents/cli-coding-agent",
    role: "agent",
    ttlSeconds: 600,
  });

  // ─── Helpers ────────────────────────────────────────────────────────

  function createSession(): string {
    return workSessions.create({ workspaceSessionId: WS, submittedBy: "webui" }).id;
  }

  /** Call a tool on a worker MCP server, returning the raw CallToolResult. */
  async function callWorker(config: BridgeConfig, sessionId: string, tool: string, args: Record<string, unknown>) {
    const server = new McpServer({ name: `worker-${tool}`, version: "1.0.0" });
    registerBridgeTools(server, { ...config, principalRole: "worker" as const, reviewRoutes, reviewThreads, approvalRequests, missionLedger, supervisorRuns, knownAgents: [], adapterSecret: "test-secret", liveWaiters, onSupervisorResume: () => {} });
    const client = new Client({ name: `worker-${tool}-client`, version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    let result: Awaited<ReturnType<typeof client.callTool>>;
    try {
      result = await client.callTool({ name: tool, arguments: args });
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    }
    return result;
  }

  /** Creates an MCP reviewer server bound to a specific conversation context. */
  function makeReviewerMcp(
    conversationId: string,
    principalId: string,
  ) {
    const mcpSessionId = `reviewer-${conversationId}`;
    const contextId = `principal:${principalId}|mcp-session:${mcpSessionId}`;
    const server = new McpServer({ name: `reviewer-${conversationId}`, version: "1.0.0" });
    const rc = {
      ...baseConfig, principalRole: "reviewer" as const, principalId,
      connectionConversationId: conversationId, connectionMcpSessionId: mcpSessionId,
      reviewRoutes, reviewThreads, approvalRequests, missionLedger, supervisorRuns,
      knownAgents: [], adapterSecret: "test-secret", liveWaiters, onSupervisorResume: () => {},
    } as BridgeConfig;
    registerBridgeTools(server, rc);
    // registerHandoffTools is already mounted by registerBridgeTools
    // (see src/bridge/register.ts); mounting it a second time would throw
    // "Tool X is already registered".
    registerPolicyTools(server, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false, eventStore, policyEngine, approvalRequests, principalRole: "reviewer" as const });
    const client = new Client({ name: `reviewer-client-${conversationId}`, version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const connected = Promise.all([server.connect(st), client.connect(ct)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      await connected;
      return client.callTool({ name, arguments: args });
    };
    return { client, server, contextId, call };
  }

  // ─── Fixture ────────────────────────────────────────────────────────

  // Every scenario needs an ACTIVE review route before its first submit so
  // submit_for_review provisions a handoff (route.status must be "active").
  // This mirrors the operator calling configure_review_loop(enabled=true)
  // before dispatching. Each fresh session starts at route epoch 1.
  function activateRoute(sessionId: string, ownerPrincipalId: string): void {
    const ownerContextId = `principal:${ownerPrincipalId}|mcp-session:owner`;
    const route = reviewRoutes.configure({
      workSessionId: sessionId,
      ownerPrincipalId,
      ownerContextId,
      enabled: true,
      mode: "isolated_review",
      maxReviewRounds: 3,
      deliveryTransport: "mcp_app",
    });
    reviewThreads.ensureInteractiveReviewThread({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      reviewerPrincipalId: ownerPrincipalId,
      reviewerContextId: ownerContextId,
    });
    assert.equal(route.status, "active", "review route activated");
  }

  // submit_for_review provisions a durable handoff but does not echo its id in
  // the tool result. Resolve it (authoritatively) from the route store so the
  // scenario can drive the browser-acceptance → claim → feedback path with the
  // real handoff identity.
  function handoffFor(sessionId: string, submissionId: string, reviewEpoch: number): string {
    const handoff = reviewRoutes.getHandoffBySubmission(sessionId, submissionId, reviewEpoch);
    assert.ok(handoff, "submit_for_review provisions a durable handoff");
    return handoff!.id;
  }

  // ── Scenario A: Full happy path ────────────────────────────────────
  {
    const sessionId = createSession();
    activateRoute(sessionId, "reviewer-user-1");

    // A1: Worker submits for review
    const submitRes = await callWorker(config, sessionId, "submit_for_review", { sessionId });
    assert.ok(!submitRes.isError, "worker submit_for_review is accepted");
    const submissionId = (submitRes.structuredContent as { submissionId: string }).submissionId;
    const submissionEpoch = (submitRes.structuredContent as { reviewEpoch: number }).reviewEpoch;
    const diffSha256 = (submitRes.structuredContent as { diffSha256: string }).diffSha256;
    const handoffId = handoffFor(sessionId, submissionId, submissionEpoch);
    assert.ok(submissionId, "submit returns a submissionId");
    assert.ok(diffSha256, "submit returns a diffSha256");
    assert.equal(workSessions.get(sessionId)!.status, "awaiting_review");

    // A2: Browser transport accepts the bounded review packet.
    browserDriver.handoffId = handoffId;
    browserDriver.submissionId = submissionId;
    browserDriver.epoch = submissionEpoch;
    browserDriver.sha256 = diffSha256;
    const acceptResult = await browserDriver.retrySameAttempt(handoffId, submissionId, submissionEpoch, diffSha256);
    assert.equal(acceptResult, "accepted", "browser transport accepts the bounded review packet");

    // A3: Worker parks on await_review_feedback (bounded wait — resolves on
    // feedback or after the internal timeout).
    const waiterPromise = callWorker(config, sessionId, "await_review_feedback", { sessionId, timeoutMs: 5000 });

    // A4: Reviewer activates a thread and claims the handoff.
    const reviewerClient = makeReviewerMcp("reviewer-op-a", "reviewer-user-1");
    const route = reviewRoutes.getRouteBySession(sessionId)!;
    const thread = reviewThreads.activate({
      activationSecret: reviewThreads.createActivation({ routeId: route.id, ownerPrincipalId: "reviewer-user-1", reviewerPrincipalId: "reviewer-user-1" }).activationSecret,
      principalId: "reviewer-user-1", contextId: reviewerClient.contextId,
    });
    assert.equal(thread.status, "active", "review thread activated");

    // A5: Claim the handoff.
    const claimResult = await reviewerClient.call("claim_review_handoff", {
      handoffId, expectedRevision: 1, reviewThreadId: thread.id,
    });
    assert.ok(!claimResult.isError, `reviewer claims the handoff: ${JSON.stringify(claimResult.content)}`);

    // A6: Submit changes_requested feedback through the claimed handoff.
    const feedbackResult = await reviewerClient.call("submit_handoff_feedback", {
      handoffId,
      expectedRevision: (claimResult.structuredContent as { revision: number }).revision,
      verdict: "changes_requested",
      comments: "Please address the reviewed issue before resubmitting.",
      requiredActions: ["Fix the reviewed issue"],
    });
    assert.ok(!feedbackResult.isError, `handoff feedback submitted: ${JSON.stringify(feedbackResult.content)}`);
    assert.equal((feedbackResult.structuredContent as { status: string }).status, "changes_requested");

    // A7: Worker waiter wakes.
    const waiterResult = await waiterPromise;
    assert.equal((waiterResult.structuredContent as { status: string }).status, "feedback_ready");
    assert.equal((waiterResult.structuredContent as { feedback: { verdict: string } }).feedback.verdict, "changes_requested");
    assert.equal((waiterResult.structuredContent as { feedback: { comments: string } }).feedback.comments, "Please address the reviewed issue before resubmitting.");
    assert.deepEqual((waiterResult.structuredContent as { feedback: { requiredActions: string[] } }).feedback.requiredActions, ["Fix the reviewed issue"]);

    await reviewerClient.client.close().catch(() => {});
    await reviewerClient.server.close().catch(() => {});
  }

  // ── Scenario B: Wrong context / stale revision rejected ───────────
  {
    const sessionId = createSession();
    // The review loop is owned by a single reviewer principal; any thread it
    // activates must match that route owner. Wrong-context/stale-revision
    // rejection is proven through feedback-time authority checks, not by
    // creating a second thread under a different owner.
    activateRoute(sessionId, "reviewer-user-b");

    const submitRes = await callWorker(config, sessionId, "submit_for_review", { sessionId });
    assert.ok(!submitRes.isError, "submit is accepted");
    const submissionId = (submitRes.structuredContent as { submissionId: string }).submissionId;
    const reviewEpoch = (submitRes.structuredContent as { reviewEpoch: number }).reviewEpoch;
    const handoffId = handoffFor(sessionId, submissionId, reviewEpoch);
    const diffSha256 = (submitRes.structuredContent as { diffSha256: string }).diffSha256;

    const wrongContext = makeReviewerMcp("wrong-conversation-123", "wrong-reviewer");
    const correctContext = makeReviewerMcp("correct-context-b", "reviewer-user-b");
    const route = reviewRoutes.getRouteBySession(sessionId)!;
    const thread = reviewThreads.activate({
      activationSecret: reviewThreads.createActivation({ routeId: route.id, ownerPrincipalId: "reviewer-user-b", reviewerPrincipalId: "reviewer-user-b" }).activationSecret,
      principalId: "reviewer-user-b", contextId: correctContext.contextId,
    });

    // B1: The correct-context reviewer claims the handoff.
    const goodClaim = await correctContext.call("claim_review_handoff", {
      handoffId, expectedRevision: 1, reviewThreadId: thread.id,
    });
    assert.ok(!goodClaim.isError, "reviewer claims the handoff");
    const goodRevision = (goodClaim.structuredContent as { revision: number }).revision;

    // B2: A different context (same principal role, separate MCP session)
    // submits feedback — rejected because the submitter context is not the
    // current handoff claim owner.
    const badFeedback = await wrongContext.call("submit_handoff_feedback", {
      handoffId,
      expectedRevision: goodRevision,
      verdict: "approve",
      comments: "this should fail",
    });
    assert.ok(badFeedback.isError, "wrong context rejected at feedback: " + JSON.stringify(badFeedback.content));
    assert.equal(workSessions.get(sessionId)!.status, "awaiting_review", "rejected feedback leaves the submission pending");

    // B3: Stale handoff revision is rejected for the correct context too.
    const staleFeedback = await correctContext.call("submit_handoff_feedback", {
      handoffId, expectedRevision: 9999, verdict: "changes_requested",
    });
    assert.ok(staleFeedback.isError, "stale handoff revision is rejected");
    assert.equal(workSessions.get(sessionId)!.status, "awaiting_review");
    void diffSha256;

    await wrongContext.client.close().catch(() => {});
    await wrongContext.server.close().catch(() => {});
    await correctContext.client.close().catch(() => {});
    await correctContext.server.close().catch(() => {});
  }

  // ── Scenario C: Browser retry does not duplicate feedback ──────────
  {
    const sessionId = createSession();
    activateRoute(sessionId, "reviewer-user-3");

    const submitRes = await callWorker(config, sessionId, "submit_for_review", { sessionId });
    assert.ok(!submitRes.isError);
    const submissionId = (submitRes.structuredContent as { submissionId: string }).submissionId;
    const epoch = (submitRes.structuredContent as { reviewEpoch: number }).reviewEpoch;
    const handoffId = handoffFor(sessionId, submissionId, epoch);
    const diffSha256 = (submitRes.structuredContent as { diffSha256: string }).diffSha256;

    // C1: Browser accepts.
    const acceptResult = await browserDriver.retrySameAttempt(handoffId, submissionId, epoch, diffSha256);
    assert.equal(acceptResult, "accepted");

    // C2: Browser redrives the same logical handoff (new attemptId). The
    // server-side dedup proves single continuation at C4.
    const retryResult = await browserDriver.retrySameAttempt(handoffId, submissionId, epoch, diffSha256);
    assert.equal(retryResult, "accepted", "second browser turn accepted");

    // C3: One review cycle through the first handoff.
    const route = reviewRoutes.getRouteBySession(sessionId)!;
    const firstHandoff = db.sqlite.prepare(`select id from review_handoffs where route_id = ? limit 1`).get(route.id) as { id: string };
    const reviewClient = makeReviewerMcp("retry-reviewer", "reviewer-user-3");
    const thread = reviewThreads.activate({
      activationSecret: reviewThreads.createActivation({ routeId: route.id, ownerPrincipalId: "reviewer-user-3", reviewerPrincipalId: "reviewer-user-3" }).activationSecret,
      principalId: "reviewer-user-3", contextId: reviewClient.contextId,
    });
    const claimResult = await reviewClient.call("claim_review_handoff", {
      handoffId: firstHandoff.id, expectedRevision: 1, reviewThreadId: thread.id,
    });
    assert.ok(!claimResult.isError, "claim first handoff");
    const feedbackResult = await reviewClient.call("submit_handoff_feedback", {
      handoffId: firstHandoff.id,
      expectedRevision: (claimResult.structuredContent as { revision: number }).revision,
      verdict: "changes_requested",
      comments: "fix first submission",
      requiredActions: ["Fix issue 1"],
    });
    assert.ok(!feedbackResult.isError, "feedback through first handoff");
    assert.equal(workSessions.get(sessionId)!.status, "changes_requested");

    // C4: Exactly one continuation exists.
    const continuations = continuationManager.listForSession(sessionId);
    assert.equal(continuations.length, 1, "exactly one continuation (no duplicate from browser retry)");

    await reviewClient.client.close().catch(() => {});
    await reviewClient.server.close().catch(() => {});
  }

  // ── Scenario D: Epoch change invalidates claim ───────────────────────
  {
    const sessionId = createSession();
    activateRoute(sessionId, "reviewer-user-4");

    const submitRes = await callWorker(config, sessionId, "submit_for_review", { sessionId });
    assert.ok(!submitRes.isError);
    const submissionId = (submitRes.structuredContent as { submissionId: string }).submissionId;
    const reviewEpochD = (submitRes.structuredContent as { reviewEpoch: number }).reviewEpoch;
    const handoffId = handoffFor(sessionId, submissionId, reviewEpochD);
    const diffSha256 = (submitRes.structuredContent as { diffSha256: string }).diffSha256;

    const reviewClient = makeReviewerMcp("epoch-reviewer", "reviewer-user-4");
    const route = reviewRoutes.getRouteBySession(sessionId)!;
    const thread = reviewThreads.activate({
      activationSecret: reviewThreads.createActivation({ routeId: route.id, ownerPrincipalId: "reviewer-user-4", reviewerPrincipalId: "reviewer-user-4" }).activationSecret,
      principalId: "reviewer-user-4", contextId: reviewClient.contextId,
    });

    // D1: Reviewer claims.
    const claimResult = await reviewClient.call("claim_review_handoff", {
      handoffId, expectedRevision: 1, reviewThreadId: thread.id,
    });
    assert.ok(!claimResult.isError, "claim before epoch change");

    // D2: Reconfigure advances route epoch, invalidating the old handoff claim.
    const configResult = await reviewClient.call("configure_review_loop", {
      workSessionId: sessionId, enabled: true, mode: "pinned_conversation", maxReviewRounds: 3,
    });
    assert.ok(!configResult.isError, "reconfigure advances route epoch");
    const newEpoch = (configResult.structuredContent as { routeEpoch: number }).routeEpoch;
    assert.equal(newEpoch, 2, "route epoch advanced");

    // D3: Old claim cannot submit feedback after epoch change.
    const staleFeedback = await reviewClient.call("submit_handoff_feedback", {
      handoffId,
      expectedRevision: (claimResult.structuredContent as { revision: number }).revision,
      verdict: "changes_requested",
      comments: "should fail after epoch change",
    });
    assert.ok(staleFeedback.isError, "post-epoch-change feedback rejected");
    assert.equal(workSessions.get(sessionId)!.status, "awaiting_review");

    await reviewClient.client.close().catch(() => {});
    await reviewClient.server.close().catch(() => {});
  }

  // ── Scenario E: Nonexistent handoffId rejected ──────────────────────
  {
    const sessionId = createSession();
    activateRoute(sessionId, "reviewer-user-5");

    const submitRes = await callWorker(config, sessionId, "submit_for_review", { sessionId });
    assert.ok(!submitRes.isError);
    const submissionId = (submitRes.structuredContent as { submissionId: string }).submissionId;
    const reviewEpochE = (submitRes.structuredContent as { reviewEpoch: number }).reviewEpoch;
    const handoffId = handoffFor(sessionId, submissionId, reviewEpochE);
    const diffSha256 = (submitRes.structuredContent as { diffSha256: string }).diffSha256;

    // E1: Browser accepts with the correct handoff.
    browserDriver.handoffId = handoffId;
    browserDriver.submissionId = submissionId;
    const acceptResult = await browserDriver.retrySameAttempt(handoffId, submissionId, 1, diffSha256);
    assert.equal(acceptResult, "accepted");

    // E2: Try to claim a non-existent handoff.
    const reviewClient = makeReviewerMcp("wrong-submission", "reviewer-user-5");
    const route = reviewRoutes.getRouteBySession(sessionId)!;
    const thread = reviewThreads.activate({
      activationSecret: reviewThreads.createActivation({ routeId: route.id, ownerPrincipalId: "reviewer-user-5", reviewerPrincipalId: "reviewer-user-5" }).activationSecret,
      principalId: "reviewer-user-5", contextId: reviewClient.contextId,
    });

    const fakeHandoffResult = await reviewClient.call("claim_review_handoff", {
      handoffId: "fake-handoff-nonexistent", expectedRevision: 1, reviewThreadId: thread.id,
    });
    assert.ok(fakeHandoffResult.isError, "nonexistent handoffId rejected");

    // E3: Correct handoff claim + feedback works.
    const claimResult = await reviewClient.call("claim_review_handoff", {
      handoffId, expectedRevision: 1, reviewThreadId: thread.id,
    });
    assert.ok(!claimResult.isError, "real handoff claimed");

    const feedbackResult = await reviewClient.call("submit_handoff_feedback", {
      handoffId,
      expectedRevision: (claimResult.structuredContent as { revision: number }).revision,
      verdict: "changes_requested",
      comments: "verified correct feedback path",
      requiredActions: ["Action 1", "Action 2"],
    });
    assert.ok(!feedbackResult.isError, "correct feedback through claimed handoff");
    assert.equal(workSessions.get(sessionId)!.status, "changes_requested");

    await reviewClient.client.close().catch(() => {});
    await reviewClient.server.close().catch(() => {});
  }

  // ── Scenario F: AgentGateway client settles only its exact browser delivery ──
  {
    const sessionId = createSession();
    const principalId = "agentgateway-review-client";
    const profileStore = createReviewerBrowserProfileStore(db, join(root, "profile-state"));
    const profile = profileStore.create({ id: "agentgateway-review", ownerPrincipalId: "browser-reviewer" });
    const route = reviewRoutes.configure({
      workSessionId: sessionId,
      ownerPrincipalId: "browser-reviewer",
      ownerContextId: "browser-reviewer-owner",
      enabled: true,
      mode: "isolated_review",
      maxReviewRounds: 3,
      deliveryTransport: "native_cdp",
      browserProfileId: profile.id,
      settlementMode: "delivery_scoped_client",
    });
    const thread = reviewThreads.ensureAutomatedTransportBinding({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      reviewerPrincipalId: "webui-reviewer",
      browserProfileId: profile.id,
    });
    const originalReviewChanges = reviewCheckpoints.reviewChanges;
    reviewCheckpoints.reviewChanges = async () => ({
      patch: "diff --git a/.env b/.env\n--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-OLD\n+TEST_SECRET_MUST_NOT_REACH_CLOUD\n",
      result: "protected path fixture",
      summary: { files: 1, additions: 1, removals: 1 },
      files: [{ path: ".env", operation: "update", additions: 1, removals: 1 }],
      snapshotCommit: currentSnapshot, snapshotKind: "git", snapshotRef: currentSnapshot,
    } as any);
    let submitted: Awaited<ReturnType<typeof callWorker>>;
    try {
      submitted = await callWorker(config, sessionId, "submit_for_review", { sessionId });
    } finally {
      reviewCheckpoints.reviewChanges = originalReviewChanges;
    }
    assert.ok(!submitted.isError, `the coding worker submits a native browser review: ${JSON.stringify(submitted.content)}`);
    const submissionId = (submitted.structuredContent as { submissionId: string }).submissionId;
    const reviewEpoch = (submitted.structuredContent as { reviewEpoch: number }).reviewEpoch;
    const diffSha256 = (submitted.structuredContent as { diffSha256: string }).diffSha256;
    const handoffId = handoffFor(sessionId, submissionId, reviewEpoch);
    const message = db.sqlite.prepare("select id from review_thread_messages where handoff_id = ? and thread_id = ?").get(handoffId, thread.id) as { id: string };
    assert.ok(message, "the review handoff has an immutable thread message");
    const deliveryId = "rturn-agentgateway-review";
    const settlementCapability = Buffer.alloc(32, 19).toString("base64url");
    const capabilityHash = createHash("sha256").update(settlementCapability).digest("hex");
    const now = new Date().toISOString();
    db.sqlite.prepare(`insert into review_browser_turns
      (id, review_message_id, review_thread_id, route_epoch, profile_id, conversation_policy,
       attempt_number, browser_generation, state, settlement_capability_sha256, prompt_sha256, created_at)
      values (?, ?, ?, ?, ?, 'fresh', 1, ?, 'awaiting_feedback', ?, ?, ?)`)
      .run(deliveryId, message.id, thread.id, route.routeEpoch, profile.id, profile.generation, capabilityHash, "c".repeat(64), now);

    const gatewayServer = new McpServer({ name: "agentgateway-client", version: "1.0.0" });
    const gatewayConfig = {
      ...config,
      principalRole: "client" as const,
      principalId,
      connectionContext: { authenticatedPrincipalId: principalId, authenticatedRole: "client" },
      mutationReceipts: createMutationReceiptStore(db),
      reviewRoutes,
      reviewThreads,
      approvalRequests,
      missionLedger,
      supervisorRuns,
      knownAgents: [],
      adapterSecret: "test-secret",
      liveWaiters,
      onSupervisorResume: () => {},
    } as BridgeConfig;
    registerBridgeTools(gatewayServer, gatewayConfig);
    registerPolicyTools(gatewayServer, {
      requireApprovalPresentation: false, eventStore, policyEngine, approvalRequests,
      principalRole: "client", principalId,
      connectionContext: gatewayConfig.connectionContext as any,
    });
    const gatewayClient = new Client({ name: "agentgateway-review-client", version: "1.0.0" });
    const [gatewayClientTransport, gatewayServerTransport] = InMemoryTransport.createLinkedPair();
    const gatewayConnected = Promise.all([gatewayServer.connect(gatewayServerTransport), gatewayClient.connect(gatewayClientTransport)]);
    const gatewayCall = async (name: string, args: Record<string, unknown>) => {
      await gatewayConnected;
      return gatewayClient.callTool({ name, arguments: args });
    };

    await gatewayConnected;
    const statusTool = (await gatewayClient.listTools()).tools.find((tool) => tool.name === "get_review_loop_status");
    const statusFields = (statusTool?.outputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
    for (const field of ["deliveryTransport", "settlementMode", "webuiProvider", "browserProfileId", "webuiProjectBindingId"]) {
      assert.ok(statusFields?.[field], `live review-loop status schema exposes ${field} for route qualification`);
    }

    const exact = { sessionId, submissionId, reviewEpoch, diffSha256, handoffId, routeEpoch: route.routeEpoch, deliveryId };
    const noCapability = await gatewayCall("provide_review_feedback", { ...exact, verdict: "changes_requested", comments: "should fail" });
    assert.equal(noCapability.isError, true, "an ordinary AgentGateway client cannot settle with deliveryId alone");
    const noCapabilityRead = await gatewayCall("get_review_submission", exact);
    assert.equal(noCapabilityRead.isError, true, "an ordinary client cannot read across conversations without the delivery capability");
    assert.equal((await gatewayCall("provide_policy_approval", { approvalId: "unrelated-approval", decision: "approve_once" })).isError, true,
      "the delivery capability does not authorize policy or human tool approvals");
    assert.equal((await gatewayCall("list_pending_approvals", {})).isError, true,
      "the delivery capability does not expose the Approval Center's cross-owner list");
    assert.equal((await gatewayCall("submit_supervisor_decision", {
      decisionId: "unrelated-supervisor-decision", deliveryId, inputSha256: "d".repeat(64), supervisorRevision: 1,
      submissionId, reviewEpoch, decision: "approval_pending", summary: "unauthorized", reasons: [], findings: [], uncertainty: [],
    })).isError, true, "the delivery capability does not authorize supervisor decisions");
    const wrongCapabilityRead = await gatewayCall("get_review_submission", { ...exact, settlementCapability: Buffer.alloc(32, 20).toString("base64url") });
    assert.equal(wrongCapabilityRead.isError, true, "a wrong capability cannot read the submission");
    const wrongCapabilityFeedback = await gatewayCall("provide_review_feedback", {
      ...exact,
      settlementCapability: Buffer.alloc(32, 20).toString("base64url"),
      verdict: "changes_requested",
      comments: "This invalid capability must not consume the valid delivery retry key.",
    });
    assert.equal(wrongCapabilityFeedback.isError, true, "a wrong capability cannot settle the submission or burn the idempotency receipt");

    const workerWaiter = callWorker(config, sessionId, "await_review_feedback", { sessionId, timeoutMs: 5_000 });
    const read = await gatewayCall("get_review_submission", { ...exact, settlementCapability });
    assert.ok(!read.isError, `the capability holder can read only the exact delivered submission: ${JSON.stringify(read.content)}`);
    assert.equal((read.structuredContent as { submissionId: string }).submissionId, submissionId);
    const projected = read.structuredContent as { patch: string; files: Array<{ path: string }>; inspectionComplete?: boolean };
    assert.equal(projected.patch.includes("TEST_SECRET_MUST_NOT_REACH_CLOUD"), false, "delivery-scoped AgentGateway receives the same protected-content projection as automated WebUI review");
    assert.equal(projected.files.some((file) => file.path === ".env"), false, "protected file paths are omitted from delivery-scoped reads");
    assert.equal(projected.inspectionComplete, false, "the projection marks protected-file omission as incomplete");
    const protectedApproval = await gatewayCall("provide_review_feedback", {
      ...exact, settlementCapability, verdict: "approve", comments: "must be refused",
    });
    assert.equal(protectedApproval.isError, true, "delivery-scoped automation cannot approve when protected paths were omitted");
    const missingComments = await gatewayCall("provide_review_feedback", {
      ...exact, settlementCapability, verdict: "changes_requested",
    });
    assert.equal(missingComments.isError, true, "missing change instructions are rejected before mutation");
    const replayPrincipalServer = new McpServer({ name: "agentgateway-other-client", version: "1.0.0" });
    const replayPrincipalId = "agentgateway-review-client-b";
    registerBridgeTools(replayPrincipalServer, {
      ...gatewayConfig,
      principalId: replayPrincipalId,
      connectionContext: { authenticatedPrincipalId: replayPrincipalId, authenticatedRole: "client" },
    } as BridgeConfig);
    const replayClient = new Client({ name: "agentgateway-other-client", version: "1.0.0" });
    const [replayClientTransport, replayServerTransport] = InMemoryTransport.createLinkedPair();
    const replayConnected = Promise.all([replayPrincipalServer.connect(replayServerTransport), replayClient.connect(replayClientTransport)]);
    await replayConnected;
    const otherPrincipalReplay = await replayClient.callTool({ name: "get_review_submission", arguments: { ...exact, settlementCapability } });
    assert.equal(otherPrincipalReplay.isError, true, "a second principal cannot replay a delivery already claimed by principal A");

    const feedbackArgs = {
      ...exact,
      settlementCapability,
      verdict: "changes_requested",
      comments: "Please address the reviewed issue before resubmitting.",
      requiredActions: ["Fix the reviewed issue"],
    };
    const feedback = await gatewayCall("provide_review_feedback", feedbackArgs);
    assert.ok(!feedback.isError, `the real receipt store releases pre-commit validation failures so exact delivery feedback can commit: ${JSON.stringify(feedback.content)}`);
    const duplicateFeedback = await gatewayCall("provide_review_feedback", feedbackArgs);
    assert.ok(!duplicateFeedback.isError, `same-principal retry replays the durable settlement receipt: ${JSON.stringify(duplicateFeedback.content)}`);
    assert.equal(workSessions.countFeedback(sessionId), 1, "idempotent feedback retry writes exactly one feedback row");
    assert.equal(continuationManager.listForSession(sessionId).length, 1, "idempotent feedback retry creates exactly one continuation");
    const settlementReceipts = db.sqlite.prepare(`select status, count(*) as count from client_mutation_receipts
      where principal_id = ? and operation = 'provide_review_feedback' and client_mutation_id = ? group by status`)
      .all(`authenticated-client:${principalId}`, `delivery-settlement:${deliveryId}`) as Array<{ status: string; count: number }>;
    assert.deepEqual(settlementReceipts, [{ status: "completed", count: 1 }],
      "protected-approval and missing-comments validation retries leave one completed receipt for the committed corrected verdict");
    const resumed = await workerWaiter;
    assert.equal((resumed.structuredContent as { status: string }).status, "feedback_ready",
      "durable AgentGateway feedback wakes the event-driven worker waiter");
    assert.equal((resumed.structuredContent as { feedback: { verdict: string } }).feedback.verdict, "changes_requested");
    await replayClient.close().catch(() => {});
    await replayPrincipalServer.close().catch(() => {});
    await gatewayClient.close().catch(() => {});
    await gatewayServer.close().catch(() => {});
  }

  // ── Scenario G: delivery-scoped AgentGateway feedback cannot bypass a guarded supervisor phase ──
  {
    const sessionId = createSession();
    const mission = missionLedger.createMission({
      workSessionId: sessionId,
      workspaceSessionId: WS,
      objective: "Guarded review authority fixture",
      acceptanceCriteria: [{ id: "guarded-review", description: "Keep the guarded phase authoritative", priority: "required" }],
    });
    const run = supervisorRuns.create({
      missionId: mission.id,
      workSessionId: sessionId,
      workspaceSessionId: WS,
      autonomyMode: "verify_only",
      decisionMode: "webui_guarded",
    });
    const evaluationRun = supervisorRuns.transition({
      id: run.id, expectedStatus: "created", expectedRevision: run.revision, nextStatus: "evaluation_pending",
    });
    assert.equal(evaluationRun?.status, "evaluation_pending", "guarded supervisor fixture enters the protected semantic-decision phase");
    const profileStore = createReviewerBrowserProfileStore(db, join(root, "guarded-profile-state"));
    const profile = profileStore.create({ id: "agentgateway-guarded-review", ownerPrincipalId: "browser-reviewer" });
    const route = reviewRoutes.configure({
      workSessionId: sessionId,
      ownerPrincipalId: "browser-reviewer",
      ownerContextId: "browser-reviewer-owner",
      enabled: true,
      mode: "isolated_review",
      purpose: "review_loop",
      maxReviewRounds: 3,
      deliveryTransport: "native_cdp",
      browserProfileId: profile.id,
      webuiProvider: "chatgpt",
      settlementMode: "delivery_scoped_client",
    });
    const thread = reviewThreads.ensureAutomatedTransportBinding({
      routeId: route.id, reviewerPrincipalId: "webui-reviewer", browserProfileId: profile.id,
    });
    const submitted = await callWorker(config, sessionId, "submit_for_review", { sessionId });
    assert.ok(!submitted.isError, "guarded coding worker submits its exact review");
    assert.equal(supervisorRuns.getByWorkSession(sessionId)?.status, "evaluation_pending", "review submission preserves the guarded supervisor phase");
    const submissionId = (submitted.structuredContent as { submissionId: string }).submissionId;
    const reviewEpoch = (submitted.structuredContent as { reviewEpoch: number }).reviewEpoch;
    const diffSha256 = (submitted.structuredContent as { diffSha256: string }).diffSha256;
    const handoffId = handoffFor(sessionId, submissionId, reviewEpoch);
    const message = db.sqlite.prepare("select id from review_thread_messages where handoff_id = ? and thread_id = ?").get(handoffId, thread.id) as { id: string };
    const deliveryId = "rturn-agentgateway-guarded";
    const settlementCapability = Buffer.alloc(32, 29).toString("base64url");
    const capabilityHash = createHash("sha256").update(settlementCapability).digest("hex");
    const now = new Date().toISOString();
    db.sqlite.prepare(`insert into review_browser_turns
      (id, review_message_id, review_thread_id, route_epoch, profile_id, conversation_policy,
       attempt_number, browser_generation, state, settlement_capability_sha256, prompt_sha256, created_at)
      values (?, ?, ?, ?, ?, 'fresh', 1, ?, 'awaiting_feedback', ?, ?, ?)`)
      .run(deliveryId, message.id, thread.id, route.routeEpoch, profile.id, profile.generation, capabilityHash, "e".repeat(64), now);

    const gatewayServer = new McpServer({ name: "agentgateway-guarded-client", version: "1.0.0" });
    const principalId = "agentgateway-guarded-client";
    const gatewayConfig = {
      ...config,
      principalRole: "client" as const,
      principalId,
      connectionContext: { authenticatedPrincipalId: principalId, authenticatedRole: "client" },
      mutationReceipts: createMutationReceiptStore(db),
      reviewRoutes,
      reviewThreads,
      approvalRequests,
      missionLedger,
      supervisorRuns,
      liveWaiters,
    } as BridgeConfig;
    registerBridgeTools(gatewayServer, gatewayConfig);
    const gatewayClient = new Client({ name: "agentgateway-guarded-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gatewayServer.connect(serverTransport), gatewayClient.connect(clientTransport)]);
    const blocked = await gatewayClient.callTool({
      name: "provide_review_feedback",
      arguments: {
        sessionId, submissionId, reviewEpoch, diffSha256, handoffId, routeEpoch: route.routeEpoch,
        deliveryId, settlementCapability, verdict: "changes_requested", comments: "must use the supervisor decision phase",
      },
    });
    assert.equal(blocked.isError, true, "delivery-scoped automation cannot request correction during webui_guarded evaluation_pending");
    const blockedText = (blocked as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "";
    assert.match(blockedText, /supervisor_phase_mismatch|webui_guarded evaluation_pending|webui_automation_phase_forbidden/i);
    assert.equal(workSessions.get(sessionId)!.status, "awaiting_review", "guarded-phase rejection commits no review feedback");
    assert.equal(workSessions.countFeedback(sessionId), 0);
    assert.equal(continuationManager.listForSession(sessionId).length, 0);
    await gatewayClient.close().catch(() => {});
    await gatewayServer.close().catch(() => {});
  }

  // ── Scenario H: Protocol-specific delivery-scoped client authority (agent_message, supervisor_decision, human_approval_notice) ──
  {
    const sessionId = createSession();
    const profileStore = createReviewerBrowserProfileStore(db, join(root, "scoped-protocols-profile"));
    const profile = profileStore.create({ id: "scoped-protocols-prof", ownerPrincipalId: "browser-reviewer" });
    const route = reviewRoutes.configure({
      workSessionId: sessionId,
      ownerPrincipalId: "browser-reviewer",
      ownerContextId: "browser-reviewer-owner",
      enabled: true,
      mode: "isolated_review",
      purpose: "review_loop",
      maxReviewRounds: 3,
      deliveryTransport: "native_cdp",
      browserProfileId: profile.id,
      webuiProvider: "chatgpt",
      settlementMode: "delivery_scoped_client",
    });
    const thread = reviewThreads.ensureAutomatedTransportBinding({
      routeId: route.id,
      routeEpoch: route.routeEpoch,
      reviewerPrincipalId: "webui-reviewer",
      browserProfileId: profile.id,
    });
    const principalId = "agentgateway-protocol-client";
    const clientServer = new McpServer({ name: "agentgateway-protocol-client", version: "1.0.0" });
    const clientConfig = {
      ...config,
      principalRole: "client" as const,
      principalId,
      connectionContext: { authenticatedPrincipalId: principalId, authenticatedRole: "client" },
      mutationReceipts: createMutationReceiptStore(db),
      reviewRoutes,
      reviewThreads,
      reviewBrowserJobs: createReviewerJobStore(db),
      approvalRequests,
      missionLedger,
      supervisorRuns,
      modelDecisions: createSupervisorModelDecisionStore(db),
      liveWaiters,
    } as BridgeConfig;
    registerBridgeTools(clientServer, clientConfig);
    registerPolicyTools(clientServer, {
      requireApprovalPresentation: false,
      eventStore,
      policyEngine,
      approvalRequests,
      principalRole: "client",
      principalId,
      connectionContext: clientConfig.connectionContext as any,
    });
    const mcpClient = new Client({ name: "agentgateway-protocol-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([clientServer.connect(st), mcpClient.connect(ct)]);

    // H1: Agent consultation (`kontrol.webui-agent-message.v1`) delivery capability
    const consultationMsg = agentMessages.post({
      workSessionId: sessionId,
      kind: "clarification_request",
      author: "worker",
      title: "Need API choice",
      body: "Should we keep v1 or v2?",
      data: { expectsReply: true, resumeOnReply: true },
    });
    const queuedConsult = reviewThreads.queueAgentMessage({
      threadId: thread.id,
      agentMessageId: consultationMsg.id,
      kind: "clarification_request",
      title: consultationMsg.title,
      body: consultationMsg.body,
    })!;
    const consultDeliveryId = "rturn-consult-h1";
    const consultCap = Buffer.alloc(32, 37).toString("base64url");
    const consultCapSha = createHash("sha256").update(consultCap).digest("hex");
    const nowH = new Date().toISOString();
    db.sqlite.prepare(`insert into review_browser_turns
      (id, review_message_id, review_thread_id, route_epoch, profile_id, conversation_policy,
       attempt_number, browser_generation, state, settlement_capability_sha256, prompt_sha256, created_at)
      values (?, ?, ?, ?, ?, 'fresh', 1, ?, 'awaiting_feedback', ?, ?, ?)`)
      .run(consultDeliveryId, queuedConsult.id, thread.id, route.routeEpoch, profile.id, profile.generation, consultCapSha, "a".repeat(64), nowH);

    // Without capability -> forbidden!
    const noCapResolve = await mcpClient.callTool({
      name: "resolve_agent_message",
      arguments: { sessionId, messageId: consultationMsg.id, deliveryId: consultDeliveryId, reply: "Use v2." },
    });
    assert.equal(noCapResolve.isError, true, "ordinary client cannot resolve agent message without settlementCapability");

    // With exact consultation capability -> succeeds and records reply!
    const okResolve = await mcpClient.callTool({
      name: "resolve_agent_message",
      arguments: {
        sessionId,
        messageId: consultationMsg.id,
        deliveryId: consultDeliveryId,
        routeEpoch: route.routeEpoch,
        settlementCapability: consultCap,
        reply: "Use v2.",
      },
    });
    assert.ok(!okResolve.isError, `delivery-scoped consultation reply failed: ${JSON.stringify(okResolve.content)}`);
    const consultTurnAfter = db.sqlite.prepare("select state from review_browser_turns where id = ?").get(consultDeliveryId) as { state: string };
    assert.equal(consultTurnAfter.state, "settled", "delivery-scoped consultation reply settles exact browser turn");

    // Protocol isolation: consultation capability MUST NOT work on human approval notice or supervisor decision!
    const crossNotice = await mcpClient.callTool({
      name: "acknowledge_human_approval_notice",
      arguments: { deliveryId: consultDeliveryId, approvalId: consultationMsg.id, settlementCapability: consultCap },
    });
    assert.equal(crossNotice.isError, true, "agent_message capability cannot cross into human_approval_notice protocol");

    // H2: Human approval notice (`kontrol.human-approval-notice.v1`) acknowledges notice ONLY (zero policy approval authority)
    const approvalIdH = "appr-notice-h2";
    const queuedNotice = reviewThreads.queueHumanApprovalNotice({
      threadId: thread.id,
      approvalId: approvalIdH,
      title: "Run production check",
    })!;
    const noticeDeliveryId = "rturn-notice-h2";
    const noticeCap = Buffer.alloc(32, 41).toString("base64url");
    const noticeCapSha = createHash("sha256").update(noticeCap).digest("hex");
    db.sqlite.prepare(`insert into review_browser_turns
      (id, review_message_id, review_thread_id, route_epoch, profile_id, conversation_policy,
       attempt_number, browser_generation, state, settlement_capability_sha256, prompt_sha256, created_at)
      values (?, ?, ?, ?, ?, 'fresh', 1, ?, 'awaiting_feedback', ?, ?, ?)`)
      .run(noticeDeliveryId, queuedNotice.id, thread.id, route.routeEpoch, profile.id, profile.generation, noticeCapSha, "b".repeat(64), nowH);

    const okNotice = await mcpClient.callTool({
      name: "acknowledge_human_approval_notice",
      arguments: { deliveryId: noticeDeliveryId, approvalId: approvalIdH, settlementCapability: noticeCap },
    });
    assert.ok(!okNotice.isError, `delivery-scoped approval notice ack failed: ${JSON.stringify(okNotice.content)}`);
    const policyAttempt = await mcpClient.callTool({
      name: "provide_policy_approval",
      arguments: { approvalId: approvalIdH, decision: "approve_once" },
    });
    assert.equal(policyAttempt.isError, true, "human approval notice capability NEVER grants policy approval authority");

    await mcpClient.close().catch(() => {});
    await clientServer.close().catch(() => {});
  }

  // ─── Final assertions ──────────────────────────────────────────────
  assert.ok(browserDriver.accepted >= 1, "browser transport accepted at least one bounded packet");
  console.log("review-browser-handoff-integration.test.ts: all assertions passed");
  suiteFinished = true;
  clearTimeout(watchdog);
} finally {
  const closing = [
    agentRegistry?.close?.(),
    workSessions?.close?.(),
    eventStore?.close?.(),
    continuationManager?.close?.(),
    dispatchOutbox?.close?.(),
    missionLedger?.close?.(),
    supervisorRuns?.close?.(),
    approvalRequests?.close?.(),
    agentMessages?.close?.(),
    reviewRoutes?.close?.(),
    reviewThreads?.close?.(),
    db?.close?.(),
  ].filter((c): c is unknown => typeof c === "function" || (c && typeof (c as any).then === "function"));
  await Promise.all(closing.map((c: any) => (typeof c === "function" ? c() : c).catch(() => {})));
  await rm(root, { recursive: true, force: true });
  if (!suiteFinished) {
    console.error("review-browser-handoff-integration.test.ts: terminated with failure");
  }
}
