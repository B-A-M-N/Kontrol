/**
 * Regression tests for exact-identity execution routing, cancellation fencing,
 * HTTP registration runtimeMetadata plumbing, and submission producer binding.
 */
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db/client.js";
import { createAgentRegistryManager } from "./acp-registry.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { createEventStore } from "./event-log.js";
import { cancelRemoteRun, lookupPeerDispatch } from "./acp-gateway.js";
import { resolveBoundExecutionTarget } from "./bridge/execution-target.js";
import { defaultResume } from "./bridge/acp-continuation.js";
import { canonicalizeExecutionIdentity, resolveWorkerExecutionIdentity, validatePeerExecutionIdentity, verifyExecutionIdentity } from "./review-thread/worker-execution-identity.js";
import { createReviewRouteStore } from "./review-handoff/route-store.js";
import { createReviewThreadStore } from "./review-thread/thread-store.js";
import { createReviewerJobStore } from "./review-thread/reviewer-job-store.js";
import { createAgentMessageManager } from "./agent-messages.js";
import { authorizeWebUiTurn } from "./review-browser/turn-authority.js";
import { reviewBrowserProfiles, workspaceSessions } from "./db/schema.js";
import { validateLiveWorkerAttemptClaims } from "./server/session-authority.js";
import { WEBUI_AUTOMATION_TOOL_NAMES } from "./mcp/workspace-server.js";
import { signWorkerToken, TOKEN_TTL_MS } from "./acp-worker-token.mjs";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createServer } from "./server.js";
import { loadConfig } from "./config.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-exact-id-"));
const stateDir = join(root, "state");
const configDir = join(root, "config");
const workspaceRoot = join(root, "workspace");
const worktreeRoot = join(root, "worktrees");
mkdirSync(stateDir, { recursive: true });
mkdirSync(configDir, { recursive: true });
mkdirSync(workspaceRoot, { recursive: true });
mkdirSync(worktreeRoot, { recursive: true });
writeFileSync(join(workspaceRoot, "README.md"), "exact id test\n");

// ── 1. HTTP POST /acp/agents/register plumbs runtimeMetadata & preserves on omit ──
const AGENT_SECRET = "exact-id-agent-secret-32chars-0001";
const ADAPTER_SECRET = "exact-id-adapter-secret-32chars-01";
const REVIEWER_SECRET = "exact-id-reviewer-secret-32chars-1";

const config = loadConfig({
  KONTROL_CONFIG_DIR: configDir,
  KONTROL_ALLOWED_ROOTS: workspaceRoot,
  KONTROL_STATE_DIR: stateDir,
  KONTROL_WORKTREE_ROOT: worktreeRoot,
  KONTROL_AUTH_MODE: "tunnel",
  KONTROL_TUNNEL_REVIEWER_SECRET: REVIEWER_SECRET,
  KONTROL_ACP_ENABLED: "true",
  KONTROL_ACP_AGENT_SECRET: AGENT_SECRET,
  KONTROL_ACP_REVIEWER_SECRET: REVIEWER_SECRET,
  KONTROL_ACP_ADAPTER_SECRET: ADAPTER_SECRET,
  KONTROL_POLICY_MODE: "allow",
  KONTROL_LOG_LEVEL: "error",
  KONTROL_BUILD_ID: "exact-id-test-build",
  // Prevent the reviewer turn dispatcher from launching a real host Chrome
  // daemon during this unit test (settler commits settlement directly).
  KONTROL_REVIEW_BROWSER_CHROME_PATH: join(root, "no-such-chrome-binary"),
});

const prevBuildId = process.env.KONTROL_BUILD_ID;
process.env.KONTROL_BUILD_ID = "exact-id-test-build";

const running = createServer(config);
const httpServer = running.app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => httpServer.once("listening", resolve));
const addr = httpServer.address();
assert.ok(addr && typeof addr === "object");
const baseUrl = `http://127.0.0.1:${addr.port}`;

// Stub server for replacement agent B — must NEVER be hit by cancellation or resume for agent A!
let agentBCancelHits = 0;
let agentBRunHits = 0;
let replayIdentityPayload: Record<string, unknown> | undefined;
const agentBServer = createHttpServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, ready: true }));
    return;
  }
  if (req.url === "/runs" && req.method === "POST") {
    agentBRunHits += 1;
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ run_id: "wrong-b-run", accepted: true, status: "running" }));
    return;
  }
  if (req.url?.startsWith("/runs/by-dispatch-id/") && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      accepted: true,
      run_id: "replayed-remote-1",
      remote_run_id: "replayed-remote-1",
      status: "running",
      execution_identity: replayIdentityPayload,
    }));
    return;
  }
  if (req.url?.includes("/cancel")) {
    agentBCancelHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise<void>((resolve) => agentBServer.listen(0, "127.0.0.1", resolve));
const agentBPort = (agentBServer.address() as { port: number }).port;

const db = openDatabase(stateDir);
const agentRegistry = createAgentRegistryManager(db);
const workSessions = createWorkSessionManager(db);
const eventStore = createEventStore(db);

try {
  const regRes = await fetch(`${baseUrl}/acp/agents/register`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${AGENT_SECRET}`,
    },
    body: JSON.stringify({
      name: "hermes-agent",
      url: "http://127.0.0.1:19991",
      role: "agent",
      capabilities: ["native-acp"],
      runtimeMetadata: {
        adapter: "hermes-native",
        runtimeInstanceId: "inst-aaa-1",
        adapterGeneration: "gen-1",
        hermesVersion: "1.0.4",
        provider: "nvidia",
        model: "nvidia/nemotron-3-ultra-550b-a55b",
        providerConfigSha256: "sha256-cfg-1",
        providerGeneration: "prov-gen-1",
        runtimeGeneration: "rt-gen-1",
      },
    }),
  });
  assert.equal(regRes.status, 201, "HTTP registration with runtimeMetadata succeeds");
  const agentA = await regRes.json() as { id: string; agentCredential: string };
  assert.ok(agentA.id && agentA.agentCredential);

  const meta1 = agentRegistry.getAgentAdapterMetadata(agentA.id);
  assert.equal(meta1?.provider, "nvidia");
  assert.equal(meta1?.model, "nvidia/nemotron-3-ultra-550b-a55b");
  assert.equal(meta1?.runtimeInstanceId, "inst-aaa-1");

  // Re-registering without runtimeMetadata must preserve existing metadata!
  const reregRes = await fetch(`${baseUrl}/acp/agents/register`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${AGENT_SECRET}`,
      "x-kontrol-agent-id": agentA.id,
      "x-kontrol-agent-credential": agentA.agentCredential,
    },
    body: JSON.stringify({
      name: "hermes-agent",
      url: "http://127.0.0.1:19991",
      role: "agent",
    }),
  });
  assert.equal(reregRes.status, 201);
  const meta2 = agentRegistry.getAgentAdapterMetadata(agentA.id);
  assert.equal(meta2?.model, "nvidia/nemotron-3-ultra-550b-a55b",
    "re-registering without runtimeMetadata must not erase existing runtime metadata");

  // ── 2. Agent A disappears; Agent B registers under the SAME name `hermes-agent` ──
  const run = agentRegistry.createRun({
    agentName: "hermes-agent",
    agentId: agentA.id,
    workspaceSessionId: "ws-exact-1",
    workSessionId: "wsess-exact-1",
    status: "running",
    remoteRunId: "remote-a-1",
    attemptNumber: 1,
  });
  agentRegistry.beginDispatchAttempt({
    key: "disp-exact-a-1",
    runId: run.runId,
    agentId: agentA.id,
    attemptNumber: 1,
  });
  agentRegistry.updateDispatchAttempt("disp-exact-a-1", {
    status: "accepted",
    remoteRunId: "remote-a-1",
    executionIdentityJson: JSON.stringify({ agentId: agentA.id, model: "nvidia/nemotron-3-ultra-550b-a55b" }),
    executionIdentitySha256: "sha256-exact-a-1",
  });

  // Agent A disappears, Agent B takes the same display name `hermes-agent`
  agentRegistry.unregister(agentA.id);
  const agentB = agentRegistry.register({
    name: "hermes-agent",
    url: `http://127.0.0.1:${agentBPort}`,
    role: "agent",
  });
  assert.notEqual(agentB.id, agentA.id);

  // Cancellation must NOT hit Agent B!
  const cancelRes = await cancelRemoteRun({
    agentRegistry,
    adapterSecret: ADAPTER_SECRET,
    workSessions,
    eventStore,
  } as any, run);
  assert.equal(cancelRes.acknowledged, false);
  assert.match(cancelRes.error ?? "", /cancellation_target_unavailable/);
  assert.equal(agentBCancelHits, 0, "cancellation must NEVER hit a same-name replacement adapter");

  // Exact bound execution resolver must refuse Agent B and require explicit handoff!
  const bound = resolveBoundExecutionTarget({
    config: { agentRegistry, eventStore },
    runId: run.runId,
    workSessionId: "wsess-exact-1",
    expectedAgentId: agentA.id,
  });
  assert.equal(bound.ok, false);
  if (!bound.ok) {
    assert.equal(bound.reason, "agent_identity_unavailable");
    assert.match(bound.detail, /explicit handoff required/i);
  }

  // ── 3. defaultResume() race: agent A disappeared, agent B took its name -> B receives ZERO requests ──
  await assert.rejects(
    defaultResume(
      {
        agentRegistry,
        workSessions: {
          ...workSessions,
          getWorkspaceLeaseForSession: () => ({ leaseNonce: "race-nonce-1" }),
          acquireWorkspaceLease: () => ({ acquired: true, lease: { leaseNonce: "race-nonce-1" } }),
          releaseWorkspaceLease: () => true,
        },
        eventStore,
        workspaces: { getWorkspace: () => ({ id: "ws-exact-1", root: workspaceRoot }) },
        adapterSecret: ADAPTER_SECRET,
      } as any,
      { id: "cont-race-1", sessionId: "wsess-exact-1", reviewEpoch: 1, feedbackEventId: "fb-1", promptText: "fix" } as any,
      { workspaceSessionId: "ws-exact-1" },
      { id: agentA.id, name: "hermes-agent", url: "http://127.0.0.1:19991" },
    ),
    /disappeared before dispatch/,
  );
  assert.equal(agentBRunHits, 0, "defaultResume must NEVER re-resolve by name and hit replacement agent B");

  // ── 4. verifyExecutionIdentity: tampered JSON, tampered hash, missing hash fail closed ──
  const canonicalA = canonicalizeExecutionIdentity({ agentId: agentA.id, model: "nvidia/nemotron-3-ultra-550b-a55b" })!;
  assert.equal(verifyExecutionIdentity({
    agentId: agentA.id,
    executionIdentityJson: canonicalA.identityJson,
    executionIdentitySha256: canonicalA.identitySha256,
  }).ok, true);
  assert.equal(verifyExecutionIdentity({
    agentId: agentA.id,
    executionIdentityJson: canonicalA.identityJson.replace("nemotron", "tampered"),
    executionIdentitySha256: canonicalA.identitySha256,
  }).ok, false, "tampered JSON must fail hash verification");
  assert.equal(verifyExecutionIdentity({
    agentId: agentA.id,
    executionIdentityJson: canonicalA.identityJson,
    executionIdentitySha256: "0".repeat(64),
  }).ok, false, "tampered hash must fail verification");
  assert.equal(verifyExecutionIdentity({
    agentId: agentA.id,
    executionIdentityJson: undefined,
    executionIdentitySha256: undefined,
  }).ok, false, "missing hash/JSON must fail verification");

  // ── 5. Atomic cancelRemoteRun across attempt generations (attempt 2 on B without remoteRunId) ──
  agentRegistry.beginDispatchAttempt({
    key: "disp-exact-b-2",
    runId: run.runId,
    agentId: agentB.id,
    attemptNumber: 2,
  });
  const atomicCancel = await cancelRemoteRun({
    agentRegistry,
    adapterSecret: ADAPTER_SECRET,
    workSessions,
    eventStore,
  } as any, run);
  assert.equal(atomicCancel.acknowledged, false);
  assert.match(atomicCancel.error ?? "", /cancellation_reconciliation_required/);
  assert.equal(agentBCancelHits, 0, "must never send attempt 1's remoteRunId to attempt 2's agent B");

  // ── 6. lookupPeerDispatch restores canonical execution_identity on response-loss reconciliation ──
  replayIdentityPayload = {
    agent_id: agentB.id,
    runtime_instance_id: "inst-b-1",
    adapter: "hermes-native",
    provider: "nvidia",
    model: "nvidia/nemotron-3-ultra-550b-a55b",
    runtime_generation: "rt-gen-b",
  };
  const lookup = await lookupPeerDispatch({
    agentUrl: `http://127.0.0.1:${agentBPort}`,
    adapterSecret: ADAPTER_SECRET,
    dispatchIdempotencyKey: "disp-exact-b-2",
    expectedAgentId: agentB.id,
  });
  assert.equal(lookup.status, "found");
  assert.equal(lookup.executionIdentitySource, "peer_replay");
  const expectedB = canonicalizeExecutionIdentity(replayIdentityPayload, agentB.id)!;
  assert.equal(lookup.executionIdentitySha256, expectedB.identitySha256,
    "reconciled execution identity hash must match ordinary acceptance hash identically");

  // ── 7. Server-owned qualification tools exist in live reviewer MCP catalog ──
  const revClient = new Client({ name: "qual-catalog-probe", version: "1.0.0" });
  const revTransport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { "x-kontrol-reviewer-token": REVIEWER_SECRET } },
  });
  await revClient.connect(revTransport);
  try {
    const tools = await revClient.listTools();
    const names = new Set(tools.tools.map((t) => t.name));
    assert.ok(names.has("get_runtime_qualification_identity"), "get_runtime_qualification_identity must be registered in reviewer catalog");
    assert.ok(names.has("qualify_webui_turn_protocol"), "qualify_webui_turn_protocol must be registered in reviewer catalog");
    assert.ok(names.has("acknowledge_human_approval_notice"), "acknowledge_human_approval_notice must be registered in reviewer catalog");
    const idRes = await revClient.callTool({ name: "get_runtime_qualification_identity", arguments: {} });
    const idPayload = (idRes as { structuredContent?: { buildId?: string; schemaVersion?: number; schemaContractOk?: boolean; approvalSubjectFingerprint?: string } }).structuredContent;
    assert.equal(idPayload?.buildId, "exact-id-test-build");
    assert.equal(idPayload?.schemaContractOk, true, "live database schema contract must be ok");
    assert.ok((idPayload?.schemaVersion ?? 0) >= 135, "live applied schemaVersion must reflect migration 135+");
    assert.ok(typeof idPayload?.approvalSubjectFingerprint === "string" && idPayload.approvalSubjectFingerprint.length === 64);
  } finally {
    await revClient.close();
  }

  // ── 8. Legacy unbound run cancellation refuses same-name replacement B ──
  const legacyRun = agentRegistry.createRun({
    agentName: "hermes-agent",
    workspaceSessionId: "ws-exact-1",
    workSessionId: "wsess-legacy-1",
    status: "running",
    remoteRunId: "legacy-remote-1",
  });
  const legacyCancel = await cancelRemoteRun({
    agentRegistry,
    adapterSecret: ADAPTER_SECRET,
    workSessions,
    eventStore,
  } as any, legacyRun);
  assert.equal(legacyCancel.acknowledged, false);
  assert.match(legacyCancel.error ?? "", /cancellation_legacy_identity_unbound/);
  assert.equal(agentBCancelHits, 0, "legacy unbound run cancellation must NEVER fall back to same-name adapter B");

  // ── 9. validatePeerExecutionIdentity rejects empty/junk/mismatched/incomplete payloads ──
  assert.equal(validatePeerExecutionIdentity({}, agentB.id).ok, false, "empty object must be rejected");
  assert.equal(validatePeerExecutionIdentity("junk", agentB.id).ok, false, "non-object must be rejected");
  assert.equal(validatePeerExecutionIdentity({ model: "m1" }, agentB.id).ok, false, "missing agent_id must be rejected");
  assert.equal(validatePeerExecutionIdentity({ agent_id: "wrong-id" }, agentB.id).ok, false, "mismatched agent_id must be rejected");
  assert.equal(validatePeerExecutionIdentity({ agent_id: agentB.id, provider_config_sha256: "not-hex" }, agentB.id).ok, false, "malformed sha256 must be rejected");
  assert.equal(validatePeerExecutionIdentity({ agent_id: agentB.id, adapter: "hermes-native" }, agentB.id).ok, false, "incomplete hermes-native must be rejected");
  assert.equal(validatePeerExecutionIdentity({
    agent_id: agentB.id,
    runtime_instance_id: "inst-1",
    adapter: "hermes-native",
    provider: "nvidia",
    model: "nvidia/nemotron-3-ultra-550b-a55b",
    runtime_generation: "rt-1",
    provider_config_sha256: "c".repeat(64),
  }, agentB.id).ok, true, "complete hermes-native identity must pass");

  // ── 10. verifyExecutionIdentity defaults missing source to 'legacy' & corrupt attempt never downgrades to 'legacy_run' ──
  const unannotated = verifyExecutionIdentity({
    agentId: agentA.id,
    executionIdentityJson: canonicalA.identityJson,
    executionIdentitySha256: canonicalA.identitySha256,
    executionIdentitySource: undefined,
  });
  assert.equal(unannotated.ok, true);
  if (unannotated.ok) assert.equal(unannotated.source, "legacy", "missing source must default to legacy, not registry_snapshot");
  const corruptResolved = resolveWorkerExecutionIdentity(undefined, run, {
    dispatchIdempotencyKey: "disp-corrupt",
    runId: run.runId,
    agentId: agentA.id,
    attemptNumber: 1,
    status: "accepted",
    executionIdentityJson: canonicalA.identityJson.replace("nemotron", "tampered"),
    executionIdentitySha256: canonicalA.identitySha256,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  assert.equal(corruptResolved, undefined, "corrupt attempt identity must fail closed (undefined), never downgrade to legacy_run");

  // ── 11. Native-CDP human_approval_notice protocol + settlement releases active-turn fence ──
  const nowIso = new Date().toISOString();
  db.db.insert(workspaceSessions).values({
    id: "ws-notice-1",
    root: workspaceRoot,
    status: "active",
    createdAt: nowIso,
    lastUsedAt: nowIso,
  }).run();
  const wsNotice = workSessions.create({
    workspaceSessionId: "ws-notice-1",
    submittedBy: "reviewer",
    title: "Approval notice lifecycle test",
    ownerContextId: "v2:principal:reviewer|transport:t1",
    principalId: "reviewer",
  });
  db.db.insert(reviewBrowserProfiles).values({
    id: "prof-notice-1",
    ownerPrincipalId: "reviewer",
    authState: "authenticated",
    authRevision: 1,
    generation: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  }).run();
  const routes = createReviewRouteStore(db);
  const threads = createReviewThreadStore(db);
  const jobStore = createReviewerJobStore(db);
  const noticeRoute = routes.configure({
    workSessionId: wsNotice.id,
    ownerPrincipalId: "reviewer",
    ownerContextId: "v2:principal:reviewer|transport:t1",
    enabled: true,
    mode: "isolated_review",
    deliveryTransport: "native_cdp",
    browserProfileId: "prof-notice-1",
    maxReviewRounds: 2,
  });
  const noticeThread = threads.ensureAutomatedTransportBinding({
    routeId: noticeRoute.id,
    routeEpoch: noticeRoute.routeEpoch,
    reviewerPrincipalId: "webui-reviewer",
    browserProfileId: "prof-notice-1",
  });
  const queuedNotice = threads.queueHumanApprovalNotice({
    threadId: noticeThread.id,
    approvalId: "appr-notice-1",
    workspaceSessionId: "ws-notice-1",
    workSessionId: wsNotice.id,
    title: "Approve git push",
    createdAt: nowIso,
  });
  assert.ok(queuedNotice, "human_approval_notice must enqueue");
  const claimedNotice = jobStore.claim({
    messageId: queuedNotice.id,
    profileId: "prof-notice-1",
    browserGeneration: 1,
  });
  assert.ok(claimedNotice, "human_approval_notice must be claimable");
  assert.equal(claimedNotice.protocol, "kontrol.human-approval-notice.v1", "claim must classify protocol as kontrol.human-approval-notice.v1");
  jobStore.transition({
    attemptId: claimedNotice.attemptId,
    leaseToken: claimedNotice.leaseToken,
    profileId: "prof-notice-1",
    browserGeneration: 1,
    nextStatus: "prompt_accepted",
  });
  const noticeAuth = authorizeWebUiTurn({
    database: db,
    attemptId: claimedNotice.attemptId,
    authenticatedPrincipalId: "webui-reviewer",
    expectedProtocol: "kontrol.human-approval-notice.v1",
    resourceId: "appr-notice-1",
  });
  assert.equal(noticeAuth.ok, true, "turn-authority must authorize human_approval_notice");
  assert.ok(jobStore.getActiveForThread(noticeThread.id), "active-turn fence is occupied before settlement");
  jobStore.settleForHumanApprovalNotice({ approvalId: "appr-notice-1", routeEpoch: noticeRoute.routeEpoch });
  assert.equal(jobStore.getActiveForThread(noticeThread.id), undefined, "settling human_approval_notice must release active-turn fence");
  // Next message on the same thread can now be claimed!
  const agentMsgStore = createAgentMessageManager(db);
  const postedFollowUp = agentMsgStore.post({
    workSessionId: wsNotice.id,
    kind: "clarification_request",
    title: "Follow-up",
    body: "Can I proceed?",
    author: "hermes-agent",
  });
  const nextMsg = threads.queueAgentMessage({
    threadId: noticeThread.id,
    agentMessageId: postedFollowUp.id,
    kind: "clarification_request",
    title: "Follow-up",
    body: "Can I proceed?",
  });
  assert.ok(nextMsg);
  const nextClaim = jobStore.claim({ messageId: nextMsg.id, profileId: "prof-notice-1", browserGeneration: 1 });
  assert.ok(nextClaim && nextClaim.protocol === "kontrol.webui-agent-message.v1", "subsequent message on thread must dispatch after notice settles");
  // Also verify cold-reconnect surface projects bounded openMessages & excludes webui-qualification fixtures!
  workSessions.create({
    workspaceSessionId: "ws-notice-1",
    submittedBy: "webui-qualification",
    title: "Disposable qualification fixture",
  });
  const surface = workSessions.getWorkspaceSessionSurface("ws-notice-1", 50, "all");
  assert.ok(surface.every((s) => s.submittedBy !== "webui-qualification"), "qualification fixtures must be excluded from normal session surface");
  const noticeEntry = surface.find((s) => s.sessionId === wsNotice.id);
  assert.ok(noticeEntry?.openMessages?.some((m) => m.messageId === postedFollowUp.id),
    "workspace session surface must include bounded openMessages for cold-reconnect Decision Center");
  jobStore.close();

  // ── 12. Shared JS/TS canonicalizer hash parity + WEBUI_AUTOMATION_TOOL_NAMES includes acknowledge_human_approval_notice ──
  const sharedExecModPath = "../scripts/lib/execution-identity.mjs";
  const { canonicalizeExecutionIdentity: sharedCanonicalize } = await import(sharedExecModPath) as {
    canonicalizeExecutionIdentity: typeof canonicalizeExecutionIdentity;
  };
  const hermesSnake = {
    agent_id: agentB.id,
    runtime_instance_id: "inst-parity-1",
    adapter: "hermes-native",
    provider: "nvidia",
    model: "nvidia/nemotron-3-ultra-550b-a55b",
    runtime_generation: "rt-parity-1",
    provider_config_sha256: "d".repeat(64),
  };
  assert.equal(
    sharedCanonicalize(hermesSnake, agentB.id)?.identitySha256,
    canonicalizeExecutionIdentity(hermesSnake, agentB.id)?.identitySha256,
    "Hermes adapter JS canonicalizer and server TS canonicalizer MUST produce identical SHA-256",
  );
  assert.ok(
    WEBUI_AUTOMATION_TOOL_NAMES.has("acknowledge_human_approval_notice"),
    "automated WebUI profile must expose non-authoritative acknowledge_human_approval_notice",
  );

  // ── 13. Centralized v2 worker-token live attempt & executionIdentitySha256 validation ──
  const canonicalB = canonicalizeExecutionIdentity(hermesSnake, agentB.id)!;
  const v2Run = agentRegistry.createRun({
    agentName: "hermes-agent",
    agentId: agentB.id,
    workspaceSessionId: "ws-notice-1",
    workSessionId: wsNotice.id,
    status: "running",
    attemptNumber: 2,
  });
  agentRegistry.beginDispatchAttempt({ key: "disp-v2-1", runId: v2Run.runId, agentId: agentA.id, attemptNumber: 1 });
  agentRegistry.updateDispatchAttempt("disp-v2-1", { status: "accepted", remoteRunId: "rem-v2-1" });
  agentRegistry.beginDispatchAttempt({ key: "disp-v2-2", runId: v2Run.runId, agentId: agentB.id, attemptNumber: 2 });
  agentRegistry.updateDispatchAttempt("disp-v2-2", {
    status: "accepted",
    remoteRunId: "rem-v2-2",
    executionIdentityJson: canonicalB.identityJson,
    executionIdentitySha256: canonicalB.identitySha256,
    executionIdentitySource: "peer_acceptance",
  });
  const staleV2Claims = {
    tokenVersion: 2 as const,
    role: "worker" as const,
    workSessionId: wsNotice.id,
    workspaceSessionId: "ws-notice-1",
    runId: v2Run.runId,
    attemptNumber: 1,
    agentId: agentA.id,
    dispatchIdempotencyKey: "disp-v2-1",
    exp: Date.now() + TOKEN_TTL_MS,
  };
  assert.equal(validateLiveWorkerAttemptClaims(staleV2Claims, { workSessions, agentRegistry }), false,
    "stale attempt-1 v2 worker token must fail closed");
  const badHashV2Claims = {
    tokenVersion: 2 as const,
    role: "worker" as const,
    workSessionId: wsNotice.id,
    workspaceSessionId: "ws-notice-1",
    runId: v2Run.runId,
    attemptNumber: 2,
    agentId: agentB.id,
    dispatchIdempotencyKey: "disp-v2-2",
    executionIdentitySha256: "0".repeat(64),
    exp: Date.now() + TOKEN_TTL_MS,
  };
  assert.equal(validateLiveWorkerAttemptClaims(badHashV2Claims, { workSessions, agentRegistry }), false,
    "v2 worker token with mismatched executionIdentitySha256 must fail closed");
  const currentV2Claims = {
    ...badHashV2Claims,
    executionIdentitySha256: canonicalB.identitySha256,
  };
  assert.equal(validateLiveWorkerAttemptClaims(currentV2Claims, { workSessions, agentRegistry }), true,
    "current attempt-2 v2 worker token with matching executionIdentitySha256 must pass");
  assert.ok(signWorkerToken(currentV2Claims, AGENT_SECRET).length > 20);

  // ── 14. Actually invoke qualify_webui_turn_protocol for all 3 protocols against live server ──
  const qualClient = new Client({ name: "qual-exec-probe", version: "1.0.0" });
  const qualTransport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { "x-kontrol-reviewer-token": REVIEWER_SECRET } },
  });
  await qualClient.connect(qualTransport);
  try {
    const opened = await qualClient.callTool({ name: "open_workspace", arguments: { path: workspaceRoot } });
    const liveWsId = String((opened as { structuredContent?: { workspaceId?: string } }).structuredContent?.workspaceId ?? "");
    assert.ok(liveWsId, "open_workspace must return workspaceId");
    // Seed an authenticated browser profile directly in the live server's SQLite DB.
    const liveDb = openDatabase(stateDir);
    try {
      liveDb.db.insert(reviewBrowserProfiles).values({
        id: "prof-qual-live",
        ownerPrincipalId: "reviewer",
        authState: "authenticated",
        authRevision: 1,
        generation: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      }).run();
    } finally {
      liveDb.close();
    }
    for (const proto of [
      "kontrol.webui-agent-message.v1",
      "kontrol.review-browser-prompt.v1",
      "kontrol.webui-supervisor-decision.v1",
    ] as const) {
      // Keep the fixture profile marked authenticated across iterations (no real
      // Chrome daemon runs inside this unit test).
      const resetDb = openDatabase(stateDir);
      try {
        resetDb.sqlite.prepare("update review_browser_profiles set auth_state = 'authenticated', status = 'ready' where id = 'prof-qual-live'").run();
      } finally {
        resetDb.close();
      }
      // Background settler transitions the newly queued message to its exact
      // production settled state AND persists the matching immutable
      // `delivery_settlement_commits` provenance row (Section 8).
      const targetStatus = proto === "kontrol.review-browser-prompt.v1" ? "feedback_committed" : "settled";
      const settler = setInterval(() => {
        const sdb = openDatabase(stateDir);
        try {
          const queuedRows = sdb.sqlite.prepare(`
            select m.id as messageId, m.handoff_id as handoffId, t.route_id as routeId, t.route_epoch as routeEpoch, t.work_session_id as workSessionId
              from review_thread_messages m
              join review_threads t on t.id = m.thread_id
             where m.status not in ('settled', 'feedback_committed')
          `).all() as Array<{ messageId: string; handoffId: string; routeId: string; routeEpoch: number; workSessionId: string }>;
          for (const row of queuedRows) {
            sdb.sqlite.prepare(`
              insert or ignore into delivery_settlement_commits (
                delivery_id, protocol, authority_kind, principal_id, connector_identity,
                provider, settlement_mode, normalized_request_sha256, resource_id,
                work_session_id, route_id, route_epoch, outcome_id, result_json, committed_at
              ) values (?, ?, 'delivery_scoped_client', 'test-reviewer', 'test-connector', 'chatgpt', 'delivery_scoped_client', ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              `deliv_${row.messageId}`,
              proto,
              "a".repeat(64),
              row.handoffId,
              row.workSessionId,
              row.routeId,
              row.routeEpoch,
              `outcome_${row.messageId}`,
              JSON.stringify({ ok: true }),
              new Date().toISOString(),
            );
            sdb.sqlite.prepare("update review_thread_messages set status = ?, revision = revision + 1 where id = ? and status not in ('settled', 'feedback_committed')")
              .run(targetStatus, row.messageId);
          }
        } finally {
          sdb.close();
        }
      }, 100);
      try {
        const res = await qualClient.callTool({
          name: "qualify_webui_turn_protocol",
          arguments: {
            workspaceId: liveWsId,
            protocol: proto,
            profileId: "prof-qual-live",
            timeoutMs: 5_000,
          },
        });
        assert.ok(!(res as { isError?: boolean }).isError, `qualify_webui_turn_protocol(${proto}) must succeed: ${JSON.stringify(res)}`);
        const sc = (res as { structuredContent?: { settled?: boolean } }).structuredContent;
        assert.equal(sc?.settled, true, `qualify_webui_turn_protocol(${proto}) must report settled=true`);
      } finally {
        clearInterval(settler);
      }
    }
    // Verify none of the 3 disposable qualification fixtures leaked into get_workspace_session_surface!
    const surfRes = await qualClient.callTool({
      name: "get_workspace_session_surface",
      arguments: { workspaceId: liveWsId, filter: "all" },
    });
    const surfSessions = ((surfRes as { structuredContent?: { sessions?: Array<{ submittedBy?: string }> } }).structuredContent?.sessions) ?? [];
    assert.ok(surfSessions.every((s) => s.submittedBy !== "webui-qualification"),
      "qualify_webui_turn_protocol fixtures must NEVER appear in normal workspace session surface");
  } finally {
    await qualClient.close();
  }
} finally {
  if (prevBuildId === undefined) delete process.env.KONTROL_BUILD_ID;
  else process.env.KONTROL_BUILD_ID = prevBuildId;
  // Stop the server (which stopAndDrains the reviewer turn dispatcher) BEFORE
  // closing the shared stores: an in-flight dispatch exception handler must
  // never observe a closed database.
  await running.close();
  agentBServer.closeAllConnections();
  await new Promise<void>((resolve) => agentBServer.close(() => resolve()));
  agentRegistry.close();
  eventStore.close();
  db.close();
  httpServer.closeAllConnections();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    if (process.platform !== "win32" || (err as NodeJS.ErrnoException)?.code !== "EBUSY") throw err;
  }
}

console.log("exact-identity-routing.test.ts: all assertions passed");
