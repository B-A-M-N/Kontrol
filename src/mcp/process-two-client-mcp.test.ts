// Audit item 3 (remaining sub-item): a REAL two-client MCP test for process
// control isolation and recovery-capability transfer. Two independent MCP
// clients (separate transports and connection contexts) share one workspace.
// The first client starts a long-running process and receives a recovery
// capability; the second client (a different principal) must never reattach,
// while a fresh transport for the SAME principal reattaches for output
// polling only.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "./workspace-server.js";
import { loadConfig } from "../config.js";
import { createReviewCheckpointManager } from "../review-checkpoints.js";
import { ProcessSessionManager } from "../process-sessions.js";
import { WorkspaceRegistry } from "../workspaces.js";

const root = await mkdtemp(join(tmpdir(), "kontrol-two-client-process-"));
try {
  await mkdir(join(root, "nested"), { recursive: true });
  await writeFile(join(root, "AGENTS.md"), "root instructions\n");
  await writeFile(join(root, "nested", "file.txt"), "hello\n");

  const config = loadConfig({
    KONTROL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "kontrol-hermetic-config-")),
    KONTROL_ALLOWED_ROOTS: root,
    KONTROL_WORKTREE_ROOT: join(root, ".kontrol", "worktrees"),
    KONTROL_AGENT_DIR: join(root, ".pi", "agent"),
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_ACP_ENABLED: "false",
    KONTROL_POLICY_MODE: "allow",
    KONTROL_LOG_LEVEL: "error",
    KONTROL_LOG_REQUESTS: "0",
    KONTROL_TOOL_MODE: "full",
    PORT: "1",
  });
  const workspaces = new WorkspaceRegistry(config);
  const checkpoints = createReviewCheckpointManager({ snapshotStoreRoot: join(root, ".snapshots") });
  const processSessions = new ProcessSessionManager({ childEnvironmentAllowlist: [] });

  function openTab(name: string, principalId: string) {
    const context = {
      mcpSessionId: name,
      transportSessionId: name,
      conversationId: name,
      authenticatedPrincipalId: principalId,
    };
    const server = createMcpServer(config, workspaces, checkpoints, processSessions, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, context);
    const client = new Client({ name, version: "1.0.0" });
    return { server, client };
  }

  async function connect(tab: ReturnType<typeof openTab>) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([tab.server.connect(serverTransport), tab.client.connect(clientTransport)]);
  }

  const ownerTab = openTab("tab-owner", "principal-owner");
  const foreignTab = openTab("tab-foreign", "principal-foreign");
  const reconnectTab = openTab("tab-owner-reconnect", "principal-owner");
  await Promise.all([connect(ownerTab), connect(foreignTab), connect(reconnectTab)]);

  try {
    const opened = await ownerTab.client.callTool({ name: "open_workspace", arguments: { path: root, mode: "checkout" } });
    const workspaceId = (opened.structuredContent as { workspaceId?: string }).workspaceId;
    assert.equal(typeof workspaceId, "string");
    await foreignTab.client.callTool({ name: "open_workspace", arguments: { path: root, mode: "checkout" } });
    await reconnectTab.client.callTool({ name: "open_workspace", arguments: { path: root, mode: "checkout" } });

    const started = await ownerTab.client.callTool({
      name: "exec_command",
      arguments: { workspaceId, cmd: "sleep 4", yieldTimeMs: 0 },
    });
    const startContent = started.structuredContent as {
      sessionId?: string;
      recoveryCapability?: string;
      running?: boolean;
    };
    assert.equal(startContent.running, true, "the long-running command must return a live process session");
    assert.equal(typeof startContent.sessionId, "string");
    assert.equal(typeof startContent.recoveryCapability, "string", "a running session must carry a recovery capability");
    const sessionId = startContent.sessionId as string;
    const recoveryCapability = startContent.recoveryCapability as string;

    const foreignPoll = await foreignTab.client.callTool({
      name: "poll_process",
      arguments: { workspaceId, sessionId, recoveryCapability },
    });
    assert.equal(foreignPoll.isError, true, "a foreign principal must never reattach with another principal's capability");
    assert.match(
      (foreignPoll.content as Array<{ text?: string }>).map((item) => item.text ?? "").join("\n"),
      /another principal/,
    );

    const foreignDirect = await foreignTab.client.callTool({
      name: "poll_process",
      arguments: { workspaceId, sessionId },
    });
    assert.equal(foreignDirect.isError, true, "a foreign principal has no owned session to poll");

    const reconnectedPoll = await reconnectTab.client.callTool({
      name: "poll_process",
      arguments: { workspaceId, sessionId, recoveryCapability, afterCursor: 0 },
    });
    assert.equal(reconnectedPoll.isError, undefined, "a fresh transport for the SAME principal reattaches for output polling");
  } finally {
    await Promise.all([
      ownerTab.client.close(), foreignTab.client.close(), reconnectTab.client.close(),
      ownerTab.server.close(), foreignTab.server.close(), reconnectTab.server.close(),
    ]);
    await checkpoints.drain();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log("process-two-client-mcp.test.ts: all assertions passed");
