/**
 * K-REV-028D: approval authority matrix over a real in-process HTTP MCP server.
 *
 * Run: tsx src/approval-continuity-authority.test.ts
 *
 * Invariants (directive matrix):
 *  - Approved exact operation, same transport: executes ONCE (durable
 *    side-effect marker file, not just an HTTP 200).
 *  - Fresh transport WITH the same stable client instance: executes once.
 *  - Fresh transport with a DIFFERENT client instance: denied, no side effect.
 *  - Modified command with a valid resume id: denied, no side effect.
 *  - Consumed token replay: explicitly denied, no second side effect.
 *  - Concurrent redemption attempts: at most one execution.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createServer } from "./server.js";
import { loadConfig } from "./config.js";

let nextId = 0;

interface RpcResult { payload?: any; response: Response; sessionId?: string }

async function rpc(url: string, method: string, params: Record<string, unknown>, opts: {
  sessionId?: string; reviewer?: boolean; clientInstance?: string; reviewerToken?: string;
} = {}): Promise<RpcResult> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(opts.sessionId ? { "mcp-session-id": opts.sessionId } : {}),
    ...(opts.reviewer && opts.reviewerToken ? { "x-kontrol-tunnel-reviewer": opts.reviewerToken } : {}),
    ...(opts.clientInstance ? { "x-kontrol-client-instance": opts.clientInstance } : {}),
  };
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
  });
  const text = await response.text();
  let payload: unknown;
  try {
    const dataLine = text.split(/\r?\n/).find((line) => line.startsWith("data:"));
    payload = JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
  } catch {
    payload = undefined;
  }
  return { response, payload: payload as any, sessionId: response.headers.get("mcp-session-id") ?? opts.sessionId };
}

async function main() {
  const stateDir = mkdtempSync(join(tmpdir(), "kontrol-028d-state-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "kontrol-028d-ws-"));
  const configDir = mkdtempSync(join(tmpdir(), "kontrol-028d-config-"));
  writeFileSync(join(workspaceRoot, "marker.txt"), "seed\n");
  const reviewerToken = `krev-028d-${createHash("sha256").update(String(process.pid)).digest("hex").slice(0, 32)}`;
  writeFileSync(join(configDir, "tunnel-reviewer.secret"), reviewerToken, { mode: 0o600 });

  const config = loadConfig({
    KONTROL_CONFIG_DIR: configDir,
    KONTROL_ALLOWED_ROOTS: workspaceRoot,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_ACP_ENABLED: "false",
    KONTROL_ACP_REVIEWER_SECRET: `${reviewerToken}-acprev`,
    KONTROL_TUNNEL_REVIEWER_SECRET: reviewerToken,
    KONTROL_POLICY_MODE: "ask",
    KONTROL_TOOL_MODE: "full",
    // Presentation-gate coverage lives in policy-approval-presentation.test.ts;
    // this matrix exercises approval authority, not renderer delivery.
    KONTROL_APPROVAL_PRESENTATION_ENFORCEMENT: "off",
    KONTROL_LOG_LEVEL: "error",
    KONTROL_BUILD_ID: "krev-028d-build-test",
  });

  const running = createServer(config);
  const httpServer = running.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => httpServer.once("listening", resolve));
  const openSockets = new Set<Socket>();
  httpServer.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });
  const address = httpServer.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/mcp`;

  try {
    const initA = await rpc(url, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "krev-028d-agent", version: "1" },
    }, { clientInstance: "krev028d-instance" });
    assert.ok(initA.sessionId, "agent A initialized");
    const sidA = initA.sessionId!;
    await rpc(url, "notifications/initialized", {}, { sessionId: sidA, clientInstance: "krev028d-instance" });

    const initR = await rpc(url, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "krev-028d-reviewer", version: "1" },
    }, { reviewer: true, reviewerToken });
    assert.ok(initR.sessionId, "reviewer initialized");
    const reviewerSid = initR.sessionId!;
    await rpc(url, "notifications/initialized", {}, { sessionId: reviewerSid, reviewer: true, reviewerToken });

    const openWs = async (sid: string, instance: string): Promise<string> => {
      const opened = await rpc(url, "tools/call", { name: "open_workspace", arguments: { path: workspaceRoot, mode: "checkout" } },
        { sessionId: sid, clientInstance: instance });
      assert.equal(opened.response.status, 200, JSON.stringify(opened.payload));
      const wsId = opened.payload?.result?.structuredContent?.workspaceId;
      assert.equal(typeof wsId, "string", `open_workspace returned id: ${JSON.stringify(opened.payload).slice(0, 200)}`);
      return wsId as string;
    };

    const workspaceId = await openWs(sidA, "krev028d-instance");

    const bash = async (sid: string, command: string, instance: string, extra: Record<string, unknown> = {}) =>
      rpc(url, "tools/call", { name: "bash", arguments: { workspaceId, command, ...extra } },
        { sessionId: sid, clientInstance: instance });

    const listPending = async (): Promise<any[]> => {
      const listing = await rpc(url, "tools/call", { name: "list_pending_approvals", arguments: { workspaceId } },
        { sessionId: reviewerSid, reviewer: true, reviewerToken });
      return listing.payload?.result?.structuredContent?.approvals ?? [];
    };

    const approve = async (approvalId: string): Promise<void> => {
      const decision = await rpc(url, "tools/call", {
        name: "provide_policy_approval",
        arguments: { approvalId, decision: "approve", reason: "krev-028d matrix" },
      }, { sessionId: reviewerSid, reviewer: true, reviewerToken });
      assert.notEqual(decision.payload?.result?.isError, true, `approve succeeded: ${JSON.stringify(decision.payload).slice(0, 200)}`);
    };

    const waitForApproval = async (): Promise<string> => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const cards = await listPending();
        if (cards[0]?.approvalId) return cards[0].approvalId as string;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.fail(`no approval card appeared; last listing: ${JSON.stringify(await listPending())}`);
    };

    const executed = (r: RpcResult): boolean =>
      Boolean(r.payload?.result) && r.payload?.result?.isError !== true
      && r.payload?.result?.structuredContent?.status !== "approval_required";

    // ── 1. Approved exact operation on the SAME transport executes once ──
    const command1 = "printf krev-028d-run-1 > side-effect-1.txt";
    const first1 = await bash(sidA, command1, "krev028d-instance");
    assert.equal(first1.payload?.result?.structuredContent?.status, "approval_required", `op 1 gated: ${JSON.stringify(first1.payload).slice(0, 200)}`);
    const approval1 = await waitForApproval();
    await approve(approval1);
    const retry1 = await bash(sidA, command1, "krev028d-instance", { approvalResumeId: approval1 });
    assert.ok(executed(retry1), `same-transport approved retry executes: ${JSON.stringify(retry1.payload).slice(0, 300)}`);
    // Durable side effect, not just HTTP 200:
    assert.ok(existsSync(join(workspaceRoot, "side-effect-1.txt")), "side effect landed");
    assert.equal(readFileSync(join(workspaceRoot, "side-effect-1.txt"), "utf8").trim(), "krev-028d-run-1");

    // Consumed token replay: explicitly denied, no second execution.
    const replay = await bash(sidA, command1, "krev028d-instance", { approvalResumeId: approval1 });
    assert.equal(replay.payload?.result?.structuredContent?.status, "policy_denied",
      `consumed replay denied: ${JSON.stringify(replay.payload?.result?.structuredContent).slice(0, 200)}`);
    assert.match(String(replay.payload?.result?.structuredContent?.code ?? ""), /approval_already_consumed|approval_resume_rejected/);

    // ── 2. Fresh transport WITH the same stable instance: executes once ──
    const command2 = "printf krev-028d-run-2 > side-effect-2.txt";
    const first2 = await bash(sidA, command2, "krev028d-instance");
    assert.equal(first2.payload?.result?.structuredContent?.status, "approval_required");
    const approval2 = await waitForApproval();
    await approve(approval2);

    const initA2 = await rpc(url, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "krev-028d-agent-reconnect", version: "1" },
    }, { clientInstance: "krev028d-instance" });
    const sidA2 = initA2.sessionId!;
    await rpc(url, "notifications/initialized", {}, { sessionId: sidA2, clientInstance: "krev028d-instance" });
    await openWs(sidA2, "krev028d-instance");

    const retry2 = await bash(sidA2, command2, "krev028d-instance", { approvalResumeId: approval2 });
    assert.ok(executed(retry2), `instance-continuity retry executes: ${JSON.stringify(retry2.payload).slice(0, 300)}`);
    assert.equal(readFileSync(join(workspaceRoot, "side-effect-2.txt"), "utf8").trim(), "krev-028d-run-2");

    // ── 3. Fresh transport with a DIFFERENT instance: denied ─────────────
    const command3 = "printf krev-028d-run-3 > side-effect-3.txt";
    const first3 = await bash(sidA, command3, "krev028d-instance");
    assert.equal(first3.payload?.result?.structuredContent?.status, "approval_required");
    const approval3 = await waitForApproval();
    await approve(approval3);

    const initF = await rpc(url, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "krev-028d-foreign", version: "1" },
    }, { clientInstance: "krev028d-foreign" });
    const sidF = initF.sessionId!;
    await rpc(url, "notifications/initialized", {}, { sessionId: sidF, clientInstance: "krev028d-foreign" });
    await openWs(sidF, "krev028d-foreign");

    const foreignRetry = await bash(sidF, command3, "krev028d-foreign", { approvalResumeId: approval3 });
    assert.equal(foreignRetry.payload?.result?.structuredContent?.status, "policy_denied",
      "foreign transport cannot consume another caller's approval");
    assert.match(String(foreignRetry.payload?.result?.structuredContent?.code ?? ""), /approval_resume_rejected/);
    assert.ok(!existsSync(join(workspaceRoot, "side-effect-3.txt")), "no side effect from foreign transport");

    // Implicit retry from foreign context (no resume id) must also not consume:
    const foreignImplicit = await bash(sidF, command3, "krev028d-foreign");
    assert.equal(foreignImplicit.payload?.result?.structuredContent?.status, "approval_required",
      "foreign implicit retry re-prompts, never consumes");
    assert.ok(!existsSync(join(workspaceRoot, "side-effect-3.txt")));

    // Modified command with a valid resume id: denied.
    const tampered = await bash(sidA, "printf tampered > side-effect-3.txt", "krev028d-instance", { approvalResumeId: approval3 });
    assert.equal(tampered.payload?.result?.structuredContent?.status, "policy_denied", "modified operation denied");
    assert.match(String(tampered.payload?.result?.structuredContent?.code ?? ""), /approval_resume_rejected/);
    assert.ok(!existsSync(join(workspaceRoot, "side-effect-3.txt")));

    // ── 4. Concurrent redemption: at most one execution ──────────────────
    const command4 = "printf krev-028d-run-4 > side-effect-4.txt";
    const first4 = await bash(sidA, command4, "krev028d-instance");
    assert.equal(first4.payload?.result?.structuredContent?.status, "approval_required");
    const approval4 = await waitForApproval();
    await approve(approval4);

    const contenders = await Promise.all([
      bash(sidA, command4, "krev028d-instance", { approvalResumeId: approval4 }),
      bash(sidA2, command4, "krev028d-instance", { approvalResumeId: approval4 }),
    ]);
    const winners = contenders.filter(executed);
    assert.ok(winners.length <= 1, `at most one concurrent execution wins (got ${winners.length})`);
    const contents = existsSync(join(workspaceRoot, "side-effect-4.txt"))
      ? readFileSync(join(workspaceRoot, "side-effect-4.txt"), "utf8").trim()
      : "";
    if (winners.length === 1) {
      assert.equal(contents, "krev-028d-run-4", "single winner executed exactly once");
    } else {
      assert.ok(contents === "" || contents === "krev-028d-run-4", `no double effect: ${contents}`);
    }

    console.log("approval-continuity-authority.test.ts: all assertions passed");
  } finally {
    for (const socket of openSockets) socket.destroy();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    try { rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
    try { rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
    try { rmSync(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
