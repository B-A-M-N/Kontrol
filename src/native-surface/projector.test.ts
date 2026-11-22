import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  NATIVE_SURFACE_ACTION_KINDS,
  NATIVE_SURFACE_CAPABILITY,
  NATIVE_SURFACE_PROTOCOL_VERSION,
  NativeSurfaceReducer,
  nativeSurfaceActionSchema,
  parseNativeSurfaceCapability,
  projectKontrolEventToNativeSurface,
  projectKontrolEventsForCapability,
  translateNativeSurfaceHostAction,
  type KontrolSurfaceSourceEvent,
} from "./index.js";
import { registerEventTools } from "../bridge/event-tools.js";
import type { BridgeConfig } from "../bridge/context.js";

const REQUIRED_SURFACE_ACTION_KEYS = new Set(["action", "agent", "session_id", "payload", "seq", "at"]);

function assertStrictSurfaceActionShape(action: unknown): void {
  const parsed = nativeSurfaceActionSchema.parse(action);
  const keys = Object.keys(parsed);
  assert.equal(keys.length, REQUIRED_SURFACE_ACTION_KEYS.size, `Unexpected top-level keys: ${keys.join(",")}`);
  for (const key of keys) {
    assert.ok(REQUIRED_SURFACE_ACTION_KEYS.has(key), `Disallowed top-level key: ${key}`);
  }
}

function makeEvent(overrides: Partial<KontrolSurfaceSourceEvent>): KontrolSurfaceSourceEvent {
  return {
    seq: 1,
    id: "evt_1",
    type: "agent.run.started",
    sessionId: "ws_123",
    workspaceSessionId: "wsp_1",
    payload: { agentId: "hermes", runId: "run_1", workSessionId: "ws_123" },
    createdAt: "2026-11-22T17:00:00.000Z",
    ...overrides,
  };
}

// 1. Capability negotiation parsing (explicit only; never inferred from clientPlatformHint)
{
  assert.equal(parseNativeSurfaceCapability(undefined), undefined);
  assert.equal(parseNativeSurfaceCapability({ extensions: {} }), undefined);
  assert.equal(
    parseNativeSurfaceCapability({ extensions: { [NATIVE_SURFACE_CAPABILITY]: { version: 2 } } }),
    undefined,
  );
  assert.equal(
    parseNativeSurfaceCapability({ extensions: { [NATIVE_SURFACE_CAPABILITY]: "v1" } }),
    undefined,
  );

  const defaultAll = parseNativeSurfaceCapability({
    extensions: { [NATIVE_SURFACE_CAPABILITY]: { version: NATIVE_SURFACE_PROTOCOL_VERSION } },
  });
  assert.ok(defaultAll);
  assert.equal(defaultAll.version, 1);
  assert.deepEqual(defaultAll.actions, NATIVE_SURFACE_ACTION_KINDS);

  const filtered = parseNativeSurfaceCapability({
    extensions: {
      [NATIVE_SURFACE_CAPABILITY]: {
        version: 1,
        actions: ["chat.append", "tool.upsert", "approval.open", "unknown.action", "chat.append"],
      },
    },
  });
  assert.ok(filtered);
  assert.deepEqual(filtered.actions, ["chat.append", "tool.upsert", "approval.open"]);

  const empty = parseNativeSurfaceCapability({
    extensions: { [NATIVE_SURFACE_CAPABILITY]: { version: 1, actions: [] } },
  });
  assert.ok(empty);
  assert.deepEqual(empty.actions, []);
}

// 2. Raw ACP session/update pass-through projection
{
  const rawEvents: KontrolSurfaceSourceEvent[] = [
    makeEvent({
      seq: 10,
      id: "evt_chunk",
      type: "agent.run.output_delta",
      payload: {
        agentId: "crush",
        channel: "session/update",
        raw: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } } },
      },
    }),
    makeEvent({
      seq: 11,
      id: "evt_thought",
      type: "agent.run.output_delta",
      payload: {
        agentId: "crush",
        channel: "session/update",
        raw: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking diff..." } } },
      },
    }),
    makeEvent({
      seq: 12,
      id: "evt_tool",
      type: "agent.run.output_delta",
      payload: {
        agentId: "crush",
        channel: "session/update",
        raw: {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_1",
            title: "Run tests",
            kind: "execute",
            status: "in_progress",
            rawInput: { cmd: "npm test" },
          },
        },
      },
    }),
    makeEvent({
      seq: 13,
      id: "evt_plan",
      type: "agent.run.output_delta",
      payload: {
        agentId: "crush",
        channel: "session/update",
        raw: {
          update: {
            sessionUpdate: "plan",
            entries: [{ content: "Implement projector", status: "in_progress" }],
          },
        },
      },
    }),
    makeEvent({
      seq: 14,
      id: "evt_mode",
      type: "agent.run.output_delta",
      payload: {
        agentId: "crush",
        channel: "session/update",
        raw: { update: { sessionUpdate: "current_mode_update", currentModeId: "code" } },
      },
    }),
  ];

  const actions = rawEvents.flatMap((e) => projectKontrolEventToNativeSurface(e));
  assert.equal(actions.length, 5);
  for (const a of actions) assertStrictSurfaceActionShape(a);
  assert.equal(actions[0].action, "chat.append");
  assert.equal(actions[0].payload.role, "assistant");
  assert.equal(actions[0].payload.text, "Hello ");
  assert.equal(actions[1].action, "chat.append");
  assert.equal(actions[1].payload.role, "thought");
  assert.equal(actions[2].action, "tool.upsert");
  assert.equal(actions[2].payload.tool_call_id, "tc_1");
  assert.equal(actions[3].action, "plan.replace");
  assert.equal((actions[3].payload.entries as unknown[]).length, 1);
  assert.equal(actions[4].action, "status.update");
  assert.equal(actions[4].payload.mode_id, "code");
}

// 3. Kontrol-authoritative approval.open / approval.close & lifecycle + reducer replay
{
  const stream: KontrolSurfaceSourceEvent[] = [
    makeEvent({ seq: 1, id: "e1", type: "agent.run.started" }),
    makeEvent({ seq: 2, id: "e2", type: "agent.run.heartbeat" }),
    makeEvent({
      seq: 3,
      id: "e3",
      type: "agent.run.output_delta",
      payload: { agentId: "hermes", text: "Editing foo.ts" },
    }),
    makeEvent({
      seq: 4,
      id: "e4",
      type: "approval.requested",
      payload: {
        agentId: "hermes",
        approvalId: "apr_42",
        kind: "agent_permission",
        title: "Run npm test",
        tool: "bash",
        command: "npm test",
        options: [
          { id: "allow_once", label: "Allow once", effect: "approve", scope: "once" },
          { id: "deny", label: "Deny", effect: "deny" },
        ],
      },
    }),
    makeEvent({
      seq: 5,
      id: "e5",
      type: "approval.resolved",
      payload: {
        agentId: "hermes",
        approvalId: "apr_42",
        decision: "approve",
        optionId: "allow_once",
        status: "approved",
        reviewerId: "reviewer-token",
      },
    }),
    makeEvent({
      seq: 6,
      id: "e6",
      type: "worker.turn.completed_review_submitted",
      payload: { agentId: "hermes", submissionId: "sub_9", reviewEpoch: 1 },
    }),
    makeEvent({
      seq: 7,
      id: "e7",
      type: "agent.run.approved",
      payload: { agentId: "hermes" },
    }),
  ];

  const projected = stream.flatMap((e) => projectKontrolEventToNativeSurface(e));
  for (const a of projected) assertStrictSurfaceActionShape(a);

  // Heartbeat produced zero actions
  assert.equal(projected.some((a) => a.seq === 2), false);

  const openAction = projected.find((a) => a.action === "approval.open");
  assert.ok(openAction);
  assert.equal(openAction.payload.request_id, "apr_42");
  assert.equal(openAction.payload.approvalId, "apr_42");
  assert.deepEqual(openAction.payload.authority, {
    owner: "kontrol",
    responseTool: "provide_policy_approval",
    directAcpBypassForbidden: true,
  });

  // Deterministic replay via NativeSurfaceReducer
  const reducer = new NativeSurfaceReducer();
  for (const action of projected) reducer.apply(action);
  const view = reducer.snapshot();
  assert.equal(view.sessionId, "ws_123");
  assert.equal(view.lifecycleState, "approved");
  assert.equal(view.terminal, true);
  assert.equal(view.messages.length, 1);
  assert.equal(view.messages[0].text, "Editing foo.ts");
  assert.equal(view.messages[0].closed, true);
  assert.equal(Object.keys(view.pendingApprovals).length, 0);
  assert.equal(view.lastSeq, 7);
}

// 4. Host action translation stays strictly Kontrol-authoritative
{
  const approve = translateNativeSurfaceHostAction(
    { action: "tui.select_permission", payload: { request_id: "apr_42", option_id: "allow_once" } },
    { workSessionId: "ws_123" },
  );
  assert.deepEqual(approve, {
    supported: true,
    authority: "kontrol",
    tool: "provide_policy_approval",
    arguments: { approvalId: "apr_42", decision: "allow_once" },
  });

  const deny = translateNativeSurfaceHostAction(
    { action: "tui.deny_permission", payload: { approvalId: "apr_42", reason: "too broad" } },
    { workSessionId: "ws_123" },
  );
  assert.deepEqual(deny, {
    supported: true,
    authority: "kontrol",
    tool: "provide_policy_approval",
    arguments: { approvalId: "apr_42", decision: "deny", reason: "too broad" },
  });

  const cancel = translateNativeSurfaceHostAction(
    { action: "tui.cancel_turn", payload: { reason: "user aborted" } },
    { workSessionId: "ws_123" },
  );
  assert.deepEqual(cancel, {
    supported: true,
    authority: "kontrol",
    tool: "cancel_work_session",
    arguments: { sessionId: "ws_123", reason: "user aborted" },
  });

  const feedback = translateNativeSurfaceHostAction(
    { action: "tui.submit_prompt", payload: { text: "Please add a unit test" } },
    { workSessionId: "ws_123" },
  );
  assert.deepEqual(feedback, {
    supported: true,
    authority: "kontrol",
    tool: "provide_review_feedback",
    arguments: { sessionId: "ws_123", decision: "changes_requested", feedback: "Please add a unit test" },
  });

  const reply = translateNativeSurfaceHostAction(
    { action: "tui.submit_prompt", payload: { text: "Use Postgres", messageId: "msg_7" } },
    { workSessionId: "ws_123" },
  );
  assert.deepEqual(reply, {
    supported: true,
    authority: "kontrol",
    tool: "resolve_agent_message",
    arguments: { messageId: "msg_7", reply: "Use Postgres" },
  });

  const forbiddenSpawn = translateNativeSurfaceHostAction(
    { action: "tui.new_session", payload: {} },
    { workSessionId: "ws_123" },
  );
  assert.equal(forbiddenSpawn.supported, false);
}

// 5. MCP await_work_session_events / await_workspace_events conditional projection
async function testMcpEventProjection(): Promise<void> {
  const sampleEvents: KontrolSurfaceSourceEvent[] = [
    makeEvent({ seq: 1, id: "e1", type: "agent.run.started" }),
    makeEvent({
      seq: 2,
      id: "e2",
      type: "agent.run.output_delta",
      payload: { agentId: "hermes", text: "Working..." },
    }),
    makeEvent({
      seq: 3,
      id: "e3",
      type: "approval.requested",
      payload: { agentId: "hermes", approvalId: "apr_99", title: "Approve edit", options: [] },
    }),
  ];

  async function callWithConnectionContext(
    connectionContext: BridgeConfig["connectionContext"],
  ): Promise<{
    sessionStructured: Record<string, unknown>;
    workspaceStructured: Record<string, unknown>;
  }> {
    const server = new McpServer({ name: "kontrol-test", version: "1.0.0" });
    const fakeConfig = {
      principalRole: "reviewer",
      connectionContext,
      workspaces: { getWorkspace: () => ({ id: "wsp_1", root: "/tmp" }) },
      workSessions: {
        get: (id: string) =>
          id === "ws_123"
            ? { id: "ws_123", workspaceSessionId: "wsp_1", ownerContextId: "owner_1", status: "running", completionPolicy: "webui_approval_required" }
            : undefined,
      },
      eventStore: {
        waitForEventsAfter: async () => sampleEvents,
        waitForMatchingEventAfter: async () => undefined,
        waitForWorkspaceEventsAfter: async () => sampleEvents,
      },
    } as unknown as BridgeConfig;

    registerEventTools(server, fakeConfig);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);

    const sessionRes = await client.callTool({
      name: "await_work_session_events",
      arguments: { sessionId: "ws_123", afterSeq: 0, timeoutMs: 1000 },
    });
    assert.equal(sessionRes.isError, undefined, `await_work_session_events failed: ${JSON.stringify(sessionRes.content)}`);
    const workspaceRes = await client.callTool({
      name: "await_workspace_events",
      arguments: { workspaceId: "wsp_1", afterSeq: 0, timeoutMs: 0 },
    });
    assert.equal(workspaceRes.isError, undefined, `await_workspace_events failed: ${JSON.stringify(workspaceRes.content)}`);

    await client.close();
    await server.close();
    return {
      sessionStructured: (sessionRes.structuredContent ?? {}) as Record<string, unknown>,
      workspaceStructured: (workspaceRes.structuredContent ?? {}) as Record<string, unknown>,
    };
  }

  // Case A: Non-TUI / ChatGPT WebUI client (even with a TUI-like clientPlatformHint) -> NO nativeSurfaceActions
  const nonTui = await callWithConnectionContext({
    authenticatedRole: "reviewer",
    trustedOwnerContextId: "owner_1",
    clientPlatformHint: "crush-tui",
  });
  assert.equal("nativeSurfaceActions" in nonTui.sessionStructured, false);
  assert.equal("nativeSurfaceActions" in nonTui.workspaceStructured, false);

  // Case B: Negotiated io.kontrol.nativeSurface client with filtered actions -> emits ONLY requested actions
  const tuiCap = parseNativeSurfaceCapability({
    extensions: {
      [NATIVE_SURFACE_CAPABILITY]: {
        version: 1,
        actions: ["chat.append", "approval.open"],
      },
    },
  });
  const tui = await callWithConnectionContext({
    authenticatedRole: "reviewer",
    trustedOwnerContextId: "owner_1",
    nativeSurfaceCapability: tuiCap,
  });
  const sessionActions = tui.sessionStructured.nativeSurfaceActions as Array<{ action: string }>;
  const workspaceActions = tui.workspaceStructured.nativeSurfaceActions as Array<{ action: string }>;
  assert.ok(Array.isArray(sessionActions));
  assert.deepEqual(
    sessionActions.map((a) => a.action),
    ["chat.append", "approval.open"],
  );
  assert.deepEqual(
    workspaceActions.map((a) => a.action),
    ["chat.append", "approval.open"],
  );

  // Sanity check capability filter directly
  const direct = projectKontrolEventsForCapability(sampleEvents, tuiCap!);
  assert.equal(direct.length, 2);
}

await testMcpEventProjection();
console.log("native-surface projector.test.ts: all assertions passed");
