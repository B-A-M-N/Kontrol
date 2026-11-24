/**
 * Section 5 acceptance tests: Stateless modern MCP review-thread activation,
 * capability-bound delivery, reattachment, and isolation.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { createServer } from "../server.js";
import { loadConfig } from "../config.js";
import { createReviewRouteStore } from "../review-handoff/route-store.js";
import { createReviewThreadStore } from "./thread-store.js";
import { ReviewerContextStore } from "../mcp/context-authority.js";
import { reviewThreadMessages } from "../db/schema.js";
import { TOOL_CATALOG_ACK_METHOD, fingerprintToolCatalog } from "../mcp/tool-catalog-handshake.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-stateless-rt-root-"));
const stateDir = mkdtempSync(join(tmpdir(), "kontrol-stateless-rt-state-"));
const worktreeRoot = mkdtempSync(join(tmpdir(), "kontrol-stateless-rt-wt-"));
const configDir = mkdtempSync(join(tmpdir(), "kontrol-stateless-rt-cfg-"));
const reviewerSecret = "stateless-rt-reviewer-secret";

function makeConfig() {
  return loadConfig({
    KONTROL_CONFIG_DIR: configDir,
    KONTROL_ALLOWED_ROOTS: root,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_WORKTREE_ROOT: worktreeRoot,
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_TUNNEL_REVIEWER_SECRET: reviewerSecret,
    KONTROL_ACP_ENABLED: "true",
    KONTROL_ACP_AGENT_SECRET: "agent-secret-012345678901234567890123",
    KONTROL_ACP_REVIEWER_SECRET: "reviewer-secret-012345678901234567890123",
    KONTROL_ACP_ADAPTER_SECRET: "adapter-secret-012345678901234567890123",
    KONTROL_TOOL_MODE: "full",
    KONTROL_POLICY_MODE: "allow",
    KONTROL_LOG_LEVEL: "error",
    KONTROL_LOG_REQUESTS: "0",
  });
}

let rpcId = 0;
const modernEnvelope = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "stateless-rt-client", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "kontrol.dev/tool-catalog-ack-v1": { contractVersion: 1 } } },
};

async function modernCall(
  url: string,
  name: string,
  args: Record<string, unknown>,
  opts: { token?: string; conversationId?: string } = {},
) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
      "x-kontrol-tunnel-reviewer": reviewerSecret,
      ...(opts.token ? { "x-kontrol-reviewer-context": opts.token } : {}),
      ...(opts.conversationId ? { "x-kontrol-conversation-id": opts.conversationId } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcId,
      method: "tools/call",
      params: { name, arguments: args, _meta: modernEnvelope },
    }),
  });
  return { status: res.status, payload: await res.json() as any };
}

try {
  // Start server #1 first so it claims stateDir cleanly
  const running1 = createServer(makeConfig());
  const http1 = running1.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => http1.once("listening", resolve));
  const addr1 = http1.address();
  assert.ok(addr1 && typeof addr1 === "object");
  const url1 = `http://127.0.0.1:${addr1.port}/mcp`;

  // Seed DB
  const seedDb = openDatabase(stateDir);
  seedDb.sqlite.prepare(
    "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values ('ws-rt', ?, 'active', 'checkout', 'false', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
  ).run(root);
  seedDb.sqlite.prepare(
    "insert into work_sessions (id, workspace_session_id, submitted_by, status, created_at, updated_at) values ('wsess-rt', 'ws-rt', 'worker', 'in_progress', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
  ).run();
  seedDb.sqlite.prepare(
    "insert into work_sessions (id, workspace_session_id, submitted_by, status, created_at, updated_at) values ('wsess-rt-other', 'ws-rt', 'worker', 'in_progress', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
  ).run();

  const routes = createReviewRouteStore(seedDb);
  const threads = createReviewThreadStore(seedDb);
  const route = routes.configure({
    workSessionId: "wsess-rt",
    ownerPrincipalId: "tunnel-reviewer",
    ownerContextId: "v2:principal:tunnel-reviewer|ctx:owner",
    enabled: true,
    mode: "isolated_review",
    maxReviewRounds: 3,
  });
  // Expired activation grant (created before act1 so act1 remains active)
  const expiredAct = threads.createActivation({
    routeId: route.id,
    ownerPrincipalId: "tunnel-reviewer",
    reviewerPrincipalId: "tunnel-reviewer",
  });
  seedDb.sqlite.prepare("update review_thread_activations set expires_at = '2020-01-01T00:00:00Z' where activation_secret_sha256 = ?")
    .run(createHash("sha256").update(expiredAct.activationSecret).digest("hex"));

  const act1 = threads.createActivation({
    routeId: route.id,
    ownerPrincipalId: "tunnel-reviewer",
    reviewerPrincipalId: "tunnel-reviewer",
  });

  // Second thread for cross-thread rejection test
  const routeOther = routes.configure({
    workSessionId: "wsess-rt-other",
    ownerPrincipalId: "tunnel-reviewer",
    ownerContextId: "v2:principal:tunnel-reviewer|ctx:owner",
    enabled: true,
    mode: "isolated_review",
    maxReviewRounds: 3,
  });
  const actOther = threads.createActivation({
    routeId: routeOther.id,
    ownerPrincipalId: "tunnel-reviewer",
    reviewerPrincipalId: "tunnel-reviewer",
  });
  threads.activate({
    activationSecret: actOther.activationSecret,
    principalId: "tunnel-reviewer",
    contextId: "v2:principal:tunnel-reviewer|ctx:other",
  });
  const handoffOther = routes.createHandoff({
    routeId: routeOther.id,
    workSessionId: "wsess-rt-other",
    submissionId: "sub-rt-other",
    reviewEpoch: 1,
    snapshotKind: "git",
    snapshotRef: "ref-rt-other",
    diffSha256: "b".repeat(64),
    roundNumber: 1,
  });
  const shaOther = (seedDb.sqlite.prepare("select payload_sha256 from review_thread_messages where handoff_id = ?").get(handoffOther.id) as { payload_sha256: string }).payload_sha256;

  seedDb.close();

  let contextToken1: string;
  let contextToken2: string;
  let handoff2Id: string;
  try {
    // 5. Reject expired activation grant
    const expiredRes = await modernCall(url1, "activate_review_thread", {
      activationSecret: expiredAct.activationSecret,
    });
    assert.equal(expiredRes.payload?.result?.isError, true, `expired activation grant must fail: ${JSON.stringify(expiredRes.payload)}`);

    // 1. Activate a review thread over modern stateless MCP
    const actRes = await modernCall(url1, "activate_review_thread", {
      activationSecret: act1.activationSecret,
      hostKind: "chatgpt",
      hostConversationId: "conv-1",
    }, { conversationId: "conv-1" });
    assert.notEqual(actRes.payload?.result?.isError, true, JSON.stringify(actRes.payload));
    contextToken1 = actRes.payload?.result?.structuredContent?.reviewThreadContextToken;
    assert.equal(typeof contextToken1, "string", "stateless activation must issue reviewThreadContextToken");

    // Create handoff now that the current-epoch interactive thread is active.
    const { handoff, sha1 } = (() => {
      const db1 = openDatabase(stateDir);
      const r1 = createReviewRouteStore(db1);
      const h1 = r1.createHandoff({
        routeId: route.id,
        workSessionId: "wsess-rt",
        submissionId: "sub-rt-1",
        reviewEpoch: 1,
        snapshotKind: "git",
        snapshotRef: "ref-rt-1",
        diffSha256: "a".repeat(64),
        roundNumber: 1,
      });
      const sha = (db1.sqlite.prepare("select payload_sha256 from review_thread_messages where handoff_id = ?").get(h1.id) as { payload_sha256: string }).payload_sha256;
      db1.close();
      return { handoff: h1, sha1: sha };
    })();

    // 4. Reject copied conversation identifiers (no x-kontrol-reviewer-context)
    const copiedConvClaim = await modernCall(url1, "claim_review_thread_deliveries", {}, { conversationId: "conv-1" });
    assert.equal(copiedConvClaim.payload?.result?.isError, true, "copied conversation header without capability must fail");

    // 2. Claim and acknowledge message using issued capability
    const claim1 = await modernCall(url1, "claim_review_thread_deliveries", {
      routeId: route.id,
      routeEpoch: 1,
    }, { token: contextToken1 });
    assert.notEqual(claim1.payload?.result?.isError, true, JSON.stringify(claim1.payload));
    const msgs = claim1.payload?.result?.structuredContent?.messages ?? [];
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].handoffId, handoff.id);

    // 7. Reject cross-thread delivery claim/ack using contextToken1 against actOther.threadId
    const crossThreadAck = await modernCall(url1, "acknowledge_review_thread_delivery", {
      threadId: actOther.threadId,
      handoffId: handoffOther.id,
      payloadSha256: shaOther,
      outcome: "accepted",
    }, { token: contextToken1 });
    assert.equal(crossThreadAck.payload?.result?.isError, true, "cross-thread ack must fail");

    // 6. Reject stale route epoch
    const staleEpochClaim = await modernCall(url1, "claim_review_thread_deliveries", {
      routeId: route.id,
      routeEpoch: 99,
    }, { token: contextToken1 });
    assert.equal((staleEpochClaim.payload?.result?.structuredContent?.messages ?? []).length, 0, "stale epoch must return 0 messages");

    const ack1 = await modernCall(url1, "acknowledge_review_thread_delivery", {
      threadId: act1.threadId,
      handoffId: handoff.id,
      payloadSha256: sha1,
      outcome: "accepted",
    }, { token: contextToken1 });
    assert.notEqual(ack1.payload?.result?.isError, true, JSON.stringify(ack1.payload));

    // Queue a second message and reattach on a fresh context, then verify across restart!
    const handoff2 = (() => {
      const db2 = openDatabase(stateDir);
      const r2 = createReviewRouteStore(db2);
      const h2 = r2.createHandoff({
        routeId: route.id,
        workSessionId: "wsess-rt",
        submissionId: "sub-rt-2",
        reviewEpoch: 1,
        snapshotKind: "git",
        snapshotRef: "ref-rt-2",
        diffSha256: "c".repeat(64),
        roundNumber: 2,
      });
      const reattachGrant = createReviewThreadStore(db2).createActivation({
        routeId: route.id,
        ownerPrincipalId: "tunnel-reviewer",
        reviewerPrincipalId: "tunnel-reviewer",
      });
      db2.close();
      return { h2, reattachGrant };
    })();

    // 3. Disconnect and reattach using authorized grant
    const reattachRes = await modernCall(url1, "reattach_review_thread", {
      activationSecret: handoff2.reattachGrant.activationSecret,
      hostKind: "chatgpt",
    });
    assert.notEqual(reattachRes.payload?.result?.isError, true, JSON.stringify(reattachRes.payload));
    contextToken2 = reattachRes.payload?.result?.structuredContent?.reviewThreadContextToken;
    assert.equal(typeof contextToken2, "string");
    assert.notEqual(contextToken2, contextToken1);
    handoff2Id = handoff2.h2.id;
  } finally {
    await running1.drain();
    await new Promise<void>((resolve) => http1.close(() => resolve()));
  }

  // 8. Restart server #2 and verify pending message is preserved and claimable with contextToken2
  const running2 = createServer(makeConfig());
  const http2 = running2.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => http2.once("listening", resolve));
  const addr2 = http2.address();
  assert.ok(addr2 && typeof addr2 === "object");
  const url2 = `http://127.0.0.1:${addr2.port}/mcp`;
  try {
    const claimAfterRestart = await modernCall(url2, "claim_review_thread_deliveries", {
      routeId: route.id,
      routeEpoch: 1,
    }, { token: contextToken2! });
    assert.notEqual(claimAfterRestart.payload?.result?.isError, true, JSON.stringify(claimAfterRestart.payload));
    const msgs = claimAfterRestart.payload?.result?.structuredContent?.messages ?? [];
    assert.ok(msgs.some((m: any) => m.handoffId === handoff2Id), "pending message must survive restart and be claimable with reattached capability");

    // Old token1 can no longer claim messages after reattach
    const oldTokenClaim = await modernCall(url2, "claim_review_thread_deliveries", {
      routeId: route.id,
      routeEpoch: 1,
    }, { token: contextToken1! });
    assert.equal((oldTokenClaim.payload?.result?.structuredContent?.messages ?? []).length, 0);
  } finally {
    await running2.drain();
    await new Promise<void>((resolve) => http2.close(() => resolve()));
  }

  console.log("stateless-review-thread.test.ts: all assertions passed");
} finally {
  rmSync(root, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(worktreeRoot, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
}
