/**
 * Regression suite for Attach-to-Existing Official Chrome CDP mode:
 * - Connects strictly via loopback DevToolsActivePort using Kontrol's native WebSocket CdpClient
 * - Detach-only: close()/stopProfile() NEVER sends Browser.close or kills the user's browser
 * - Never spawns a second Chrome window on beginManualAuthentication
 * - Verifies existing signed-in ChatGPT tab without popups on completeManualAuthentication
 * - Opens fresh turn targets with `background: true` so it never steals focus
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/client.js";
import { attachExistingOfficialChrome } from "./chrome-process.js";
import { createReviewerBrowserController } from "./browser-controller.js";
import { WebUiProviderRegistry } from "./provider-driver.js";
import { GeminiProviderDriver } from "./gemini-provider-driver.js";

interface RecordedCdpCall {
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

async function startFakeCdpServer() {
  const calls: RecordedCdpCall[] = [];
  const sockets = new Set<import("node:stream").Duplex>();
  const wsPath = "/devtools/browser/test-existing-chrome-1234";
  const server = createHttpServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  // Minimal RFC 6455 WebSocket upgrade handler (zero external deps).
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    if (req.url !== wsPath) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n"
      + "Upgrade: websocket\r\n"
      + "Connection: Upgrade\r\n"
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const sendText = (text: string) => {
      const payload = Buffer.from(text, "utf8");
      let header: Buffer;
      if (payload.length < 126) {
        header = Buffer.from([0x81, payload.length]);
      } else if (payload.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 126;
        header.writeUInt16BE(payload.length, 2);
      } else {
        throw new Error("payload too large for test frame");
      }
      socket.write(Buffer.concat([header, payload]));
    };

    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f;
        const masked = (buf[1]! & 0x80) !== 0;
        let payloadLen = buf[1]! & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buf.length < 4) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + payloadLen) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : undefined;
        offset += maskLen;
        const data = Buffer.from(buf.subarray(offset, offset + payloadLen));
        buf = buf.subarray(offset + payloadLen);
        if (opcode === 0x08) {
          socket.end();
          return;
        }
        if (mask) {
          for (let i = 0; i < data.length; i += 1) data[i] = data[i]! ^ mask[i % 4]!;
        }
        if (opcode !== 0x01) continue;
        const msg = JSON.parse(data.toString("utf8")) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
          sessionId?: string;
        };
        calls.push({ method: msg.method, params: msg.params, sessionId: msg.sessionId });
        let result: Record<string, unknown> = {};
        if (msg.method === "Browser.getVersion") {
          result = { product: "Chrome/156.0.8078.47", protocolVersion: "1.3" };
        } else if (msg.method === "Target.getTargets") {
          result = {
            targetInfos: [
              { targetId: "existing-chatgpt-tab", type: "page", url: "https://chatgpt.com/c/existing123", title: "ChatGPT" },
            ],
          };
        } else if (msg.method === "Target.attachToTarget") {
          result = { sessionId: `cdp-session-${String(msg.params?.targetId ?? "x")}` };
        } else if (msg.method === "Target.createTarget") {
          result = { targetId: "bg-fresh-tab-1" };
        } else if (msg.method === "Runtime.evaluate") {
          const expression = String(msg.params?.expression ?? "");
          result = expression.includes("host === 'gemini.google.com'")
            ? { result: { value: { url: "https://gemini.google.com/app", composerVisible: true, signInLinkVisible: false, accountBadgePresent: true, login: false, verification: false } } }
            : {
              result: {
                value: {
                status: "ready",
                homeUrl: "https://chatgpt.com/",
                url: "https://chatgpt.com/",
                authenticated: true,
                loginRequired: false,
                verificationRequired: false,
                unsupportedBrowser: false,
              },
              },
            };
        }
        sendText(JSON.stringify({ id: msg.id, result }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    port: address.port,
    wsPath,
    calls,
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

const root = mkdtempSync(join(tmpdir(), "kontrol-attach-chrome-"));
const userDataDir = join(root, "chrome-profile");
const stateDir = join(root, "state");
const cdpServer = await startFakeCdpServer();

try {
  // 1. Missing DevToolsActivePort fails closed.
  const emptyDir = join(root, "empty-profile");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(emptyDir, { recursive: true });
  await assert.rejects(
    () => attachExistingOfficialChrome({ userDataDir: emptyDir, generation: 1 }),
    /No DevToolsActivePort found/,
  );

  // 2. Symlink user-data-dir fails closed.
  const symlinkDir = join(root, "symlink-profile");
  symlinkSync(emptyDir, symlinkDir);
  await assert.rejects(
    () => attachExistingOfficialChrome({ userDataDir: symlinkDir, generation: 1 }),
    /must be a real directory, not a symlink/,
  );

  // 3. Valid loopback DevToolsActivePort attaches cleanly and close() is detach-only (NEVER Browser.close).
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(join(userDataDir, "DevToolsActivePort"), `${cdpServer.port}\n${cdpServer.wsPath}\n`, "utf8");

  const attached = await attachExistingOfficialChrome({ userDataDir, generation: 1, startupTimeoutMs: 5_000 });
  assert.equal(attached.attachedExternal, true);
  assert.equal(attached.reused, true);
  assert.equal(attached.launchDiagnostics.product, "Chrome/156.0.8078.47");
  await attached.close();
  assert.equal(
    cdpServer.calls.some((c) => c.method === "Browser.close"),
    false,
    "close() on attached existing Chrome MUST NEVER send Browser.close",
  );

  // 4. ReviewerBrowserController with attachUserDataDir:
  //    - refuses beginManualAuthentication (never spawns a second Chrome window)
  //    - authenticates directly from existing signed-in ChatGPT tab (zero new tabs)
  //    - opens fresh turn targets with background: true (no popups / focus stealing)
  //    - stopProfile() detaches without Browser.close
  cdpServer.calls.length = 0;
  const db = openDatabase(stateDir);
  try {
    const providers = new WebUiProviderRegistry();
    providers.register({
      provider: "chatgpt",
      capabilities: { supportsNativeReviewDelivery: true, supportsDeliveryScopedClientSettlement: true, supportsProjectPolicy: true, supportsPinnedConversationBinding: true },
      authenticationStartUrl: () => "https://chatgpt.com/",
      inspectAuthentication: async () => ({
        provider: "chatgpt",
        state: "authenticated",
        accountIdentitySha256: "a".repeat(64),
        accountIdentityAssurance: "verified",
      }),
      inspectCurrentProject: async () => { throw new Error("unused"); },
      openProject: async () => { throw new Error("unused"); },
      verifyProjectIdentity: async () => { throw new Error("unused"); },
      verifyProjectPolicy: async () => { throw new Error("unused"); },
      verifyProject: async () => { throw new Error("unused"); },
      createProject: async () => { throw new Error("unused"); },
      readManagedInstructions: async () => undefined,
      writeManagedInstructions: async () => {},
      openProjectComposer: async () => { throw new Error("unused"); },
      restoreConversation: async () => { throw new Error("unused"); },
      canonicalConversationIdentity: () => undefined,
      captureTurnBaseline: async () => ({ conversationKey: "", userMessageCount: 0, assistantMessageCount: 0, capturedAt: new Date().toISOString() }),
      submitFreshTurn: async () => { throw new Error("unused"); },
      submitTurn: async () => { throw new Error("unused"); },
      observeGeneration: async () => { throw new Error("unused"); },
    }, { allowLegacyStubForTest: true });
    providers.register(new GeminiProviderDriver());

    const controller = createReviewerBrowserController({
      database: db,
      stateDir,
      providers,
      attachUserDataDir: userDataDir,
    });
    controller.createProfile({ profileId: "default-reviewer", ownerPrincipalId: "owner-1", mode: "headed" });
    const now = new Date().toISOString();
    db.sqlite.prepare("insert into workspace_sessions (id, root, created_at, last_used_at) values ('ws-provider-test', ?, ?, ?)").run(root, now, now);
    db.sqlite.prepare("insert into work_sessions (id, workspace_session_id, submitted_by, status, created_at, updated_at) values ('work-provider-test', 'ws-provider-test', 'tester', 'in_progress', ?, ?)").run(now, now);
    db.sqlite.prepare(`insert into review_routes
      (id, work_session_id, owner_principal_id, owner_context_id, mode, purpose, delivery_transport, settlement_mode, browser_profile_id, webui_provider, max_review_rounds, status, route_epoch, revision, created_at, updated_at)
      values ('route-provider-test', 'work-provider-test', 'owner-1', 'owner-ctx', 'isolated_review', 'review_loop', 'native_cdp', 'reviewer_only', 'default-reviewer', 'gemini', 2, 'active', 1, 1, ?, ?)`)
      .run(now, now);
    db.sqlite.prepare(`insert into review_threads
      (id, route_id, route_epoch, work_session_id, owner_principal_id, browser_profile_id, status, max_rounds, created_at, activated_at)
      values ('thread-provider-test', 'route-provider-test', 1, 'work-provider-test', 'owner-1', 'default-reviewer', 'active', 2, ?, ?)`)
      .run(now, now);
    db.sqlite.prepare(`insert into review_thread_messages
      (id, thread_id, route_epoch, work_session_id, handoff_id, submission_id, review_epoch, round_number, kind, payload_json, payload_sha256, status, created_at, updated_at)
      values ('message-provider-test', 'thread-provider-test', 1, 'work-provider-test', 'handoff-provider-test', 'submission-provider-test', 1, 1, 'review', '{}', ?, 'queued', ?, ?)`)
      .run("a".repeat(64), now, now);
    db.sqlite.prepare(`insert into review_browser_turns
      (id, review_message_id, review_thread_id, route_epoch, profile_id, attempt_number, state, prompt_sha256, created_at)
      values ('att-bg-1', 'message-provider-test', 'thread-provider-test', 1, 'default-reviewer', 1, 'leased', ?, ?)`)
      .run("b".repeat(64), now);

    await assert.rejects(
      () => controller.beginManualAuthentication("default-reviewer"),
      /Attached-Chrome mode is configured/,
    );

    const auth = await controller.completeManualAuthentication("default-reviewer");
    assert.equal(auth.status, "authenticated");
    assert.equal(auth.targets.length, 1);
    assert.equal(auth.targets[0]?.targetId, "existing-chatgpt-tab");
    assert.equal(
      cdpServer.calls.some((c) => c.method === "Target.createTarget"),
      false,
      "completeManualAuthentication should inspect existing ChatGPT tab without creating a popup tab",
    );

    const providerAuth = controller.profiles.getProviderAuth("default-reviewer", "chatgpt");
    assert.equal(providerAuth?.authState, "authenticated");
    assert.equal(providerAuth?.accountIdentitySha256, "a".repeat(64));
    assert.equal(providerAuth?.accountIdentityAssurance, "verified");

    const fresh = await controller.createFreshTurnTarget({
      profileId: "default-reviewer",
      attemptId: "att-bg-1",
    });
    assert.equal(fresh.provider, "gemini", "fresh turn provider is derived from the active durable route");
    assert.equal(fresh.target.targetId, "bg-fresh-tab-1");
    const createCall = cdpServer.calls.find((c) => c.method === "Target.createTarget");
    assert.ok(createCall, "fresh turn should call Target.createTarget");
    assert.equal(createCall.params?.background, true, "attached Chrome fresh turn target MUST be opened in background");
    assert.equal(createCall.params?.url, "https://gemini.google.com/app", "the provider driver supplies its own authentication start URL");
    db.sqlite.prepare("update review_browser_turns set state = 'failed' where id = 'att-bg-1'").run();

    await controller.stopProfile("default-reviewer");
    assert.equal(
      cdpServer.calls.some((c) => c.method === "Browser.close"),
      false,
      "stopProfile() on attached Chrome MUST NEVER close the user's browser",
    );
  } finally {
    db.close();
  }
} finally {
  await cdpServer.close();
  rmSync(root, { recursive: true, force: true });
}
console.log("attach-existing.test.ts: all assertions passed");
