/**
 * K-REV-033: authority-specific LIVE revocation matrix — the missing
 * connected-session cases, over a real in-process HTTP server.
 *
 * Run: tsx src/server/authority-revocation-live.test.ts
 *
 * Each case establishes a CONNECTED, AUTHORIZED external-reviewer session
 * before invalidation, then requires denial of fresh requests on that live
 * session, acceptance of freshly issued authority, and continued operation
 * of an unrelated authorized sibling client. (Peer live-wire revocation is
 * covered in peer-listener.test.ts; OAuth stream revocation in
 * oauth-active-stream-revocation.test.ts; participant revocation in
 * participants/federation.test.ts — this suite completes the external
 * reviewer authority shape end to end.)
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer } from "../server.js";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/client.js";
import { ExternalReviewerEnrollmentStore } from "../reviewer-invocation/enrollment-store.js";

async function main() {
  const stateDir = mkdtempSync(join(tmpdir(), "kontrol-krev033-"));
  const wsDir = mkdtempSync(join(tmpdir(), "kontrol-krev033-ws-"));
  const tunnelSecret = randomBytes(32).toString("hex");
  const config = loadConfig({
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_TUNNEL_REVIEWER_SECRET: tunnelSecret,
    KONTROL_ACP_AGENT_SECRET: randomBytes(32).toString("hex"),
    KONTROL_ACP_REVIEWER_SECRET: randomBytes(32).toString("hex"),
    KONTROL_ACP_ADAPTER_SECRET: randomBytes(32).toString("hex"),
    KONTROL_STATE_DIR: stateDir,
    KONTROL_ALLOWED_ROOTS: wsDir,
    KONTROL_HOST: "127.0.0.1",
    KONTROL_PORT: "0",
  });
  const srv = await createServer(config);
  const httpServer = srv.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => httpServer.once("listening", resolve));
  const { port } = httpServer.address() as AddressInfo;
  const mcpUrl = `http://127.0.0.1:${port}/mcp`;

  let nextId = 100;
  async function postMcp(body: Record<string, unknown>, sessionId?: string, externalToken?: string): Promise<{
    status: number; sessionId?: string; json: Record<string, unknown>;
  }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    };
    if (externalToken) headers["X-Kontrol-External-Reviewer-Token"] = externalToken;
    else headers["X-Kontrol-Tunnel-Reviewer"] = tunnelSecret;
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;
    // K-REV-033: revocation server-closes sockets; a pooled keep-alive
    // connection may be cut between calls, so each probe uses its own
    // connection instead of failing on a reused dead socket.
    headers.Connection = "close";
    // K-REV-033: revocation server-closes sockets mid-pool; one immediate
    // retry absorbs the closed-socket race while still proving the DENIAL.
    let res: Response;
    try {
      res = await fetch(mcpUrl, { method: "POST", headers, body: JSON.stringify(body) });
    } catch (error) {
      // The server closed the socket under us — retry once on a fresh one.
      res = await fetch(mcpUrl, { method: "POST", headers, body: JSON.stringify(body) });
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    if (text.trim().startsWith("{")) {
      json = JSON.parse(text) as Record<string, unknown>;
    } else {
      const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
      if (dataLine) json = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
    }
    return { status: res.status, sessionId: res.headers.get("mcp-session-id") ?? undefined, json };
  }

  const init = async (name: string, externalToken?: string): Promise<string> => {
    const res = await postMcp({
      jsonrpc: "2.0",
      id: ++nextId,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name, version: "1.0.0" } },
    }, undefined, externalToken);
    assert.equal(res.status, 200, `initialize ${name} must succeed: ${JSON.stringify(res.json).slice(0, 200)}`);
    assert.ok(res.sessionId, `${name} must return a session id`);
    await postMcp({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }, res.sessionId, externalToken);
    return res.sessionId!;
  };

  const toolsList = (sid: string, externalToken?: string) => postMcp({
    jsonrpc: "2.0", id: ++nextId, method: "tools/list", params: {},
  }, sid, externalToken);

  try {
    const db = openDatabase(stateDir);
    const enrollments = new ExternalReviewerEnrollmentStore(db);

    // Sibling continuity client: an unrelated authorized principal that must
    // keep operating through every revocation below.
    const siblingSid = await init("krev033-sibling");
    assert.equal((await toolsList(siblingSid)).status, 200, "sibling works before any revocation");

    const createdA = enrollments.createWithCredential({
      ownerPrincipalId: "krev033-owner",
      reviewerPrincipalId: "krev033-reviewer-a",
      connectorIdentity: "krev033-connector-a",
      provider: "chatgpt",
      allowedWorkspaceIds: [wsDir],
      issueCredential: true,
    });
    const tokenA = createdA.credentialToken;
    assert.ok(tokenA, "enrollment A issued a credential token");

    const externalSid = await init("krev033-external-a", tokenA);
    assert.equal((await toolsList(externalSid, tokenA)).status, 200, "external reviewer works before revocation");

    // ── Case 1: enrollment REVOCATION fences the live session ──
    const revoked = enrollments.revoke(createdA.enrollment.id);
    assert.ok(revoked, "revocation committed");

    const afterRevoke = await toolsList(externalSid, tokenA);
    assert.notEqual(afterRevoke.status, 200,
      `revoked enrollment's fresh request must be denied, got ${afterRevoke.status}: ${JSON.stringify(afterRevoke.json).slice(0, 150)}`);

    assert.equal((await toolsList(siblingSid)).status, 200, "unrelated authorized client survives revocation");

    // ── Case 2: credential ROTATION fences the pre-rotation credential ──
    const createdB = enrollments.createWithCredential({
      ownerPrincipalId: "krev033-owner",
      reviewerPrincipalId: "krev033-reviewer-b",
      connectorIdentity: "krev033-connector-b",
      provider: "chatgpt",
      allowedWorkspaceIds: [wsDir],
      issueCredential: true,
    });
    const tokenB1 = createdB.credentialToken;
    assert.ok(tokenB1, "enrollment B issued a credential token");
    const externalBSid = await init("krev033-external-b", tokenB1);
    assert.equal((await toolsList(externalBSid, tokenB1)).status, 200, "reviewer B works pre-rotation");

    const rotated = enrollments.rotateCredential(createdB.enrollment.id);
    assert.ok(rotated, "credential rotation committed");
    const tokenB2 = rotated.credentialToken;
    assert.ok(tokenB2 && tokenB2 !== tokenB1, "rotation issued a NEW credential");

    const staleAfterRotation = await toolsList(externalBSid, tokenB1);
    assert.notEqual(staleAfterRotation.status, 200, "stale credential must be fenced after rotation");
    // The OLD session was server-terminated with its credential; the rotated
    // credential authorizes a FRESH session (the old session id is gone).
    const externalBSid2 = await init("krev033-external-b-rotated", tokenB2);
    const freshAfterRotation = await toolsList(externalBSid2, tokenB2);
    assert.equal(freshAfterRotation.status, 200, "rotated credential authorizes fresh requests");
    assert.equal((await toolsList(siblingSid)).status, 200, "sibling survives rotation");

    // ── Case 3: PAUSED (context invalid) enrollment denied on fresh requests ──
    const createdC = enrollments.createWithCredential({
      ownerPrincipalId: "krev033-owner",
      reviewerPrincipalId: "krev033-reviewer-c",
      connectorIdentity: "krev033-connector-c",
      provider: "chatgpt",
      allowedWorkspaceIds: [wsDir],
      issueCredential: true,
    });
    const tokenC = createdC.credentialToken;
    assert.ok(tokenC, "enrollment C issued a credential token");
    const externalCSid = await init("krev033-external-c", tokenC);
    assert.equal((await toolsList(externalCSid, tokenC)).status, 200, "reviewer C works pre-pause");

    const paused = enrollments.pause(createdC.enrollment.id);
    assert.ok(paused, "pause committed");
    const afterPause = await toolsList(externalCSid, tokenC);
    assert.notEqual(afterPause.status, 200, "paused enrollment must be denied");
    assert.equal((await toolsList(siblingSid)).status, 200, "sibling survives pause");

    db.close();
    console.log("authority-revocation-live.test.ts: all assertions passed");
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await srv.close();
    try { rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
    try { rmSync(wsDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
