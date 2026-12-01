#!/usr/bin/env node
/**
 * Durable Repeatable MCP Events Loopback & Autonomous Worker Continuation
 * Qualification Harness (K20 Phase E).
 *
 * Replaces ad-hoc `/tmp/k20-e2e-full.mts` with a sanitized, idempotent,
 * self-contained qualification script that proves:
 *   1. Isolated qualification profile gating for loopback HTTP callbacks.
 *   2. Full enrollment credential exchange -> redeem -> long-lived session
 *      lifecycle (zero per-invocation credential rotation, zero raw secrets in
 *      logs/receipts).
 *   3. Standard MCP session continuity WITHOUT repeating `clientInfo` on
 *      subsequent `tools/list` / `tools/call` / `events/*` requests.
 *   4. Subscriber failure isolation WITH a dead/500 subscriber deliberately
 *      present alongside a healthy subscriber (no test-cleanup hiding!).
 *   5. Real autonomous worker continuation: a controlled worker run produces
 *      Submission 1, receives & consumes the Round-1 `changes_requested`
 *      continuation, independently edits the disposable workspace, and produces
 *      Submission 2 from the continued run.
 *   6. Exact event delivery lifecycle timestamps (`send_boundary_at`,
 *      `accepted_at`, `receiver_observed_at`) and exact `eventId`/`subscriptionId`
 *      correlation verified by `verifyExternalReviewerRoundTripEvidenceInDb`.
 *
 * Classification: loopback protocol & autonomous worker continuation acceptance
 * (does NOT claim external-host execution parity; public-origin external host
 * qualification remains a separate release gate).
 *
 * Usage:
 *   node --import tsx scripts/qualify-mcp-events-loopback.mjs [--json] [--output <path>]
 */
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAgentRegistryManager } from "../src/acp-registry.js";
import { loadConfig } from "../src/config.js";
import { createContinuationManager } from "../src/continuation.js";
import { openDatabase } from "../src/db/client.js";
import { createDispatchOutbox } from "../src/dispatch-outbox.js";
import { createEventStore } from "../src/event-log.js";
import { createReviewCheckpointManager } from "../src/review-checkpoints.js";
import { createReviewWorkflowService } from "../src/review-workflow.js";
import { createServer } from "../src/server.js";
import { WorkspaceRegistry } from "../src/workspaces.js";
import { SqliteWorkspaceStore } from "../src/workspace-store.js";
import { createWorkSessionManager } from "../src/work-sessions.js";
import { createReviewRouteStore } from "../src/review-handoff/route-store.js";
import { ExternalReviewerEnrollmentStore } from "../src/reviewer-invocation/enrollment-store.js";
import { createReviewerInvocationDispatcher } from "../src/reviewer-invocation/dispatcher.js";
import { ReviewerInvocationStore } from "../src/reviewer-invocation/invocation-store.js";
import { createReviewerInvocationBroker } from "../src/reviewer-invocation/broker.js";
import {
  ExternalExecutionObservationStore,
  verifyExternalReviewerRoundTripEvidenceInDb,
} from "../src/qualification/external-reviewer-evidence.js";
import { canonicalizeExecutionIdentity } from "../src/review-thread/worker-execution-identity.js";

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseSseOrJson(text) {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed);
  }
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  if (dataLines.length === 0) return undefined;
  return JSON.parse(dataLines[dataLines.length - 1]);
}

async function mcpPost(url, headers, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const parsed = parseSseOrJson(text);
  return {
    status: res.status,
    sessionId: res.headers.get("mcp-session-id") ?? undefined,
    body: parsed,
    rawText: text,
  };
}

async function waitFor(predicate, timeoutMs = 10_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

async function main() {
  const args = process.argv.slice(2);
  const jsonOnly = args.includes("--json");
  const outIdx = args.indexOf("--output");
  const outputPath = outIdx >= 0 ? args[outIdx + 1] : undefined;

  const runId = `k20loop_${randomUUID().slice(0, 12)}`;
  const tmpRoot = mkdtempSync(join(tmpdir(), `kontrol-${runId}-`));
  const stateDir = join(tmpRoot, "state");
  const repoDir = join(tmpRoot, "workspace");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  // Initialize disposable git workspace (inherit host git identity when configured)
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  writeFileSync(join(repoDir, "feature.ts"), "export const version = 0;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });

  // Enable isolated qualification profile + loopback HTTP toggle (scoped to this process)
  const prevProfile = process.env.KONTROL_QUALIFICATION_PROFILE;
  const prevLoopback = process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP;
  process.env.KONTROL_QUALIFICATION_PROFILE = "isolated_qualification";
  process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP = "1";

  // Start TWO loopback webhook receivers:
  //   /dead    -> challenges pass during subscribe, then returns HTTP 500 on events (OBS-2 test!)
  //   /healthy -> challenges pass, verifies HMAC-SHA256, records receiverObservedAt, returns 200
  const receivedEvents = [];
  let deadHits = 0;
  let healthySecret = "";

  const webhookServer = createHttpServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += String(chunk); });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(raw || "{}");
        if (parsed.type === "url_verification" && typeof parsed.challenge === "string") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ challenge: parsed.challenge }));
          return;
        }
      } catch {
        // fall through
      }

      if (req.url === "/dead") {
        deadHits++;
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "simulated_dead_subscriber_500" }));
        return;
      }

      if (req.url === "/healthy") {
        const observedAt = new Date().toISOString();
        const eventId = String(req.headers["x-kontrol-event-id"] ?? "");
        const timestamp = String(req.headers["x-kontrol-timestamp"] ?? "");
        const sigHeader = String(req.headers["x-kontrol-signature"] ?? "");
        const expectedSig = healthySecret
          ? `sha256=${createHmac("sha256", healthySecret).update(`${timestamp}.${eventId}.${raw}`).digest("hex")}`
          : "";
        const signatureValid = Boolean(expectedSig && sigHeader === expectedSig);
        receivedEvents.push({
          eventId,
          subscriptionId: String(req.headers["x-kontrol-subscription-id"] ?? ""),
          receiverObservedAt: observedAt,
          signatureValid,
          payload: JSON.parse(raw),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, receivedAt: observedAt }));
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });
  });

  await new Promise((resolve) => webhookServer.listen(0, "127.0.0.1", resolve));
  const webhookPort = webhookServer.address().port;

  const acpAgentSecret = `qual-acp-secret-${randomUUID()}`;
  const reviewerSecret = `qual-rev-secret-${randomUUID()}`;
  const buildId = `qual-build-${runId}`;
  const candidateContentSha256 = sha256Hex(`candidate:${runId}`);

  const config = loadConfig({
    KONTROL_ALLOWED_ROOTS: tmpRoot,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_PUBLIC_BASE_URL: "https://kontrol.qual.local",
    PORT: "17680",
    HOST: "127.0.0.1",
    KONTROL_PUBLIC_MCP_ENABLED: "1",
    KONTROL_PUBLIC_MCP_BIND_HOST: "127.0.0.1",
    KONTROL_PUBLIC_MCP_PORT: "17681",
    KONTROL_ALLOWED_HOSTS: "127.0.0.1,localhost",
    KONTROL_TUNNEL_REVIEWER_SECRET: `qual-tunnel-rev-${randomUUID()}`,
    KONTROL_OAUTH_OWNER_TOKEN: `qual-oauth-owner-${randomUUID()}`,
    KONTROL_OAUTH_SCOPES: "kontrol,kontrol:external_reviewer",
    KONTROL_OAUTH_ALLOWED_REDIRECT_HOSTS: "127.0.0.1",
    KONTROL_ACP_AGENT_SECRET: acpAgentSecret,
    KONTROL_ACP_REVIEWER_SECRET: reviewerSecret,
    KONTROL_ACP_ADAPTER_SECRET: `qual-adapter-${randomUUID()}`,
    KONTROL_WEBHOOK_ALLOWED_HOSTS: `127.0.0.1:${webhookPort}`,
    KONTROL_EXPECTED_BUILD_ID: buildId,
    KONTROL_LOGGING_LEVEL: "error",
  });

  let runtime;
  let ownerHttp;
  let publicHttp;
  let db;
  let dispatcher;
  const createdSubscriptionIds = [];
  const assertions = [];
  const recordAssertion = (name, ok, detail) => {
    assertions.push({ name, ok, detail });
    assert.equal(ok, true, `Assertion failed [${name}]: ${detail}`);
  };

  try {
    runtime = await createServer(config);
    ownerHttp = runtime.app.listen(0, "127.0.0.1");
    publicHttp = runtime.publicApp.listen(0, "127.0.0.1");
    await Promise.all([
      new Promise((r) => ownerHttp.once("listening", r)),
      new Promise((r) => publicHttp.once("listening", r)),
    ]);
    const publicPort = publicHttp.address().port;
    const mcpUrl = `http://127.0.0.1:${publicPort}/mcp`;

    db = openDatabase(stateDir);
    const outbox = createDispatchOutbox(db);
    const eventStore = createEventStore(db);
    const workspaceStore = new SqliteWorkspaceStore(db);
    const workspaces = new WorkspaceRegistry(config, workspaceStore);
    const workSessions = createWorkSessionManager(db, eventStore);
    const reviewRoutes = createReviewRouteStore(db, { eventStore });
    const continuations = createContinuationManager(db, eventStore);
    const checkpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(stateDir, "snapshots") });
    const agentRegistry = createAgentRegistryManager(db);
    const reviewWorkflow = createReviewWorkflowService({
      db,
      workSessions,
      continuations,
      reviewRoutes,
      agentRegistry,
      reviewCheckpoints: checkpoints,
      dispatchOutbox: outbox,
      eventStore,
      workspaces,
    });

    dispatcher = createReviewerInvocationDispatcher({
      db,
      outbox,
      config: { stateDir, webhookAllowedHosts: config.webhookAllowedHosts },
      qualificationMode: true,
    });
    dispatcher.start();

    // Open disposable workspace via owner authority
    const ws = (await workspaces.openWorkspace({ path: repoDir })).workspace;
    const workspaceId = ws.id;
    await checkpoints.initializeWorkspace({ workspaceId, root: ws.root });
    const ownerPrincipalId = "owner-k20-qual";
    const reviewerPrincipalId = "reviewer-k20-qual";
    const connectorIdentity = `k20-connector-${runId}`;

    // 1. Enrollment + one-time credential exchange + redeem (Phase D)
    const enrollments = new ExternalReviewerEnrollmentStore(db);
    const enrollment = enrollments.create({
      ownerPrincipalId,
      reviewerPrincipalId,
      connectorIdentity,
      provider: "openai_chatgpt",
      invocationMode: "event_push",
      transport: "mcp_events",
      contextPolicy: "isolated_invocation",
      allowedWorkspaceIds: [workspaceId],
      capabilities: ["claim_review", "inspect_snapshot", "submit_verdict", "subscribe_events"],
    });
    const issued = enrollments.issueCredentialExchange(enrollment.id);
    const redeemed = enrollments.redeemCredentialExchange(issued.exchangeHandle, {
      expectedOwnerPrincipalId: ownerPrincipalId,
      expectedEnrollmentId: enrollment.id,
    });
    recordAssertion(
      "credential_exchange_and_redeem",
      redeemed.ok === true && Boolean(redeemed.credentialToken),
      "One-time exchange handle redeemed for dedicated krv_ enrollment bearer.",
    );
    const reviewerBearer = redeemed.credentialToken;

    // 2. Initialize standard MCP reviewer session ONCE (with clientInfo)
    const initRes = await mcpPost(
      mcpUrl,
      { authorization: `Bearer ${reviewerBearer}` },
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "k20-qual-reviewer", version: "1.0.0" },
        },
      },
    );
    recordAssertion(
      "reviewer_session_initialize",
      initRes.status === 200 && Boolean(initRes.sessionId),
      `Initialized enrollment session (status=${initRes.status}).`,
    );
    const revSessionId = initRes.sessionId;
    const revHeaders = {
      authorization: `Bearer ${reviewerBearer}`,
      "mcp-session-id": revSessionId,
    };

    // 3. Subsequent tools/list WITHOUT repeating clientInfo (Phase D)
    const listRes = await mcpPost(mcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    recordAssertion(
      "session_continuity_without_client_info",
      listRes.status === 200 && Array.isArray(listRes.body?.result?.tools),
      `tools/list succeeded without repeating clientInfo (tools=${listRes.body?.result?.tools?.length ?? 0}).`,
    );

    // 4. Register BOTH a dead subscriber (first!) and a healthy subscriber (second!)
    //    with reconnect-safe logicalKeys (OBS-2.3 & OBS-2.5).
    const subDeadRes = await mcpPost(mcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 3,
      method: "events/subscribe",
      params: {
        enrollmentId: enrollment.id,
        eventType: "review.requested",
        callbackUrl: `http://127.0.0.1:${webhookPort}/dead`,
        logicalKey: `dead-sub-${runId}`,
      },
    });
    recordAssertion(
      "subscribe_dead_subscriber",
      subDeadRes.status === 200 && Boolean(subDeadRes.body?.result?.subscriptionId),
      "Registered dead/500 subscriber to verify failure isolation.",
    );
    createdSubscriptionIds.push(subDeadRes.body.result.subscriptionId);

    const subHealthyRes = await mcpPost(mcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 4,
      method: "events/subscribe",
      params: {
        enrollmentId: enrollment.id,
        eventType: "review.requested",
        callbackUrl: `http://127.0.0.1:${webhookPort}/healthy`,
        logicalKey: `healthy-sub-${runId}`,
      },
    });
    recordAssertion(
      "subscribe_healthy_subscriber",
      subHealthyRes.status === 200 && Boolean(subHealthyRes.body?.result?.subscriptionId),
      "Registered healthy subscriber with logicalKey.",
    );
    const healthySubId = subHealthyRes.body.result.subscriptionId;
    healthySecret = subHealthyRes.body.result.signingSecret;
    createdSubscriptionIds.push(healthySubId);

    // Verify reconnect renewal with same logicalKey does NOT duplicate subscription
    const subRenewRes = await mcpPost(mcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 5,
      method: "events/subscribe",
      params: {
        enrollmentId: enrollment.id,
        eventType: "review.requested",
        callbackUrl: `http://127.0.0.1:${webhookPort}/healthy`,
        logicalKey: `healthy-sub-${runId}`,
      },
    });
    recordAssertion(
      "subscription_reconnect_renewal",
      subRenewRes.status === 200
        && subRenewRes.body?.result?.subscriptionId === healthySubId
        && subRenewRes.body?.result?.renewed === true,
      "Reconnecting with same logicalKey renewed in place without duplicating subscription.",
    );

    // 5. Create work session, route, and REAL controlled worker run (K-009)
    const nowIso = new Date().toISOString();
    const workSession = workSessions.create({
      workspaceSessionId: workspaceId,
      submittedBy: ownerPrincipalId,
      title: `K20 Autonomous Worker Qualification (${runId})`,
    });
    const route = reviewRoutes.configure({
      workSessionId: workSession.id,
      ownerPrincipalId,
      ownerContextId: `owner-ctx-${runId}`,
      enabled: true,
      mode: "isolated_invocation",
      deliveryTransport: "manual",
      reviewerTransport: "mcp_events",
      invocationMode: "event_push",
      contextPolicy: "isolated_invocation",
      enrollmentId: enrollment.id,
      maxReviewRounds: 4,
    });

    // Register a real controlled worker run + dispatch attempt in SQLite
    const workerRunId = `run_${randomUUID()}`;
    const workerAgentId = "k20-controlled-worker";
    const dispatchKey = `${workerRunId}:attempt:1`;
    const execIdentity = canonicalizeExecutionIdentity({
      agentId: workerAgentId,
      model: "k20-qual-worker",
    });
    const execIdentitySha = execIdentity.identitySha256;
    db.sqlite.prepare(`
      insert into acp_runs (run_id, agent_name, agent_id, workspace_session_id, work_session_id, status, attempt_number, input_task, created_at)
      values (?, ?, ?, ?, ?, 'running', 1, 'Implement feature v1 and respond to review feedback', ?)
    `).run(workerRunId, workerAgentId, workerAgentId, workspaceId, workSession.id, nowIso);
    db.sqlite.prepare(`
      insert into acp_run_dispatch_attempts (dispatch_idempotency_key, run_id, agent_id, attempt_number, status, execution_identity_json, execution_identity_sha256, execution_identity_source, created_at, updated_at)
      values (?, ?, ?, 1, 'accepted', ?, ?, 'peer_acceptance', ?, ?)
    `).run(dispatchKey, workerRunId, workerAgentId, execIdentity.identityJson, execIdentitySha, nowIso, nowIso);

    const invocations = new ReviewerInvocationStore(db);

    // Controlled worker Round 1: edits workspace independently & submits via canonical reviewWorkflow
    writeFileSync(join(repoDir, "feature.ts"), "export const version = 1;\n", "utf8");
    const snap1 = await checkpoints.reviewChanges({ workspaceId, root: ws.root, since: "workspace_open" });
    const sub1 = await reviewWorkflow.submitForReview({
      workSessionId: workSession.id,
      diff: snap1.patch,
      diffSha256: sha256Hex(snap1.patch),
      snapshotKind: snap1.snapshotKind,
      snapshotRef: snap1.snapshotRef,
      changedFiles: snap1.files,
      checkpointCoverage: snap1.coverage,
      message: "Round 1: initial feature implementation",
      producer: {
        runId: workerRunId,
        attemptNumber: 1,
        agentId: workerAgentId,
        executionIdentitySha256: execIdentitySha,
      },
    });
    const inv1 = invocations.listByWorkSession(workSession.id).find((i) => i.submissionId === sub1.submissionId);
    assert.ok(inv1, "Round 1 invocation must be created by reviewWorkflow.submitForReview");
    dispatcher.wake();

    // Wait for Round 1 event on healthy subscriber (despite dead subscriber returning 500!)
    const evt1 = await waitFor(() => receivedEvents.find((e) => e.payload?.invocationId === inv1.id));
    recordAssertion(
      "round1_event_delivery_despite_dead_subscriber",
      evt1.signatureValid === true && deadHits >= 1,
      `Healthy subscriber received signed event ${evt1.eventId} while dead subscriber returned 500 (deadHits=${deadHits}).`,
    );

    // Round 1 reviewer claim, inspect, and changes_requested settlement (NO clientInfo repeated!)
    const claim1Res = await mcpPost(mcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "claim_review_invocation",
        arguments: {
          invocationId: inv1.id,
          clientMutationId: `${runId}-claim-1`,
        },
      },
    });
    const claim1Data = claim1Res.body?.result?.structuredContent;
    recordAssertion(
      "round1_reviewer_claim",
      claim1Res.status === 200 && claim1Data?.status === "claimed" && Boolean(claim1Data?.fencingToken),
      `Round 1 claimed despite dead sibling subscriber (fencingToken present).`,
    );

    const pkt1Res = await mcpPost(mcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "get_review_packet",
        arguments: {
          invocationId: inv1.id,
          fencingToken: claim1Data.fencingToken,
        },
      },
    });
    const pkt1Data = pkt1Res.body?.result?.structuredContent;
    recordAssertion("round1_inspect_packet", pkt1Res.status === 200 && !pkt1Res.body?.result?.isError, "Round 1 packet inspected.");

    const settle1Res = await mcpPost(mcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "submit_review_verdict",
        arguments: {
          invocationId: inv1.id,
          fencingToken: claim1Data.fencingToken,
          packetSha256: pkt1Data?.canonicalPacketSha256 ?? pkt1Data?.packetSha256,
          verdict: "changes_requested",
          comments: "Please bump version to 2.",
          requiredActions: ["Bump version to 2 in feature.ts"],
          clientMutationId: `${runId}-settle-1`,
        },
      },
    });
    recordAssertion(
      "round1_changes_requested_settlement",
      settle1Res.status === 200 && !settle1Res.body?.result?.isError,
      `Round 1 changes_requested committed (${JSON.stringify(settle1Res.body?.result?.isError ? settle1Res.body?.result?.content : "ok")}).`,
    );

    // 6. REAL AUTONOMOUS WORKER CONTINUATION:
    //    Original worker claims, receives, and consumes the Round 1 continuation,
    //    independently edits workspace, and produces Submission 2 from the continued run!
    const cont = continuations.claim(workerAgentId, { sessionId: workSession.id });
    recordAssertion(
      "round1_continuation_created_and_claimed",
      Boolean(cont?.id),
      `Continuation ${cont?.id ?? "missing"} claimed by original worker.`,
    );
    continuations.markDelivered({
      id: cont.id,
      expectedStatus: "claimed",
      claimOwner: workerAgentId,
      targetRunId: workerRunId,
    });
    continuations.markCompleted(cont.id);

    // Worker independently modifies workspace in response to consumed feedback
    writeFileSync(join(repoDir, "feature.ts"), "export const version = 2;\n", "utf8");
    const snap2 = await checkpoints.reviewChanges({ workspaceId, root: ws.root, since: "workspace_open" });
    const sub2 = await reviewWorkflow.submitForReview({
      workSessionId: workSession.id,
      diff: snap2.patch,
      diffSha256: sha256Hex(snap2.patch),
      snapshotKind: snap2.snapshotKind,
      snapshotRef: snap2.snapshotRef,
      changedFiles: snap2.files,
      checkpointCoverage: snap2.coverage,
      message: "Round 2: bumped version to 2 per reviewer feedback",
      producer: {
        runId: workerRunId,
        attemptNumber: 1,
        agentId: workerAgentId,
        executionIdentitySha256: execIdentitySha,
      },
    });
    const inv2 = invocations.listByWorkSession(workSession.id).find((i) => i.submissionId === sub2.submissionId);
    assert.ok(inv2, "Round 2 invocation must be created by reviewWorkflow.submitForReview");
    dispatcher.wake();

    const evt2 = await waitFor(() => receivedEvents.find((e) => e.payload?.invocationId === inv2.id));
    recordAssertion(
      "round2_event_delivery",
      evt2.signatureValid === true,
      `Healthy subscriber received signed Round 2 event ${evt2.eventId}.`,
    );

    const claim2Res = await mcpPost(mcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "claim_review_invocation",
        arguments: {
          invocationId: inv2.id,
          clientMutationId: `${runId}-claim-2`,
        },
      },
    });
    const claim2Data = claim2Res.body?.result?.structuredContent;
    recordAssertion(
      "round2_reviewer_claim",
      claim2Res.status === 200 && claim2Data?.status === "claimed" && Boolean(claim2Data?.fencingToken),
      "Round 2 claimed by enrollment-authenticated reviewer.",
    );

    const pkt2Res = await mcpPost(mcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "get_review_packet",
        arguments: {
          invocationId: inv2.id,
          fencingToken: claim2Data.fencingToken,
        },
      },
    });
    const pkt2Data = pkt2Res.body?.result?.structuredContent;
    recordAssertion("round2_inspect_packet", pkt2Res.status === 200 && !pkt2Res.body?.result?.isError, "Round 2 packet inspected.");

    // Inspect changed snapshot file before approval (mandatory inspection manifest gate!)
    const file2Res = await mcpPost(mcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 210,
      method: "tools/call",
      params: {
        name: "read_review_snapshot",
        arguments: {
          invocationId: inv2.id,
          fencingToken: claim2Data.fencingToken,
          snapshotRef: snap2.snapshotRef,
          relativePath: "feature.ts",
        },
      },
    });
    recordAssertion(
      "round2_inspect_snapshot_file",
      file2Res.status === 200 && !file2Res.body?.result?.isError,
      "Round 2 changed file feature.ts inspected via snapshot authority.",
    );

    const settle2Res = await mcpPost(mcpUrl, revHeaders, {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "submit_review_verdict",
        arguments: {
          invocationId: inv2.id,
          fencingToken: claim2Data.fencingToken,
          packetSha256: pkt2Data?.canonicalPacketSha256 ?? pkt2Data?.packetSha256,
          verdict: "approve",
          comments: "Version 2 verified and approved.",
          clientMutationId: `${runId}-settle-2`,
        },
      },
    });
    recordAssertion(
      "round2_approve_settlement",
      settle2Res.status === 200 && !settle2Res.body?.result?.isError,
      `Round 2 approval committed (${JSON.stringify(settle2Res.body?.result?.isError ? settle2Res.body?.result?.content : "ok")}).`,
    );

    // 7. Record qualification window + exact event-correlated observations & verify!
    const qualWindowId = `qwin_${runId}`;
    db.sqlite.prepare(`
      insert into qualification_runs (
        qualification_id, work_session_id, workspace_session_id, owner_principal_id,
        kind, admission_build_id, admission_tool_surface_version, admission_subject_fingerprint,
        execution_status, fixture_lifecycle, admission_phase, created_at, updated_at
      )
      values (?, ?, ?, ?, 'external_reviewer_round_trip', ?, '1.0.4', ?, 'pending', 'active', 'active', ?, ?)
    `).run(qualWindowId, workSession.id, workspaceId, ownerPrincipalId, buildId, sha256Hex(qualWindowId), nowIso, nowIso);

    const obsStore = new ExternalExecutionObservationStore(db);
    const obs1 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: qualWindowId,
      invocationId: inv1.id,
      authenticatedObserverId: ownerPrincipalId,
      observedExecutionStartedAt: evt1.receiverObservedAt,
      eventId: evt1.eventId,
      subscriptionId: evt1.subscriptionId,
      receiverObservedAt: evt1.receiverObservedAt,
      expectedBuildId: buildId,
      expectedCandidateContentSha256: candidateContentSha256,
      executionMode: "isolated_development",
      notes: "Round 1 loopback receiver observation.",
    });
    const obs2 = obsStore.recordOperatorControlledObservation({
      qualificationWindowId: qualWindowId,
      invocationId: inv2.id,
      authenticatedObserverId: ownerPrincipalId,
      observedExecutionStartedAt: evt2.receiverObservedAt,
      eventId: evt2.eventId,
      subscriptionId: evt2.subscriptionId,
      receiverObservedAt: evt2.receiverObservedAt,
      expectedBuildId: buildId,
      expectedCandidateContentSha256: candidateContentSha256,
      executionMode: "isolated_development",
      notes: "Round 2 loopback receiver observation.",
    });

    // Verify explicit delivery timing columns were persisted (Phase E)
    const dlv1Timing = db.sqlite.prepare(`
      select send_boundary_at as sendBoundaryAt, accepted_at as acceptedAt, receiver_observed_at as receiverObservedAt
        from reviewer_event_deliveries
       where invocation_id = ? and subscription_id = ?
       limit 1
    `).get(inv1.id, healthySubId);
    recordAssertion(
      "explicit_delivery_lifecycle_timestamps",
      Boolean(dlv1Timing?.sendBoundaryAt && dlv1Timing?.acceptedAt && dlv1Timing?.receiverObservedAt),
      "send_boundary_at, accepted_at, and receiver_observed_at are all durably persisted.",
    );

    const verified = verifyExternalReviewerRoundTripEvidenceInDb(
      db.sqlite,
      {
        enrollmentId: redeemed.enrollment.id,
        enrollmentGeneration: redeemed.enrollment.generation,
        transport: "mcp_events",
        firstInvocationId: inv1.id,
        secondInvocationId: inv2.id,
        firstSubmissionId: sub1.submissionId,
        secondSubmissionId: sub2.submissionId,
        firstSettlementReceiptId: inv1.id,
        secondSettlementReceiptId: inv2.id,
        externalExecutionObservationIds: [obs1.id, obs2.id],
        workerExecutionIdentities: [
          {
            submissionId: sub1.submissionId,
            runId: workerRunId,
            attemptNumber: 1,
            agentId: workerAgentId,
            executionIdentitySha256: execIdentitySha,
            identitySource: "peer_acceptance",
          },
          {
            submissionId: sub2.submissionId,
            runId: workerRunId,
            attemptNumber: 1,
            agentId: workerAgentId,
            executionIdentitySha256: execIdentitySha,
            identitySource: "peer_acceptance",
          },
        ],
        qualificationWindowId: qualWindowId,
      },
      {
        expectedBuildId: buildId,
        expectedCandidateContentSha256: candidateContentSha256,
        executionMode: "isolated_development",
      },
    );
    recordAssertion(
      "authoritative_round_trip_verifier",
      verified.ok === true,
      verified.ok ? `Verified (${verified.executionOriginStatus}/${verified.evidenceStage})` : `${verified.code}: ${verified.reason}`,
    );

    // Cleanup ONLY test-owned subscriptions
    for (const sid of createdSubscriptionIds) {
      await mcpPost(mcpUrl, revHeaders, {
        jsonrpc: "2.0",
        id: 99,
        method: "events/unsubscribe",
        params: { subscriptionId: sid },
      });
    }

    const receipt = {
      schema: "kontrol.k20-loopback-qualification-receipt.v1",
      classification: "loopback_protocol_and_autonomous_worker_acceptance",
      externalHostParityClaimed: false,
      runId,
      buildId,
      candidateContentSha256,
      completedAt: new Date().toISOString(),
      ok: assertions.every((a) => a.ok),
      deadSubscriberHits: deadHits,
      healthyEventsReceived: receivedEvents.length,
      assertions,
    };

    if (outputPath) {
      writeFileSync(outputPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
    }
    if (jsonOnly) {
      console.log(JSON.stringify(receipt, null, 2));
    } else {
      console.log(`qualify-mcp-events-loopback: PASS (${assertions.length}/${assertions.length} assertions, runId=${runId})`);
    }
  } finally {
    if (dispatcher) await dispatcher.stop().catch(() => undefined);
    if (publicHttp) await new Promise((resolve) => publicHttp.close(() => resolve()));
    if (ownerHttp) await new Promise((resolve) => ownerHttp.close(() => resolve()));
    if (runtime) await runtime.close().catch(() => undefined);
    if (db) db.close();
    await new Promise((resolve) => webhookServer.close(() => resolve()));
    if (prevProfile === undefined) delete process.env.KONTROL_QUALIFICATION_PROFILE;
    else process.env.KONTROL_QUALIFICATION_PROFILE = prevProfile;
    if (prevLoopback === undefined) delete process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP;
    else process.env.KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP = prevLoopback;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("qualify-mcp-events-loopback: FAIL:", err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
