// Enforcement-audit regression cases 1/2: a direct audit's session binding
// survives an MCP transport reconnect, and a foreign conversation can never
// adopt another conversation's audit. Real MCP transports over
// registerWorkResultTools (the module that owns begin/reattach_direct_audit)
// with real durable stores; no mocked evaluator inputs.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { registerWorkResultTools } from "../bridge/work-result-tools.js";
import { openDatabase } from "../db/client.js";
import { createWorkSessionManager } from "../work-sessions/index.js";
import { createEventStore } from "../event-log.js";
import { WorkspaceRegistry } from "../workspaces.js";
import { loadConfig } from "../config.js";
import type { BridgeConfig } from "../bridge/context.js";

const root = await mkdtemp(join(tmpdir(), "kontrol-direct-audit-mcp-"));
try {
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "AGENTS.md"), "root instructions\n");
  await writeFile(join(root, "src", "alpha.ts"), "export const alpha = 1;\n");
  await writeFile(join(root, "src", "beta.ts"), "export const beta = 2;\n");

  const config = loadConfig({
    KONTROL_CONFIG_DIR: mkdtempSync(join(tmpdir(), "kontrol-hermetic-config-")),
    KONTROL_ALLOWED_ROOTS: root,
    KONTROL_WORKTREE_ROOT: join(root, ".kontrol", "worktrees"),
    KONTROL_AGENT_DIR: join(root, ".pi", "agent"),
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_ACP_ENABLED: "true",
    KONTROL_POLICY_MODE: "allow",
    KONTROL_LOG_LEVEL: "error",
    KONTROL_LOG_REQUESTS: "0",
    KONTROL_TOOL_MODE: "full",
    PORT: "1",
  });
  const db = openDatabase(root);
  const workSessions = createWorkSessionManager(db);
  const eventStore = createEventStore(db);
  const workspaces = new WorkspaceRegistry(config);
  const opened = await workspaces.openWorkspace({ path: root, mode: "checkout" });
  const workspaceId = opened.workspace.id;
  // Seed the durable workspace_sessions row as active, as the server does on
  // open_workspace; the session store refuses work sessions for non-active
  // workspaces.
  db.sqlite
    .prepare(
      "insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'checkout', 'false', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')",
    )
    .run(workspaceId, root);

  function auditServer(name: string, principalId: string) {
    const bridgeConfig = {
      db,
      workspaces,
      workSessions,
      eventStore,
      principalRole: "reviewer",
      principalId,
      connectionContext: {
        transportSessionId: name,
        mcpSessionId: name,
        conversationId: name,
        authenticatedPrincipalId: principalId,
        authenticatedRole: "reviewer",
      },
      connectionMcpSessionId: name,
    } as unknown as BridgeConfig;
    const server = new McpServer({ name, version: "1.0.0" });
    registerWorkResultTools(server, bridgeConfig);
    const client = new Client({ name, version: "1.0.0" });
    return { server, client, transport: name };
  }

  const auditor = auditServer("transport-auditor", "principal-auditor");
  const auditorReconnect = auditServer("transport-auditor-reconnect", "principal-auditor");
  const foreign = auditServer("transport-foreign", "principal-foreign");

  async function connect(tab: ReturnType<typeof auditServer>) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([tab.server.connect(serverTransport), tab.client.connect(clientTransport)]);
  }
  await Promise.all([connect(auditor), connect(auditorReconnect), connect(foreign)]);

  try {
    const begun = await auditor.client.callTool({
      name: "begin_direct_audit",
      arguments: {
        workspaceId,
        task: "Audit src/ for exported constants.",
        requiredComponents: ["src/"],
      },
    });
    const sessionId = (begun.structuredContent as { sessionId?: string }).sessionId;
    assert.equal(typeof sessionId, "string", "begin_direct_audit creates a durable audit session");

    // P0-01: the audit session is bound to THIS transport, so the tool
    // envelope attributes subsequent inspection telemetry to the audit.
    assert.equal(
      workspaces.getCurrentWorkSessionId(workspaceId, "transport-auditor"),
      sessionId,
      "the creating transport's active session is the audit",
    );
    assert.equal(
      workspaces.getCurrentWorkSessionId(workspaceId, "transport-foreign"),
      undefined,
      "no other transport inherits the audit binding",
    );

    // A foreign conversation cannot adopt the audit.
    const foreignReattach = await foreign.client.callTool({ name: "reattach_direct_audit", arguments: { sessionId } });
    assert.equal(foreignReattach.isError, true, "a foreign principal can never reattach the audit");    assert.equal(
      workspaces.getCurrentWorkSessionId(workspaceId, "transport-foreign"),
      undefined,
      "a rejected reattach leaves no active-session binding",
    );

    // Reconnect: a fresh transport for the SAME principal reattaches
    // explicitly; afterwards that transport's telemetry attributes to the
    // same audit.
    assert.equal(
      workspaces.getCurrentWorkSessionId(workspaceId, "transport-auditor-reconnect"),
      undefined,
      "a new transport starts unbound",
    );

    // P1: finalization requires the structured findings array — the report
    // substance is a server-validated contract, not a model claim.
    const withoutFindings = await auditor.client.callTool({
      name: "complete_direct_audit",
      arguments: { sessionId, reportSummary: "Audit complete." },
    });
    assert.equal(withoutFindings.isError, true, "a finalization without the findings array is refused");
    assert.match(
      (withoutFindings.content as Array<{ text?: string }>).map((item) => item.text ?? "").join("\n"),
      /findings/,
    );
    const reattached = await auditorReconnect.client.callTool({ name: "reattach_direct_audit", arguments: { sessionId } });
    assert.equal(reattached.isError, undefined, "a fresh transport for the same principal reattaches");
    assert.equal(
      workspaces.getCurrentWorkSessionId(workspaceId, "transport-auditor-reconnect"),
      sessionId,
      "the reattached transport now attributes telemetry to the same audit",
    );

    const unknown = await auditorReconnect.client.callTool({ name: "reattach_direct_audit", arguments: { sessionId: "wsess-does-not-exist" } });
    assert.equal(unknown.isError, true, "unknown sessions fail closed");
  } finally {
    await Promise.all([
      auditor.client.close(), auditorReconnect.client.close(), foreign.client.close(),
      auditor.server.close(), auditorReconnect.server.close(), foreign.server.close(),
    ]);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log("direct-audit-two-client-mcp.test.ts: all assertions passed");
