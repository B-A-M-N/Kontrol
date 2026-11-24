/**
 * Real Subprocess Crash-Injection & Concurrency Fault Suite (Audit Section 5).
 *
 * Spawns genuine Node/tsx child processes against a shared temporary SQLite
 * database and terminates them with real SIGKILL at every authoritative
 * settlement boundary:
 *   1. Receipt acquired, child process still alive at barrier -> concurrent
 *      retry CANNOT steal ownership or double-execute.
 *   2. Process SIGKILLed after receipt begin, before authoritative transaction ->
 *      new runtime generation safely takes over ownership and commits once.
 *   3. Process SIGKILLed mid-transaction (uncommitted) -> SQLite rolls back
 *      atomically; new runtime generation takes over ownership and commits once.
 *   4. Process SIGKILLed after authoritative settlement commit, before receipt
 *      completion -> new runtime generation reconstructs immutable result from
 *      `delivery_settlement_commits`, finalizes receipt, and creates zero
 *      duplicate continuations.
 *   5. Process SIGKILLed after receipt completion, before response reaches
 *      caller -> new runtime generation replays cached immutable result.
 *   6. Process SIGKILLed after terminal approval closes route & thread
 *      atomically -> historical settlement replay succeeds even after terminal
 *      closure and browser generation change without reopening the route.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { openDatabase } from "../db/client.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { createEventStore } from "../event-log.js";
import { createDispatchOutbox } from "../dispatch-outbox.js";
import { createMutationReceiptStore } from "../mutation-receipts.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewThreadStore } from "../review-thread/thread-store.js";
import { createReviewerJobStore } from "../review-thread/reviewer-job-store.js";
import { createDefaultWebUiProviderRegistry } from "../review-browser/provider-registry.js";
import { createReviewerBrowserProfileStore } from "../review-browser/profile-store.js";
import { createContinuationManager } from "../continuation.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createReviewWorkflowService } from "../review-workflow.js";
import { registerReviewTools } from "../bridge/review-tools.js";
import type { BridgeConfig } from "../bridge/context.js";
import { materializeReviewRoute } from "./materializer.js";

function createToolHarness(config: BridgeConfig) {
  const handlers = new Map<string, (args: any) => Promise<any>>();
  const fakeServer = {
    registerTool: (name: string, _def: unknown, handler: (args: any) => Promise<any>) => {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  registerReviewTools(fakeServer, config);
  return {
    call: async (name: string, args: Record<string, unknown>) => {
      const fn = handlers.get(name);
      if (!fn) throw new Error(`Tool ${name} not registered`);
      return fn(args);
    },
  };
}

function buildHarness(stateDir: string, runtimeGenerationId: string, isGenerationAlive?: (gen: string) => boolean) {
  const db = openDatabase(stateDir);
  const providers = createDefaultWebUiProviderRegistry();
  const outbox = createDispatchOutbox(db);
  const eventStore = createEventStore(db);
  const workSessions = createWorkSessionManager(db);
  const reviewRoutes = createReviewRouteStore(db, { providers });
  const reviewThreads = createReviewThreadStore(db);
  const reviewBrowserJobs = createReviewerJobStore(db);
  const profiles = createReviewerBrowserProfileStore(db, stateDir);
  const continuationManager = createContinuationManager(db);
  const agentRegistry = createAgentRegistryManager(db);
  const mutationReceipts = createMutationReceiptStore(db, {
    runtimeGenerationId,
    ...(isGenerationAlive ? { isGenerationAlive } : {}),
  });
  const reviewWorkflow = createReviewWorkflowService({
    db,
    workSessions,
    continuationManager,
    agentRegistry,
    eventStore,
    reviewRoutes,
    dispatchOutbox: outbox,
    workspaces: { getWorkspace: () => ({ root: stateDir }) } as any,
    reviewCheckpoints: {
      checkpointCoverage: async () => ({
        status: "complete" as const,
        backend: "filesystem" as const,
        uncoveredPaths: [],
        reasons: [],
        assessedAt: new Date().toISOString(),
      }),
    } as any,
  });
  const bridgeConfig: BridgeConfig = {
    db,
    principalRole: "client",
    principalId: "oauth-client:subproc-chatgpt",
    connectionContext: {
      authenticatedRole: "client",
      authSource: "oauth",
      authenticatedPrincipalId: "oauth-client:subproc-chatgpt",
      webuiProvider: "chatgpt",
      connectorIdentity: "oauth-client:subproc-chatgpt",
    },
    workSessions,
    reviewRoutes,
    reviewThreads,
    reviewBrowserJobs,
    reviewWorkflow,
    agentRegistry,
    dispatchOutbox: outbox,
    eventStore,
    mutationReceipts,
  } as unknown as BridgeConfig;
  return {
    db,
    providers,
    outbox,
    eventStore,
    workSessions,
    reviewRoutes,
    reviewThreads,
    reviewBrowserJobs,
    profiles,
    mutationReceipts,
    reviewWorkflow,
    tools: createToolHarness(bridgeConfig),
  };
}

function parsePidFromGen(gen: string): number | undefined {
  const m = /^subproc_pid_(\d+)_/.exec(gen);
  return m ? Number(m[1]) : undefined;
}

function isSubprocGenAlive(gen: string): boolean {
  const pid = parsePidFromGen(gen);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function runWorkerMode(mode: string, stateDir: string, payloadJson: string): Promise<void> {
  const payload = JSON.parse(payloadJson) as Record<string, unknown>;
  const genId = `subproc_pid_${process.pid}_${mode}`;
  const h = buildHarness(stateDir, genId, isSubprocGenAlive);
  const clientPrincipalKey = "authenticated-client:oauth-client:subproc-chatgpt";
  const deliveryId = String(payload.deliveryId);
  const mutationId = `delivery-settlement:${deliveryId}`;

  if (mode === "alive_barrier") {
    const began = h.mutationReceipts.begin({
      principalId: clientPrincipalKey,
      operation: "provide_review_feedback",
      clientMutationId: mutationId,
      request: payload,
    });
    assert.equal(began.kind, "new");
    process.stdout.write("READY_BARRIER\n");
    await new Promise<void>((resolve) => {
      process.stdin.once("data", () => resolve());
    });
    // Release local pre-begin and complete through the real tool handler cleanly:
    h.mutationReceipts.abandon({
      principalId: clientPrincipalKey,
      operation: "provide_review_feedback",
      clientMutationId: mutationId,
      request: payload,
      executionId: began.ownership.executionId,
    });
    const res = await h.tools.call("provide_review_feedback", payload);
    assert.equal(res.isError, undefined, `worker commit failed: ${JSON.stringify(res)}`);
    h.db.close();
    process.stdout.write("DONE_BARRIER\n");
    process.exit(0);
    return;
  }

  if (mode === "kill_before_tx") {
    const began = h.mutationReceipts.begin({
      principalId: clientPrincipalKey,
      operation: "provide_review_feedback",
      clientMutationId: mutationId,
      request: payload,
    });
    assert.equal(began.kind, "new");
    process.stdout.write("READY_KILL\n");
    await new Promise(() => {});
  }

  if (mode === "kill_during_tx") {
    const began = h.mutationReceipts.begin({
      principalId: clientPrincipalKey,
      operation: "provide_review_feedback",
      clientMutationId: mutationId,
      request: payload,
    });
    assert.equal(began.kind, "new");
    h.db.sqlite.exec("BEGIN IMMEDIATE");
    h.db.sqlite.prepare(
      "insert into work_session_feedback (id, work_session_id, submission_id, verdict, comments, created_at) values (?, ?, ?, ?, ?, ?)",
    ).run("fb_uncommitted_crash", String(payload.sessionId), String(payload.submissionId), "changes_requested", "Uncommitted crash row", new Date().toISOString());
    process.stdout.write("READY_KILL\n");
    await new Promise(() => {});
  }

  if (mode === "kill_after_commit" || mode === "kill_after_terminal_approve") {
    // Commit via real tool handler, then roll receipt back to pending (simulating crash between commit tx & receipt finalization) and wait for SIGKILL!
    const res = await h.tools.call("provide_review_feedback", payload);
    assert.equal(res.isError, undefined, `expected commit success: ${JSON.stringify(res)}`);
    h.db.sqlite.prepare(
      "update client_mutation_receipts set status = 'pending', result_json = null, runtime_generation_id = ? where client_mutation_id = ?",
    ).run(genId, mutationId);
    process.stdout.write("READY_KILL\n");
    await new Promise(() => {});
  }

  if (mode === "kill_after_complete") {
    const res = await h.tools.call("provide_review_feedback", payload);
    assert.equal(res.isError, undefined, `expected complete success: ${JSON.stringify(res)}`);
    process.stdout.write("READY_KILL\n");
    await new Promise(() => {});
  }

  throw new Error(`Unknown worker mode: ${mode}`);
}

async function seedReviewDelivery(
  h: ReturnType<typeof buildHarness>,
  wsSessionId: string,
  title: string,
  verdict: "changes_requested" | "approve",
  comments: string,
) {
  const ws = h.workSessions.create({
    workspaceSessionId: wsSessionId,
    submittedBy: "owner-1",
    title,
    ownerContextId: "v2:owner-1",
    principalId: "owner-1",
  });
  const mat = await materializeReviewRoute(
    { database: h.db, reviewRoutes: h.reviewRoutes, reviewThreads: h.reviewThreads, providers: h.providers },
    {
      workSessionId: ws.id,
      enabled: true,
      ownerPrincipalId: "owner-1",
      ownerContextId: "v2:owner-1",
      deliveryTransport: "native_cdp",
      settlementMode: "delivery_scoped_client",
      mode: "isolated_review",
      browserProfileId: "prof-subproc-1",
      webuiProvider: "chatgpt",
    },
  );
  const subRes = await h.reviewWorkflow.submitForReview({
    workSessionId: ws.id,
    diff: `diff --git a/f.ts b/f.ts\n+// ${title}\n`,
    message: title,
    snapshotKind: "filesystem",
    snapshotRef: `fs:${createHash("sha256").update(title).digest("hex")}`,
    invocationOrigin: "client",
  });
  const sub = h.workSessions.getSubmissions(ws.id)[0]!;
  const msg = h.reviewThreads.listMessages(mat.thread!.id).find((m) => m.handoffId === subRes.handoffId)!;
  const profile = h.profiles.get("prof-subproc-1")!;
  const claim = h.reviewBrowserJobs.claim({
    messageId: msg.id,
    profileId: "prof-subproc-1",
    browserGeneration: profile.generation,
  })!;
  const cap = (JSON.parse(claim.prompt) as { settlementCapability: string }).settlementCapability;
  h.reviewBrowserJobs.transition({ attemptId: claim.attemptId, leaseToken: claim.leaseToken, profileId: "prof-subproc-1", browserGeneration: profile.generation, nextStatus: "browser_ready" });
  h.reviewBrowserJobs.transition({ attemptId: claim.attemptId, leaseToken: claim.leaseToken, profileId: "prof-subproc-1", browserGeneration: profile.generation, nextStatus: "dispatching" });
  h.reviewBrowserJobs.transition({ attemptId: claim.attemptId, leaseToken: claim.leaseToken, profileId: "prof-subproc-1", browserGeneration: profile.generation, nextStatus: "prompt_accepted" });
  return {
    workSessionId: ws.id,
    routeId: mat.route.id,
    threadId: mat.thread!.id,
    payload: {
      sessionId: ws.id,
      submissionId: sub.id,
      diffSha256: sub.diffSha256!,
      reviewEpoch: sub.reviewEpoch,
      handoffId: subRes.handoffId!,
      routeEpoch: mat.route.routeEpoch,
      deliveryId: claim.attemptId,
      settlementCapability: cap,
      verdict,
      comments,
    },
  };
}

function spawnWorker(scriptPath: string, mode: string, stateDir: string, payload: Record<string, unknown>) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", scriptPath, "--worker", mode, stateDir, JSON.stringify(payload)],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const waitForMarker = (marker: string) => new Promise<void>((resolve, reject) => {
    let buf = "";
    const onData = (chunk: Buffer) => {
      buf += chunk.toString();
      if (buf.includes(marker)) {
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", (code, signal) => {
      if (!buf.includes(marker)) {
        reject(new Error(`Worker ${mode} exited before ${marker} (code=${code}, signal=${signal}): ${stderr}`));
      }
    });
  });
  const killAndWait = () => new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });
  return { child, waitForMarker, killAndWait };
}

async function runParentSuite(): Promise<void> {
  const scriptPath = fileURLToPath(import.meta.url);
  const stateDir = mkdtempSync(join(tmpdir(), "kontrol-subproc-crash-"));
  const h = buildHarness(stateDir, `parent_pid_${process.pid}`, isSubprocGenAlive);
  try {
    const now = new Date().toISOString();
    h.db.sqlite.prepare("insert into workspace_projects (id, canonical_root, created_at, last_used_at) values (?, ?, ?, ?)").run(
      "wproj_subproc", "/tmp/kontrol-subproc", now, now,
    );
    h.db.sqlite.prepare("insert into workspace_sessions (id, project_id, root, created_at, last_used_at) values (?, ?, ?, ?, ?)").run(
      "ws_subproc", "wproj_subproc", "/tmp/kontrol-subproc", now, now,
    );
    h.profiles.create({ id: "prof-subproc-1", ownerPrincipalId: "owner-1", mode: "headed" });
    h.profiles.transition({ profileId: "prof-subproc-1", expectedGeneration: 0, status: "starting" });
    h.profiles.transition({ profileId: "prof-subproc-1", expectedGeneration: 1, status: "ready", browserReady: true });
    h.profiles.upsertProviderAuth({ profileId: "prof-subproc-1", provider: "chatgpt", authState: "authenticated", verified: true });

    // 1. Live subprocess holds pending receipt at barrier -> parent retry MUST be fenced (zero takeover!)
    {
      const d = await seedReviewDelivery(h, "ws_subproc", "Subproc Case 1: live barrier", "changes_requested", "Fix case 1");
      const w = spawnWorker(scriptPath, "alive_barrier", stateDir, d.payload);
      await w.waitForMarker("READY_BARRIER");
      const fencedRetry = await h.tools.call("provide_review_feedback", d.payload);
      assert.equal(fencedRetry.isError, true, "parent retry while live subprocess owns receipt MUST be fenced");
      assert.match(fencedRetry.content[0].text, /currently executing|in progress/i);
      const contWhileAlive = (h.db.sqlite.prepare("select count(*) as c from continuations where session_id = ?").get(d.workSessionId) as { c: number }).c;
      assert.equal(contWhileAlive, 0, "fenced retry MUST NOT execute commit");
      w.child.stdin.write("go\n");
      w.child.stdin.end();
      await w.waitForMarker("DONE_BARRIER");
      await new Promise<void>((resolve) => w.child.once("exit", () => resolve()));
      const contAfterDone = (h.db.sqlite.prepare("select count(*) as c from continuations where session_id = ?").get(d.workSessionId) as { c: number }).c;
      assert.equal(contAfterDone, 1, "original live subprocess must commit exactly once");
      const replayAfter = await h.tools.call("provide_review_feedback", d.payload);
      assert.equal(replayAfter.isError, undefined);
      assert.equal(
        (h.db.sqlite.prepare("select count(*) as c from continuations where session_id = ?").get(d.workSessionId) as { c: number }).c,
        1,
      );
      console.log("PASS subproc-1: live subprocess ownership fenced across OS processes");
    }

    // 2. Subprocess SIGKILLed after receipt begin, before authoritative tx -> parent recovers and commits ONCE
    {
      const d = await seedReviewDelivery(h, "ws_subproc", "Subproc Case 2: kill before tx", "changes_requested", "Fix case 2");
      const w = spawnWorker(scriptPath, "kill_before_tx", stateDir, d.payload);
      await w.waitForMarker("READY_KILL");
      await w.killAndWait();
      const recovered = await h.tools.call("provide_review_feedback", d.payload);
      assert.equal(recovered.isError, undefined, `kill_before_tx recovery must succeed: ${JSON.stringify(recovered)}`);
      assert.equal(
        (h.db.sqlite.prepare("select count(*) as c from continuations where session_id = ?").get(d.workSessionId) as { c: number }).c,
        1,
      );
      console.log("PASS subproc-2: SIGKILL before authoritative tx safely recovered once");
    }

    // 3. Subprocess SIGKILLed mid-transaction -> SQLite rolls back uncommitted write -> parent recovers and commits ONCE
    {
      const d = await seedReviewDelivery(h, "ws_subproc", "Subproc Case 3: kill during tx", "changes_requested", "Fix case 3");
      const w = spawnWorker(scriptPath, "kill_during_tx", stateDir, d.payload);
      await w.waitForMarker("READY_KILL");
      await w.killAndWait();
      const leaked = h.db.sqlite.prepare("select id from work_session_feedback where id = 'fb_uncommitted_crash'").get();
      assert.equal(leaked, undefined, "uncommitted transaction must roll back on SIGKILL");
      const recovered = await h.tools.call("provide_review_feedback", d.payload);
      assert.equal(recovered.isError, undefined, `kill_during_tx recovery must succeed: ${JSON.stringify(recovered)}`);
      assert.equal(
        (h.db.sqlite.prepare("select count(*) as c from continuations where session_id = ?").get(d.workSessionId) as { c: number }).c,
        1,
      );
      console.log("PASS subproc-3: SIGKILL mid-transaction rolled back & recovered once");
    }

    // 4. Subprocess SIGKILLed AFTER authoritative commit, BEFORE receipt completion -> reconstructs outcome, zero duplicate continuations
    {
      const d = await seedReviewDelivery(h, "ws_subproc", "Subproc Case 4: kill after commit", "changes_requested", "Fix case 4");
      const w = spawnWorker(scriptPath, "kill_after_commit", stateDir, d.payload);
      await w.waitForMarker("READY_KILL");
      await w.killAndWait();
      const replayed = await h.tools.call("provide_review_feedback", d.payload);
      assert.equal(replayed.isError, undefined, `kill_after_commit reconciliation must succeed: ${JSON.stringify(replayed)}`);
      assert.equal(replayed.structuredContent.verdict, "changes_requested");
      assert.equal(
        (h.db.sqlite.prepare("select count(*) as c from continuations where session_id = ?").get(d.workSessionId) as { c: number }).c,
        1,
        "post-commit SIGKILL recovery MUST NOT create a duplicate continuation",
      );
      const receiptStatus = (h.db.sqlite.prepare("select status from client_mutation_receipts where client_mutation_id = ?").get(`delivery-settlement:${d.payload.deliveryId}`) as { status: string }).status;
      assert.equal(receiptStatus, "completed", "pending receipt must be finalized to completed");
      console.log("PASS subproc-4: SIGKILL after commit reconstructed immutable result with zero duplicates");
    }

    // 5. Subprocess SIGKILLed AFTER receipt completion, BEFORE response reaches caller -> replays cached result
    {
      const d = await seedReviewDelivery(h, "ws_subproc", "Subproc Case 5: kill after complete", "changes_requested", "Fix case 5");
      const w = spawnWorker(scriptPath, "kill_after_complete", stateDir, d.payload);
      await w.waitForMarker("READY_KILL");
      await w.killAndWait();
      const replayed = await h.tools.call("provide_review_feedback", d.payload);
      assert.equal(replayed.isError, undefined);
      assert.equal(replayed.structuredContent.verdict, "changes_requested");
      assert.equal(
        (h.db.sqlite.prepare("select count(*) as c from continuations where session_id = ?").get(d.workSessionId) as { c: number }).c,
        1,
      );
      console.log("PASS subproc-5: SIGKILL after receipt completion replayed immutable result");
    }

    // 6. Subprocess commits TERMINAL approve (closing route & thread atomically) and is SIGKILLed before responding
    //    + browser profile restarts (generation changes!) -> historical replay still succeeds without reopening route!
    {
      const d = await seedReviewDelivery(h, "ws_subproc", "Subproc Case 6: terminal approve replay", "approve", "Ship it");
      const w = spawnWorker(scriptPath, "kill_after_terminal_approve", stateDir, d.payload);
      await w.waitForMarker("READY_KILL");
      await w.killAndWait();
      assert.equal(h.reviewRoutes.getRouteBySession(d.workSessionId)?.status, "closed", "terminal approval must have closed route");
      assert.equal(h.reviewThreads.getById(d.threadId)?.status, "closed", "terminal approval must have closed thread");
      // Also bump browser generation (simulating Chrome restart before retry arrives!)
      const prof = h.profiles.get("prof-subproc-1")!;
      h.profiles.transition({ profileId: "prof-subproc-1", expectedGeneration: prof.generation, status: "starting" });
      h.profiles.transition({ profileId: "prof-subproc-1", expectedGeneration: prof.generation + 1, status: "ready", browserReady: true });

      const replayedTerminal = await h.tools.call("provide_review_feedback", d.payload);
      assert.equal(replayedTerminal.isError, undefined, `historical terminal replay after closure + browser restart MUST succeed: ${JSON.stringify(replayedTerminal)}`);
      assert.equal(replayedTerminal.structuredContent.status, "approved");
      assert.equal(replayedTerminal.structuredContent.verdict, "approve");
      assert.equal(h.reviewRoutes.getRouteBySession(d.workSessionId)?.status, "closed", "historical replay MUST NOT reopen closed route");
      assert.equal(h.reviewThreads.getById(d.threadId)?.status, "closed", "historical replay MUST NOT reopen closed thread");
      console.log("PASS subproc-6: terminal approval replay survived closure + SIGKILL + browser generation change");
    }

    console.log("crash-recovery-subprocess.test.ts: ALL 6 real subprocess fault boundaries passed");
  } finally {
    h.db.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--worker") {
  runWorkerMode(process.argv[3]!, process.argv[4]!, process.argv[5]!).catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  await runParentSuite();
}
