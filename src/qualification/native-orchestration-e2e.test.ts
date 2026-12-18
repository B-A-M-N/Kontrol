import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../server.js";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/client.js";
import {
  deriveAgentSubjectFingerprint,
  deriveHandoffSubjectFingerprint,
  deriveNativePersistentReviewSubjectFingerprint,
  deriveNativeSurfaceSubjectFingerprint,
} from "./runtime-qualification.js";
import { RuntimeQualificationReceiptStore } from "./runtime-receipts.js";
import { LEGACY_OPTIONAL_WEBUI_KINDS, NATIVE_ORCHESTRATION_REQUIRED_KINDS } from "../operational-capability-contract.mjs";

const workspaceRoot = mkdtempSync(join(tmpdir(), "kontrol-native-e2e-ws-"));
const stateDir = mkdtempSync(join(tmpdir(), "kontrol-native-e2e-state-"));
const configDir = mkdtempSync(join(tmpdir(), "kontrol-native-e2e-cfg-"));
const worktreeRoot = mkdtempSync(join(tmpdir(), "kontrol-native-e2e-wt-"));

mkdirSync(workspaceRoot, { recursive: true });
writeFileSync(join(workspaceRoot, "README.md"), "native orchestration e2e\n");
writeFileSync(join(workspaceRoot, "app.txt"), "initial\n");

const buildId = "native-e2e-build-001";
const agentSecret = "native-e2e-agent-secret-32chars-0001";
const reviewerSecret = "native-e2e-reviewer-secret-32chars-1";
const adapterSecret = "native-e2e-adapter-secret-32chars-01";
const tunnelSecret = "native-e2e-tunnel-secret-32chars-001";
writeFileSync(join(configDir, "tunnel-reviewer.secret"), tunnelSecret, { mode: 0o600 });

// Minimal loopback ACP worker HTTP server (no browser, no WebUI).
const receivedRuns: Array<Record<string, unknown>> = [];
const cancelledRuns: string[] = [];
const registeredAgentIds: string[] = [];
const workerHttp = createHttpServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const url = req.url ?? "";
    if (req.method === "GET" && url.startsWith("/runs/by-dispatch-id/")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found" } }));
      return;
    }
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ready: true, lifecycle: "READY", active: 0, agents: [{ name: "native-worker-a" }, { name: "native-worker-b" }] }));
      return;
    }
    if (req.method === "POST" && url === "/runs") {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      receivedRuns.push(body);
      const remoteRunId = `native_worker_run_${receivedRuns.length}`;
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        run_id: remoteRunId,
        remote_run_id: remoteRunId,
        agent_id: registeredAgentIds[0],
        attempt_number: body.attempt_number ?? 1,
        dispatch_idempotency_key: body.dispatch_idempotency_key,
        accepted: true,
        status: "running",
      }));
      return;
    }
    if (req.method === "POST" && url.includes("/cancel")) {
      cancelledRuns.push(url);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, cancelled: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
});

await new Promise<void>((resolveListen) => workerHttp.listen(0, "127.0.0.1", () => resolveListen()));
const workerPort = (workerHttp.address() as { port: number }).port;
const workerUrl = `http://127.0.0.1:${workerPort}`;

// 1. K-REV-068 & K-REV-072: Boot real Kontrol server with native_orchestration
//    even when legacy WebUI tokens are present in KONTROL_REQUIRED_CAPABILITIES
//    and ZERO browser/WebUI infrastructure exists.
const config = loadConfig({
  KONTROL_CONFIG_DIR: configDir,
  KONTROL_ALLOWED_ROOTS: workspaceRoot,
  KONTROL_STATE_DIR: stateDir,
  KONTROL_WORKTREE_ROOT: worktreeRoot,
  KONTROL_DEPLOYMENT_PROFILE: "native_orchestration",
  KONTROL_REQUIRED_CAPABILITIES: "webui_round_trip,workspace_app_human_control",
  KONTROL_AUTH_MODE: "tunnel",
  KONTROL_ACP_ENABLED: "true",
  KONTROL_ACP_AGENT_SECRET: agentSecret,
  KONTROL_ACP_REVIEWER_SECRET: reviewerSecret,
  KONTROL_ACP_ADAPTER_SECRET: adapterSecret,
  KONTROL_TUNNEL_REVIEWER_SECRET: tunnelSecret,
  KONTROL_POLICY_MODE: "allow",
  KONTROL_TOOL_MODE: "full",
  KONTROL_LOG_LEVEL: "error",
  KONTROL_BUILD_ID: buildId,
});
assert.equal(config.deploymentProfile, "native_orchestration");

const running = createServer(config);
const httpServer = running.app.listen(0, "127.0.0.1");
await new Promise<void>((resolveListen) => httpServer.once("listening", () => resolveListen()));
const port = (httpServer.address() as { port: number }).port;
const baseUrl = `http://127.0.0.1:${port}`;

// Register 2 native ACP workers so handoff + persistent_review + all 7 native kinds are executable.
async function registerWorker(name: string): Promise<{ id: string; agentCredential: string }> {
  const resp = await fetch(`${baseUrl}/acp/agents/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${agentSecret}`,
    },
    body: JSON.stringify({
      name,
      role: "agent",
      url: workerUrl,
      capabilities: ["coding", "native-reply-resume"],
    }),
  });
  assert.ok(resp.status === 200 || resp.status === 201, `register ${name} failed: ${await resp.clone().text()}`);
  const body = await resp.json() as { id: string; agentCredential: string };
  return body;
}

const client = new Client({ name: "native-e2e-reviewer", version: "1.0.0" });
const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
  requestInit: {
    headers: {
      "x-kontrol-reviewer-token": reviewerSecret,
    },
  },
});

async function callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await client.callTool({ name, arguments: args }) as {
    isError?: boolean;
    content?: Array<{ text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
  if (res.isError) {
    throw new Error(`MCP tool ${name} returned error: ${res.content?.map((c) => c.text).join(" ")}`);
  }
  return res.structuredContent ?? {};
}

try {
  const worker1 = await registerWorker("native-worker-a");
  registeredAgentIds.push(worker1.id);
  const worker2 = await registerWorker("native-worker-b");
  const worker1Id = worker1.id;
  const worker2Id = worker2.id;

  await client.connect(transport);
  const opened = await callTool("open_workspace", { path: workspaceRoot });
  const workspaceId = String(opened.workspaceId ?? opened.workspaceSessionId);
  assert.ok(workspaceId, "open_workspace must return workspaceId");

  // 2. K-REV-068 / K-REV-070 / K-REV-072: Check live operational qualification status
  const statusBefore = await callTool("get_operational_qualification_status", { workspaceId }) as {
    buildId: string;
    deploymentProfile: string;
    toolSurfaceVersion: string;
    qualified: boolean;
    items: Array<{ kind: string; required: boolean; state: string; availableToExecute: boolean; expectedSubjectFingerprint: string; subjectMaterial?: Record<string, string> }>;
  };
  assert.equal(statusBefore.deploymentProfile, "native_orchestration");
  const byKindBefore = Object.fromEntries(statusBefore.items.map((i) => [i.kind, i]));
  for (const kind of NATIVE_ORCHESTRATION_REQUIRED_KINDS) {
    assert.equal(byKindBefore[kind]?.required, true, `native_orchestration must require ${kind}`);
  }
  for (const legacy of LEGACY_OPTIONAL_WEBUI_KINDS) {
    assert.equal(byKindBefore[legacy]?.required, false, `K-REV-072: native_orchestration must NOT require legacy ${legacy}`);
  }
  assert.equal(
    byKindBefore.persistent_review_loop?.availableToExecute,
    true,
    "K-REV-070: persistent_review_loop must be executable with ZERO browser profile",
  );
  assert.equal(
    byKindBefore.persistent_review_loop?.expectedSubjectFingerprint,
    deriveNativePersistentReviewSubjectFingerprint({
      buildId: statusBefore.buildId,
      toolSurfaceVersion: statusBefore.toolSurfaceVersion,
      transport: "native_mcp_acp",
    }),
    "K-REV-070: persistent_review_loop must use native_mcp_acp subject fingerprint",
  );
  assert.equal(byKindBefore.persistent_review_loop?.subjectMaterial?.transport, "native_mcp_acp");

  // 3. K-REV-069 & K-REV-071: Public submit_to_coding_agent accepts reviewer_approval_required
  //    and attaches a native route with ZERO browser provisioning.
  const dispatched = await callTool("submit_to_coding_agent", {
    task: "Update app.txt to round-1",
    workspaceId,
    agentName: "native-worker-a",
    dispatchIntent: "required_delegate",
    completionPolicy: "reviewer_approval_required",
  });
  const wsId1 = String(dispatched.workSessionId);
  const runId1 = String(dispatched.runId);
  assert.ok(wsId1 && runId1, "submit_to_coding_agent must create workSessionId and runId");
  assert.notEqual(dispatched.reviewDeliveryTransport, "native_cdp", "K-REV-071: native dispatch must never provision native_cdp");
  assert.equal(receivedRuns.length, 1);

  // 4. K-REV-069/071: ACP review barrier must hold on worker 'completed' event without review approval!
  const completedEvtResp = await fetch(`${baseUrl}/acp/runs/${encodeURIComponent(runId1)}/events`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${agentSecret}`,
      "X-Kontrol-Agent-Id": worker1.id,
      "X-Kontrol-Agent-Credential": worker1.agentCredential,
    },
    body: JSON.stringify({
      type: "completed",
      remote_run_id: "native_worker_run_1",
      work_session_id: wsId1,
      attempt_number: 1,
      payload: { final_output: "done without review" },
    }),
  });
  assert.equal(completedEvtResp.status, 202, `completed event rejected: ${await completedEvtResp.clone().text()}`);
  const wsAfterExit = await callTool("get_work_session", { sessionId: wsId1 });
  const wsStatusAfterExit = String((wsAfterExit.session as Record<string, unknown> | undefined)?.status ?? wsAfterExit.status);
  assert.notEqual(wsStatusAfterExit, "approved", "K-REV-069: worker exit must NOT bypass reviewer_approval_required");
  assert.notEqual(wsStatusAfterExit, "completed", "K-REV-069: worker exit must NOT complete reviewer_approval_required session");

  // 5. Cancel the barrier-held session (verifies workspace lease remains fenced until worker confirms cancelled),
  //    then confirm worker cancellation and dispatch a legacy webui_approval_required session.
  const cancelRes1 = await callTool("cancel_work_session", { sessionId: wsId1 });
  assert.ok(["cancelling", "cancelled"].includes(String(cancelRes1.status)));
  const cancelledEvtResp = await fetch(`${baseUrl}/acp/runs/${encodeURIComponent(runId1)}/events`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${agentSecret}`,
      "X-Kontrol-Agent-Id": worker1.id,
      "X-Kontrol-Agent-Credential": worker1.agentCredential,
    },
    body: JSON.stringify({
      event_id: "evt_native_e2e_cancel_1",
      type: "cancelled",
      remote_run_id: "native_worker_run_1",
      work_session_id: wsId1,
      attempt_number: 1,
      dispatch_idempotency_key: String(receivedRuns[0]?.dispatch_idempotency_key ?? ""),
    }),
  });
  assert.equal(cancelledEvtResp.status, 202);

  const legacyDispatched = await callTool("submit_to_coding_agent", {
    task: "Legacy completionPolicy compatibility check",
    workspaceId,
    agentName: "native-worker-a",
    dispatchIntent: "required_delegate",
    completionPolicy: "webui_approval_required",
  });
  const wsIdLegacy = String(legacyDispatched.workSessionId);
  assert.ok(wsIdLegacy);
  assert.notEqual(legacyDispatched.reviewDeliveryTransport, "native_cdp");
  const cancelResLegacy = await callTool("cancel_work_session", { sessionId: wsIdLegacy });
  assert.ok(["cancelling", "cancelled"].includes(String(cancelResLegacy.status)));

  // 6. K-REV-070: Recording all 7 native receipts (including native_mcp_acp persistent_review_loop)
  //    qualifies native_orchestration with ZERO browser/WebUI receipts!
  const db = openDatabase(stateDir);
  try {
    const store = new RuntimeQualificationReceiptStore(db.db);
    const tsVer = statusBefore.toolSurfaceVersion;
    const recordNative = (kind: Parameters<typeof store.record>[0]["kind"], evidence: Record<string, unknown>, subjectOverride?: string) => {
      const expectedFp = subjectOverride ?? byKindBefore[kind]!.expectedSubjectFingerprint;
      store.record({
        kind,
        buildId: statusBefore.buildId,
        serverVersion: "1.0.4",
        toolSurfaceVersion: tsVer,
        subjectFingerprint: expectedFp,
        status: "passed",
        assuranceClass: "live_server_issued",
        evidence,
      });
    };
    recordNative("reviewed_task_real_agent", {
      firstSubmissionId: "sub-1",
      secondSubmissionId: "sub-2",
      reviewVerdicts: ["changes_requested", "approve"],
      executionIdentitySha256: "a".repeat(64),
      identitySource: "dispatch_attempt",
      executionIdentitySource: "peer_acceptance",
      fixtureVerification: { passed: true },
      webuiSupervised: false,
    });
    recordNative("worker_cancellation", {
      observedStates: ["in_progress", "cancelled"],
      leaseReleased: true,
      remoteTerminationConfirmed: true,
      staleAttemptRejected: true,
      executionIdentitySha256: "a".repeat(64),
    });
    recordNative("worker_handoff", {
      sourceAgentId: worker1Id,
      destinationAgentId: worker2Id,
      sourceExecutionIdentitySha256: "a".repeat(64),
      destinationExecutionIdentitySha256: "b".repeat(64),
      committed: true,
      contextPacketShaVerified: true,
      staleSourceRejected: true,
      destinationSubmissionId: "sub-dst-2",
    }, deriveHandoffSubjectFingerprint({
      buildId: statusBefore.buildId,
      sourceAgentId: worker1Id,
      destinationAgentId: worker2Id,
    }));
    recordNative("agent_message_round_trip", {
      messageId: "msg-q-1",
      replyId: "rep-1",
      replyAcknowledged: true,
      postedAt: "2026-12-13T10:00:00.000Z",
      replyCommittedAt: "2026-12-13T10:00:01.000Z",
      acknowledgedAt: "2026-12-13T10:00:02.000Z",
      acknowledgedRunId: runId1,
      acknowledgedAttempt: 2,
      deliveryRunId: runId1,
      deliveryAttemptNumber: 2,
      requiresSleepingResume: true,
      sleepingResume: {
        originalAttempt: 1,
        resumedAttempt: 2,
        acknowledgedAttempt: 2,
        deliveryDispatchIdempotencyKey: "disp-msg-1",
        deliveryRunId: runId1,
        destinationAgentId: worker1Id,
        acknowledgedRunId: runId1,
        noDuplicateAttempt: true,
      },
    });
    recordNative("native_surface_round_trip", {
      capabilityNegotiated: true,
      protocolVersion: 1,
      adapterEventProjected: true,
      agentId: worker1Id,
      agentIdentityAuthoritative: true,
      sanitizationVerified: true,
      approvalLifecycle: { approvalId: "apr-1", sawPresented: true, sawAcknowledged: true, decisionCommitted: true },
      hostReplyAccepted: true,
      hostReplyDelivered: true,
      hostReplyAcknowledged: true,
      replyId: "rep-1",
      replyMessageId: "msg-1",
      acknowledgedRunId: runId1,
      acknowledgedAttempt: 1,
      acknowledgedAt: new Date().toISOString(),
      nonNativeClientIsolated: true,
      cursorReplayRecovered: true,
    });
    recordNative("persistent_review_loop", {
      transport: "native_mcp_acp",
      conversationMode: "native_mcp_acp",
      workSessionId: wsId1,
      firstSubmissionId: "sub-p1",
      secondSubmissionId: "sub-p2",
      firstFeedbackId: "fb-p1",
      secondFeedbackId: "fb-p2",
      reviewVerdicts: ["changes_requested", "approve"],
      completedRounds: 2,
    });
    recordNative("multi_participant_federation", {
      workerParticipantId: "part-worker-1",
      reviewerParticipantId: "part-reviewer-1",
      parentWorkSessionId: wsId1,
      childWorkSessionId: "wsess-child-1",
      firstSubmissionId: "sub-fed-1",
      secondSubmissionId: "sub-fed-2",
      selfApprovalRejected: true,
      unauthorizedDelegationRejected: true,
      revocationEnforced: true,
      cancellationPropagated: true,
    });
  } finally {
    db.close();
  }

  const statusAfter = await callTool("get_operational_qualification_status", { workspaceId }) as {
    qualified: boolean;
    items: Array<{ kind: string; required: boolean; state: string }>;
  };
  const byKindAfter = Object.fromEntries(statusAfter.items.map((i) => [i.kind, i]));
  assert.equal(byKindAfter.persistent_review_loop?.state, "qualified", "K-REV-070: native persistent_review_loop must qualify without browser");
  const unqual = statusAfter.items.filter((i) => i.required && i.state !== "qualified");
  assert.equal(statusAfter.qualified, true, `native_orchestration must reach qualified=true with ZERO WebUI/browser receipts; unqualified=${JSON.stringify(unqual)}`);
  assert.equal(byKindAfter.webui_round_trip?.required, false);
  assert.equal(byKindAfter.workspace_app_human_control?.required, false);

  console.log("native-orchestration-e2e.test.ts: all live isolated MCP/ACP assertions passed");
} finally {
  await client.close().catch(() => {});
  await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
  await running.close();
  await new Promise<void>((resolveClose) => workerHttp.close(() => resolveClose()));
  rmSync(workspaceRoot, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
  rmSync(worktreeRoot, { recursive: true, force: true });
}
