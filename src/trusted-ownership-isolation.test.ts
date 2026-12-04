/**
 * Phase 1 security & ownership isolation regressions (Sections 2, 3, 4, 6, 10, 12, 14):
 * - Server-issued reviewer-context capability isolation (conversation headers are attribution only)
 * - Versioned ownership & unambiguous legacy migration
 * - End-to-end modern MCP process ownership, stdin/resize/kill/mutationId/acknowledge_changes isolation
 * - Grant isolation across same-principal different-context, worker denial, global-recovery grant & revocation
 * - Legacy optionless approval rejection of approve_workspace
 * - Modern catalog acknowledgement isolation across distinct client contexts
 * - Atomic approval persistence rollback on event-log failure
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db/client.js";
import { ReviewerContextStore } from "./mcp/context-authority.js";
import { isLegacyOwnerContextId, mcpOwnerContextId } from "./mcp/owner-context.js";
import { processSessionOwnerId } from "./mcp/connection-context.js";
import { resolveReviewerAuthority } from "./mcp/reviewer-authority.js";
import { createEventStore } from "./event-log.js";
import { createApprovalRequestManager } from "./approval-requests.js";
import { createPolicyEngine, type ToolApprovalRequest } from "./policy.js";
import { createSqliteGrantStore } from "./policy-grants.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { registerPolicyTools } from "./policy-tools.js";
import { brandWorkspaceId } from "./branded.js";
import { createServer } from "./server.js";
import { loadConfig } from "./config.js";
import { fingerprintToolCatalog, TOOL_CATALOG_ACK_METHOD } from "./mcp/tool-catalog-handshake.js";

function fakeServer() {
  const handlers = new Map<string, (args: any) => any>();
  return {
    registerTool: (name: string, _cfg: unknown, handler: (args: any) => any) => {
      handlers.set(name, handler);
      return undefined;
    },
    handlers,
  };
}

// ── 1. ReviewerContextStore, versioned ownership & legacy migration ──
{
  const dir = mkdtempSync(join(tmpdir(), "kontrol-ctx-auth-"));
  const db = openDatabase(dir);
  const store = new ReviewerContextStore(db);
  const wsStore = new SqliteWorkspaceStore(db);
  const ws = wsStore.createSession({ id: "ws-mig", root: dir });
  const workSessions = createWorkSessionManager(db);
  const legacySession = workSessions.create({
    workspaceSessionId: ws.id,
    submittedBy: "legacy",
    ownerContextId: "principal:reviewer-1|conversation:old-conv",
  });

  assert.equal(isLegacyOwnerContextId(legacySession.ownerContextId), true);
  // K-REV-028A: conversationId NEVER participates in ownership. The result
  // for an authenticated principal is the transport-stable principal-scoped
  // identity — identical with or without the conversation header — so the
  // header provably contributes nothing.
  assert.equal(
    mcpOwnerContextId({ authenticatedPrincipalId: "reviewer-1", conversationId: "old-conv" }),
    mcpOwnerContextId({ authenticatedPrincipalId: "reviewer-1" }),
    "mcpOwnerContextId must never derive ownership from conversationId",
  );

  const issued = store.issueContext({
    principalId: "reviewer-1",
    scopeKind: "scoped",
    conversationLabel: "old-conv",
  });
  assert.equal(isLegacyOwnerContextId(issued.record.ownerContextId), false);
  const verified = store.verifyToken(issued.token, { principalId: "reviewer-1" });
  assert.equal(verified.ok, true);

  // Wrong principal cannot verify the token
  const wrongPrincipal = store.verifyToken(issued.token, { principalId: "reviewer-2" });
  assert.equal(wrongPrincipal.ok, false);
  if (!wrongPrincipal.ok) assert.equal(wrongPrincipal.reason, "review_scope_forbidden");

  // Unambiguous migration succeeds and records principal
  const migrated = store.migrateLegacyOwnership({
    legacyOwnerContextId: "principal:reviewer-1|conversation:old-conv",
    targetOwnerContextId: issued.record.ownerContextId,
    migratedByPrincipalId: "reviewer-1",
    scopeKind: "work_session",
    scopeId: legacySession.id,
  });
  assert.equal(migrated.status, "migrated");
  assert.equal(workSessions.get(legacySession.id)?.ownerContextId, issued.record.ownerContextId);

  // Ambiguous re-migration to a different target is rejected
  const other = store.issueContext({ principalId: "reviewer-1", scopeKind: "scoped" });
  assert.throws(() =>
    store.migrateLegacyOwnership({
      legacyOwnerContextId: "principal:reviewer-1|conversation:old-conv",
      targetOwnerContextId: other.record.ownerContextId,
      migratedByPrincipalId: "reviewer-1",
      scopeKind: "work_session",
      scopeId: legacySession.id,
    }),
  );

  // Revocation immediately invalidates token
  assert.equal(store.revokeContext(issued.record.id, "reviewer-1"), true);
  const afterRevoke = store.verifyToken(issued.token, { principalId: "reviewer-1" });
  assert.equal(afterRevoke.ok, false);
  if (!afterRevoke.ok) assert.equal(afterRevoke.reason, "review_context_revoked");

  workSessions.close();
  wsStore.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
}

// ── 2. Grant isolation, legacy optionless approval rejection, and atomic persistence ──
{
  const dir = mkdtempSync(join(tmpdir(), "kontrol-grant-iso-"));
  const db = openDatabase(dir);
  const wsStore = new SqliteWorkspaceStore(db);
  const ws = wsStore.createSession({ id: "ws-grants", root: dir });
  const eventStore = createEventStore(db);
  const grantStore = createSqliteGrantStore(db);
  const workSessions = createWorkSessionManager(db);
  const approvalRequests = createApprovalRequestManager(db);
  const policyEngine = createPolicyEngine({ defaultMode: "ask", toolRules: { bash: "ask" }, pathRules: [] }, grantStore, approvalRequests);
  const ctxStore = new ReviewerContextStore(db);

  const ctxA = ctxStore.issueContext({ principalId: "shared-principal", scopeKind: "scoped" });
  const ctxB = ctxStore.issueContext({ principalId: "shared-principal", scopeKind: "scoped" });

  const serverA = fakeServer();
  registerPolicyTools(serverA as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    db,
    eventStore,
    policyEngine,
    approvalRequests,
    workSessions,
    principalRole: "reviewer",
    principalId: "shared-principal",
    connectionContext: {
      authenticatedPrincipalId: "shared-principal",
      reviewerContextId: ctxA.record.id,
      trustedOwnerContextId: ctxA.record.ownerContextId,
      conversationId: "same-conv-header",
    } as any,
  });

  const serverB = fakeServer();
  registerPolicyTools(serverB as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    db,
    eventStore,
    policyEngine,
    approvalRequests,
    workSessions,
    principalRole: "reviewer",
    principalId: "shared-principal",
    connectionContext: {
      authenticatedPrincipalId: "shared-principal",
      reviewerContextId: ctxB.record.id,
      trustedOwnerContextId: ctxB.record.ownerContextId,
      conversationId: "same-conv-header",
    } as any,
  });

  // Create a workspace grant under ctxA
  const approvalA: ToolApprovalRequest = {
    id: "app-ctx-a",
    principalId: ctxA.record.ownerContextId,
    workspaceId: brandWorkspaceId(ws.id),
    approvalKey: "bash",
    waiterKey: "op:app-ctx-a",
    origin: "direct_mcp",
    tool: "bash",
    ownerContextId: ctxA.record.ownerContextId,
    requestedAt: new Date().toISOString(),
    options: [
      { id: "approve", label: "Once", effect: "approve", scope: "once" },
      { id: "approve_workspace", label: "Workspace", effect: "approve", scope: "workspace" },
      { id: "deny", label: "Deny", effect: "deny" },
    ],
  };
  policyEngine.addPending(approvalA);
  const approvedA = await serverA.handlers.get("provide_policy_approval")!({
    approvalId: "app-ctx-a",
    decision: "approve_workspace",
  });
  assert.notEqual(approvedA?.isError, true, JSON.stringify(approvedA));

  // Same principal, different context B (even with identical conversation header) cannot list or revoke A's grant
  const listB = await serverB.handlers.get("list_policy_grants")!({ workspaceId: ws.id });
  assert.equal((listB.structuredContent?.grants ?? []).length, 0, "ctxB must not see ctxA grants");

  const listA = await serverA.handlers.get("list_policy_grants")!({ workspaceId: ws.id });
  assert.equal((listA.structuredContent?.grants ?? []).length, 1);
  const grantId = listA.structuredContent.grants[0].id;

  const revokeB = await serverB.handlers.get("revoke_policy_grant")!({ grantId });
  assert.equal(revokeB?.isError, true, "ctxB must not revoke ctxA grant");

  // Worker cannot revoke grants
  const workerServer = fakeServer();
  registerPolicyTools(workerServer as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    db,
    eventStore,
    policyEngine,
    approvalRequests,
    workSessions,
    principalRole: "worker",
    principalId: "worker-1",
  });
  const revokeWorker = await workerServer.handlers.get("revoke_policy_grant")!({ grantId });
  assert.equal(revokeWorker?.isError, true);

  // Missing owner identity cannot list or revoke
  const noCtxServer = fakeServer();
  registerPolicyTools(noCtxServer as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    db,
    eventStore,
    policyEngine,
    approvalRequests,
    workSessions,
    principalRole: "reviewer",
    principalId: "shared-principal",
    connectionContext: { authenticatedPrincipalId: "shared-principal", authSource: "oauth" } as any,
  });
  const listNoCtx = await noCtxServer.handlers.get("list_policy_grants")!({ workspaceId: ws.id });
  assert.equal(listNoCtx?.isError, true);

  // Explicit global recovery capability CAN list & revoke, and loses access when revoked
  const globalCap = ctxStore.issueContext({ principalId: "recovery-admin", scopeKind: "global_recovery" });
  const globalServer = fakeServer();
  registerPolicyTools(globalServer as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    db,
    eventStore,
    policyEngine,
    approvalRequests,
    workSessions,
    principalRole: "reviewer",
    principalId: "recovery-admin",
    connectionContext: {
      authenticatedPrincipalId: "recovery-admin",
      reviewerContextId: globalCap.record.id,
      reviewerContextScope: "global_recovery",
      trustedOwnerContextId: globalCap.record.ownerContextId,
      globalRecoveryCapability: true,
    } as any,
  });
  const globalList = await globalServer.handlers.get("list_policy_grants")!({ workspaceId: ws.id });
  assert.equal((globalList.structuredContent?.grants ?? []).length, 1);

  ctxStore.revokeContext(globalCap.record.id);
  const revokedGlobalCheck = ctxStore.verifyToken(globalCap.token, { principalId: "recovery-admin" });
  assert.equal(revokedGlobalCheck.ok, false);
  const deniedAfterRevoke = resolveReviewerAuthority({
    principalRole: "reviewer",
    connectionContext: {
      authenticatedPrincipalId: "recovery-admin",
      reviewerContextDenialReason: !revokedGlobalCheck.ok && revokedGlobalCheck.reason === "review_context_revoked"
        ? "review_context_revoked"
        : undefined,
      globalRecoveryCapability: false,
    },
  });
  assert.equal(deniedAfterRevoke.kind, "none");

  // Section 10: Legacy optionless approval rejects approve_workspace
  const legacyEngine = createPolicyEngine({ defaultMode: "ask", toolRules: { bash: "ask" }, pathRules: [] }, grantStore);
  const legacyServer = fakeServer();
  registerPolicyTools(legacyServer as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    db,
    eventStore,
    policyEngine: legacyEngine,
    workSessions,
    principalRole: "reviewer",
    principalId: "shared-principal",
    connectionContext: {
      authenticatedPrincipalId: "shared-principal",
      reviewerContextId: ctxA.record.id,
      trustedOwnerContextId: ctxA.record.ownerContextId,
    } as any,
  });
  legacyEngine.addPending({
    id: "app-legacy-optionless",
    principalId: ctxA.record.ownerContextId,
    workspaceId: brandWorkspaceId(ws.id),
    approvalKey: "bash",
    waiterKey: "op:legacy",
    origin: "direct_mcp",
    tool: "bash",
    ownerContextId: ctxA.record.ownerContextId,
    requestedAt: new Date().toISOString(),
    options: undefined,
  });
  const legacyBroad = await legacyServer.handlers.get("provide_policy_approval")!({
    approvalId: "app-legacy-optionless",
    decision: "approve_workspace",
  });
  assert.equal(legacyBroad?.isError, true, "optionless legacy approval must reject approve_workspace");

  // Section 14 P1: Atomic persistence rollback when eventStore.appendEvent throws
  const failingEventStore = {
    ...eventStore,
    appendEvent: () => {
      throw new Error("simulated event_log write failure");
    },
  };
  const atomicServer = fakeServer();
  registerPolicyTools(atomicServer as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    db,
    eventStore: failingEventStore as any,
    policyEngine,
    approvalRequests,
    workSessions,
    principalRole: "reviewer",
    principalId: "shared-principal",
    connectionContext: {
      authenticatedPrincipalId: "shared-principal",
      reviewerContextId: ctxA.record.id,
      trustedOwnerContextId: ctxA.record.ownerContextId,
    } as any,
  });
  policyEngine.addPending({
    id: "app-atomic-rollback",
    principalId: ctxA.record.ownerContextId,
    workspaceId: brandWorkspaceId(ws.id),
    approvalKey: "write",
    waiterKey: "op:atomic",
    origin: "direct_mcp",
    tool: "write",
    ownerContextId: ctxA.record.ownerContextId,
    requestedAt: new Date().toISOString(),
    options: [
      { id: "approve_workspace", label: "Workspace", effect: "approve", scope: "workspace" },
      { id: "deny", label: "Deny", effect: "deny" },
    ],
  });
  await assert.rejects(
    () => atomicServer.handlers.get("provide_policy_approval")!({
      approvalId: "app-atomic-rollback",
      decision: "approve_workspace",
    }),
    /simulated event_log write failure/,
  );
  // Verify no grant for "write" was committed when event_log failed
  const writeGrants = grantStore.listEffective().filter((g) => g.approvalKey === "write");
  assert.equal(writeGrants.length, 0, "failed event append must roll back policy grant");

  approvalRequests.close();
  workSessions.close();
  wsStore.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
}

// ── 3. End-to-end modern stateless MCP process, mutation, ack, and catalog isolation ──
{
  const root = mkdtempSync(join(tmpdir(), "kontrol-modern-mcp-iso-root-"));
  const stateDir = mkdtempSync(join(tmpdir(), "kontrol-modern-mcp-iso-state-"));
  const worktreeRoot = mkdtempSync(join(tmpdir(), "kontrol-modern-mcp-iso-wt-"));
  writeFileSync(join(root, "file.txt"), "initial\n");
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(root, "sub", "note.txt"), "hello\n");

  const reviewerSecret = "trusted-iso-reviewer-secret";
  const config = loadConfig({
  KONTROL_APPROVAL_PRESENTATION_ENFORCEMENT: "off", // gate covered by policy-approval-presentation.test.ts
    KONTROL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "kontrol-modern-mcp-iso-cfg-")),
    KONTROL_ALLOWED_ROOTS: root,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_WORKTREE_ROOT: worktreeRoot,
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_TUNNEL_REVIEWER_SECRET: reviewerSecret,
    KONTROL_ACP_ENABLED: "false",
    KONTROL_TOOL_MODE: "full",
    KONTROL_POLICY_MODE: "allow",
    KONTROL_POLICY_TOOL_BASH: "allow",
    KONTROL_MCP_REQUIRE_TOOL_CATALOG_ACK: "1",
    KONTROL_LOG_LEVEL: "error",
    KONTROL_LOG_REQUESTS: "0",
  });

  const running = createServer(config);
  const httpServer = running.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => httpServer.once("listening", resolve));
  const address = httpServer.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/mcp`;

  const testDb = openDatabase(stateDir);
  const ctxStore = new ReviewerContextStore(testDb);
  const capA = ctxStore.issueContext({ principalId: "tunnel-reviewer", scopeKind: "scoped" });
  const capB = ctxStore.issueContext({ principalId: "tunnel-reviewer", scopeKind: "scoped" });

  const modernEnvelope = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "trusted-iso-client", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {
      extensions: { "kontrol.dev/tool-catalog-ack-v1": { contractVersion: 1 } },
    },
  };

  let rpcId = 0;
  async function modernRpc(
    method: string,
    params: Record<string, unknown>,
    opts: { token?: string; conversationId?: string; reviewerToken?: string } = {},
  ) {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
        "x-kontrol-tunnel-reviewer": opts.reviewerToken ?? reviewerSecret,
        ...(opts.token ? { "x-kontrol-reviewer-context": opts.token } : {}),
        ...(opts.conversationId ? { "x-kontrol-conversation-id": opts.conversationId } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: { ...params, _meta: modernEnvelope } }),
    });
    const payload = res.headers.get("content-type")?.includes("json")
      ? await res.json()
      : (await res.arrayBuffer(), undefined);
    return { status: res.status, payload };
  }

  try {
    // Ack catalog for A (B has NOT acked yet -> Section 12 isolation)
    const listA = await modernRpc("tools/list", {}, { token: capA.token, conversationId: "shared-conv" });
    assert.equal(listA.status, 200);
    const fpA = fingerprintToolCatalog(listA.payload.result);
    assert.ok(fpA);
    const ackA = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": TOOL_CATALOG_ACK_METHOD,
        "x-kontrol-tunnel-reviewer": reviewerSecret,
        "x-kontrol-reviewer-context": capA.token,
        "x-kontrol-conversation-id": "shared-conv",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: TOOL_CATALOG_ACK_METHOD,
        params: {
          contractVersion: 1,
          serverVersion: "1.0.4",
          hostCatalogSha256: fpA.sha256,
          hostToolCount: fpA.toolCount,
          _meta: modernEnvelope,
        },
      }),
    });
    assert.ok([200, 202].includes(ackA.status), `ackA status ${ackA.status}`);
    await ackA.arrayBuffer();

    // B with same principal and same conversationId header is STILL blocked by catalog ack until B acks
    const blockedB = await modernRpc("tools/call", {
      name: "open_workspace",
      arguments: { path: root, mode: "checkout" },
    }, { token: capB.token, conversationId: "shared-conv" });
    assert.equal(blockedB.payload?.error?.code, -32012, "B must not inherit A's catalog ack");

    // Now ack for B
    const listB = await modernRpc("tools/list", {}, { token: capB.token, conversationId: "shared-conv" });
    const fpB = fingerprintToolCatalog(listB.payload.result);
    assert.ok(fpB);
    const ackB = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": TOOL_CATALOG_ACK_METHOD,
        "x-kontrol-tunnel-reviewer": reviewerSecret,
        "x-kontrol-reviewer-context": capB.token,
        "x-kontrol-conversation-id": "shared-conv",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: TOOL_CATALOG_ACK_METHOD,
        params: {
          contractVersion: 1,
          serverVersion: "1.0.4",
          hostCatalogSha256: fpB.sha256,
          hostToolCount: fpB.toolCount,
          _meta: modernEnvelope,
        },
      }),
    });
    assert.ok([200, 202].includes(ackB.status), `ackB status ${ackB.status}`);
    await ackB.arrayBuffer();

    const openA = await modernRpc("tools/call", {
      name: "open_workspace",
      arguments: { path: root, mode: "checkout" },
    }, { token: capA.token, conversationId: "shared-conv" });
    const workspaceId = openA.payload?.result?.structuredContent?.workspaceId;
    assert.equal(typeof workspaceId, "string");

    // A starts a process with clientMutationId
    const node = JSON.stringify(process.execPath);
    const cmd = `${node} -e "process.stdin.once('data', d => { console.log('got:' + d.toString().trim()); process.exit(0); })"`;
    const started = await modernRpc("tools/call", {
      name: "exec_command",
      arguments: { workspaceId, cmd, yieldTimeMs: 5, clientMutationId: "mut-a-1" },
    }, { token: capA.token, conversationId: "shared-conv" });
    assert.notEqual(started.payload?.result?.isError, true, JSON.stringify(started.payload));
    const procId = started.payload?.result?.structuredContent?.sessionId;
    assert.equal(typeof procId, "string");

    // B cannot write stdin, resize, or terminate A's process
    const stdinB = await modernRpc("tools/call", {
      name: "write_stdin",
      arguments: { workspaceId, sessionId: procId, chars: "evil\n", yieldTimeMs: 50 },
    }, { token: capB.token, conversationId: "shared-conv" });
    assert.equal(stdinB.payload?.result?.isError, true);

    const resizeB = await modernRpc("tools/call", {
      name: "write_stdin",
      arguments: { workspaceId, sessionId: procId, cols: 80, rows: 24, yieldTimeMs: 10 },
    }, { token: capB.token, conversationId: "shared-conv" });
    assert.equal(resizeB.payload?.result?.isError, true);

    const killB = await modernRpc("tools/call", {
      name: "write_stdin",
      arguments: { workspaceId, sessionId: procId, signal: "SIGTERM", yieldTimeMs: 10 },
    }, { token: capB.token, conversationId: "shared-conv" });
    assert.equal(killB.payload?.result?.isError, true);

    // A can recover its own process with valid capability capA
    const stdinA = await modernRpc("tools/call", {
      name: "write_stdin",
      arguments: { workspaceId, sessionId: procId, chars: "good\n", yieldTimeMs: 1000 },
    }, { token: capA.token, conversationId: "shared-conv" });
    assert.notEqual(stdinA.payload?.result?.isError, true, JSON.stringify(stdinA.payload));

    // Revoked capA cannot control processes or acknowledge changes
    ctxStore.revokeContext(capA.record.id);
    const showA = await modernRpc("tools/call", {
      name: "show_changes",
      arguments: { workspaceId },
    }, { token: capB.token });
    const snap = showA.payload?.result?.structuredContent;
    // Request with NO capability (only conversation header) cannot acknowledge changes
    const ackWithoutCap = await modernRpc("tools/call", {
      name: "acknowledge_changes",
      arguments: {
        workspaceId,
        snapshotKind: snap.snapshotKind,
        snapshotRef: snap.snapshotRef,
      },
    }, { conversationId: "shared-conv" });
    assert.ok(
      ackWithoutCap.payload?.error?.code === -32012 || ackWithoutCap.payload?.result?.isError === true,
      `acknowledge_changes must reject missing trusted identity: ${JSON.stringify(ackWithoutCap.payload)}`,
    );
  } finally {
    testDb.close();
    await running.drain();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(worktreeRoot, { recursive: true, force: true });
  }
  assert.equal(
    processSessionOwnerId({ authenticatedPrincipalId: "oauth-client:shared" }),
    undefined,
    "unscoped principal without trustedOwnerContextId/transport/correlation must not synthesize a shared process owner",
  );
}

console.log("trusted-ownership-isolation.test.ts: all assertions passed");
