import assert from "node:assert/strict";
import {
  HOST_ACTION_SCHEMA_VERSION,
  IMPLEMENTED_NATIVE_SURFACE_ACTION_KINDS,
  NATIVE_SURFACE_CAPABILITY,
  NATIVE_SURFACE_DISPATCH_TOOL,
  NATIVE_SURFACE_PROTOCOL_VERSION,
  NativeSurfaceReducer,
  NativeSurfaceStore,
  SUPPORTED_NATIVE_SURFACE_HOST_ACTION_KINDS,
  SURFACE_ACTION_SCHEMA_VERSION,
  nativeSurfaceActionSchema,
  parseNativeSurfaceCapability,
  projectKontrolEventToNativeSurface,
  projectKontrolEventsForCapability,
  sanitizeSurfaceText,
  sanitizeSurfaceValue,
  serverNativeSurfaceCapabilityAdvertisement,
  translateNativeSurfaceHostAction,
  type KontrolSurfaceSourceEvent,
} from "./index.js";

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
    payload: { agentId: "agent_1", agentName: "hermes", runId: "run_1", workSessionId: "ws_123" },
    createdAt: "2026-11-22T17:00:00.000Z",
    ...overrides,
  };
}

// 1. Terminal-control sanitization (OSC title/clipboard, CSI, C1, DCS, C0/DEL, nested keys, valid base64)
{
  assert.equal(sanitizeSurfaceText("\x1b[31;1mred\x1b[0m \x1b[2Jclear"), "red clear");
  assert.equal(sanitizeSurfaceText("a\x1b]0;evil-title\x07b"), "ab");
  assert.equal(sanitizeSurfaceText("clip\x1b]52;c;YWJj\x1b\\done"), "clipdone");
  assert.equal(sanitizeSurfaceText("c1\x9b31m\x9d0;title\x9c\x90dcs\x9cok"), "c1ok");
  assert.equal(sanitizeSurfaceText("dcs\x1bP1$r\x1b\\ctrl\x00\x07\x7f\t\nkeep"), "dcsctrl\t\nkeep");
  const validB64 = "SGVsbG8gd29ybGQh+/09AZaz==";
  assert.equal(sanitizeSurfaceText(validB64), validB64);

  const nested = sanitizeSurfaceValue({
    ["key\x1b[31m"]: {
      cmd: "echo \x1b]0;pwn\x07ok",
      items: ["\x9b2Jhello", validB64],
    },
  });
  assert.deepEqual(nested, {
    key: {
      cmd: "echo ok",
      items: ["hello", validB64],
    },
  });
}

// 2. Exact upstream v2 SurfaceAction schema strictness
{
  const validZeroSeq = nativeSurfaceActionSchema.parse({
    action: "status.update",
    agent: "hermes",
    session_id: "ws_1",
    payload: {},
    seq: 0,
    at: "2026-11-22T17:00:00.000Z",
  });
  assert.equal(validZeroSeq.seq, 0);

  const invalidCases: Array<Record<string, unknown>> = [
    { action: "chat.append", agent: "", session_id: "ws_1", payload: {}, seq: 1, at: "2026-11-22T17:00:00.000Z" },
    { action: "chat.append", agent: "hermes", session_id: null, payload: {}, seq: 1, at: "2026-11-22T17:00:00.000Z" },
    { action: "chat.append", agent: "hermes", session_id: "", payload: {}, seq: 1, at: "2026-11-22T17:00:00.000Z" },
    { action: "chat.append", agent: "hermes", session_id: "ws_1", payload: {}, seq: -1, at: "2026-11-22T17:00:00.000Z" },
    { action: "chat.append", agent: "hermes", session_id: "ws_1", payload: {}, seq: 1, at: "not-a-date" },
    { action: "chat.append", agent: "hermes", session_id: "ws_1", payload: {}, seq: 1, at: "2026-11-22T17:00:00.000Z", extraKey: true },
  ];
  for (const invalid of invalidCases) {
    assert.equal(nativeSurfaceActionSchema.safeParse(invalid).success, false, `Expected schema rejection for ${JSON.stringify(invalid)}`);
  }
}

// 3. Honest capability advertisement & negotiation (no unimplemented enums)
{
  const advertised = serverNativeSurfaceCapabilityAdvertisement();
  assert.equal(advertised.version, NATIVE_SURFACE_PROTOCOL_VERSION);
  assert.equal(advertised.surfaceActionSchemaVersion, SURFACE_ACTION_SCHEMA_VERSION);
  assert.equal(advertised.hostActionSchemaVersion, HOST_ACTION_SCHEMA_VERSION);
  assert.equal(advertised.dispatchTool, NATIVE_SURFACE_DISPATCH_TOOL);
  assert.deepEqual(advertised.surfaceActions, [...IMPLEMENTED_NATIVE_SURFACE_ACTION_KINDS]);
  assert.deepEqual(advertised.hostActions, [...SUPPORTED_NATIVE_SURFACE_HOST_ACTION_KINDS]);
  assert.equal((advertised.surfaceActions as string[]).includes("client.request"), false);
  assert.equal((advertised.surfaceActions as string[]).includes("client.request_resolved"), false);
  assert.equal((advertised.hostActions as string[]).includes("tui.cancel_turn"), false);

  assert.equal(parseNativeSurfaceCapability(undefined), undefined);
  assert.equal(parseNativeSurfaceCapability({ extensions: {} }), undefined);
  assert.equal(parseNativeSurfaceCapability({ extensions: { [NATIVE_SURFACE_CAPABILITY]: { version: 2 } } }), undefined);

  const filtered = parseNativeSurfaceCapability({
    extensions: {
      [NATIVE_SURFACE_CAPABILITY]: {
        version: 1,
        surfaceActions: ["chat.append", "client.request", "approval.open", "chat.append"],
        hostActions: ["kontrol.message.reply", "tui.submit_prompt", "tui.cancel_turn", "kontrol.approval.present"],
      },
    },
  });
  assert.ok(filtered);
  assert.deepEqual(filtered.surfaceActions, ["chat.append", "approval.open"]);
  assert.deepEqual(filtered.hostActions, ["kontrol.message.reply", "kontrol.approval.present"]);
}

// 4. Raw ACP session/update parity (including session_config_options_update, user_notice, session_notice + sanitization)
{
  const rawEvents: KontrolSurfaceSourceEvent[] = [
    makeEvent({
      seq: 10,
      id: "evt_chunk",
      type: "agent.run.output_delta",
      payload: {
        agentName: "crush",
        channel: "session/update",
        raw: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\x1b[31mHello\x1b[0m " } } },
      },
    }),
    makeEvent({
      seq: 11,
      id: "evt_cfg",
      type: "agent.run.output_delta",
      payload: {
        agentName: "crush",
        channel: "session/update",
        raw: { update: { sessionUpdate: "session_config_options_update", configOptions: [{ id: "model", value: "gpt-5" }] } },
      },
    }),
    makeEvent({
      seq: 12,
      id: "evt_user_notice",
      type: "agent.run.output_delta",
      payload: {
        agentName: "crush",
        channel: "session/update",
        raw: { update: { sessionUpdate: "user_notice", message: "Rate limit \x1b]0;spoof\x07approaching" } },
      },
    }),
    makeEvent({
      seq: 13,
      id: "evt_session_notice",
      type: "agent.run.output_delta",
      payload: {
        agentName: "crush",
        channel: "session/update",
        raw: { update: { sessionUpdate: "session_notice", content: { type: "text", text: "Switched branch\x9b2J" } } },
      },
    }),
  ];

  const actions = rawEvents.flatMap((e) => projectKontrolEventToNativeSurface(e));
  assert.equal(actions.length, 4);
  for (const a of actions) assertStrictSurfaceActionShape(a);
  assert.equal(actions[0].payload.text, "Hello ");
  assert.equal(actions[1].action, "status.update");
  assert.equal(actions[1].payload.updateKind, "session_config_options_update");
  assert.equal(actions[2].action, "status.update");
  assert.equal(actions[2].payload.noticeKind, "user_notice");
  assert.equal(actions[2].payload.notice, "Rate limit approaching");
  assert.equal(actions[3].action, "status.update");
  assert.equal(actions[3].payload.noticeKind, "session_notice");
  assert.equal(actions[3].payload.notice, "Switched branch");
}

// 5. Real producer-shaped fixtures: policy.approval_requested, review.feedback.provided,
//    agent.message.reply_accepted, agent.message.resolved, lifecycle events, transcript compaction
{
  const policyApprovalEvent = makeEvent({
    seq: 20,
    id: "evt_policy_ask",
    type: "policy.approval_requested",
    payload: {
      approvalId: "apr_policy_1",
      workspaceId: "wsp_1",
      workSessionId: "ws_123",
      runId: "run_1",
      principalId: "reviewer-token",
      tool: "bash",
      path: "/repo",
      command: "rm -rf \x1b[31mbuild\x1b[0m",
      approvalKey: "tool:bash",
      approvalKeyType: "default",
      origin: "work_session",
      requestedAt: "2026-11-22T17:00:00.000Z",
      expiresAt: "2026-11-22T17:10:00.000Z",
      options: [
        { id: "approve", label: "Approve once", effect: "approve", scope: "once" },
        { id: "deny", label: "Deny", effect: "deny" },
      ],
    },
  });
  const approvalActions = projectKontrolEventToNativeSurface(policyApprovalEvent, {
    resolveApprovalPresentation: (approvalId, workspaceId) => ({
      workspaceId: workspaceId ?? "wsp_1",
      reviewerContextId: "rc_1",
      deliveryCorrelationId: `del_${approvalId}`,
      state: "delivery_pending",
      presentationRequired: true,
    }),
  });
  assert.equal(approvalActions.length, 1);
  assertStrictSurfaceActionShape(approvalActions[0]);
  assert.equal(approvalActions[0].action, "approval.open");
  assert.equal(approvalActions[0].payload.command, "rm -rf build");
  assert.deepEqual(approvalActions[0].payload.presentation, {
    state: "delivery_pending",
    workspaceId: "wsp_1",
    presentationRequired: true,
    reviewerContextId: "rc_1",
    deliveryCorrelationId: "del_apr_policy_1",
  });

  // Real review.feedback.provided shape from src/review-workflow.ts
  const feedbackActions = projectKontrolEventToNativeSurface(
    makeEvent({
      seq: 21,
      id: "evt_fb",
      type: "review.feedback.provided",
      payload: {
        feedbackId: "fb_1",
        submissionId: "sub_1",
        reviewedDiffHash: "a".repeat(64),
        verdict: "changes_requested",
        comments: "Add regression tests",
        requiredActions: ["Add test"],
        allowedNextActions: ["edit"],
        reviewerId: "reviewer-token",
      },
    }),
  );
  assert.equal(feedbackActions[0].action, "status.update");
  assert.equal(feedbackActions[0].payload.verdict, "changes_requested");
  assert.equal(feedbackActions[0].payload.comments, "Add regression tests");
  assert.equal(feedbackActions[0].payload.reviewedDiffHash, "a".repeat(64));

  // Real agent.message.reply_accepted shape from src/bridge/message-tools.ts
  const replyActions = projectKontrolEventToNativeSurface(
    makeEvent({
      seq: 22,
      id: "evt_reply",
      type: "agent.message.reply_accepted",
      payload: {
        messageId: "msg_1",
        replyId: "rep_1",
        replyRevision: 1,
        status: "pending",
        replyBody: "Use SQLite transactions",
        destinationAgentId: "agent_1",
        destinationAgentName: "hermes",
        replyToKind: "question",
      },
    }),
  );
  assert.equal(replyActions[0].action, "chat.append");
  assert.equal(replyActions[0].payload.role, "user");
  assert.equal(replyActions[0].payload.text, "Use SQLite transactions");
  assert.equal(replyActions[0].payload.replyId, "rep_1");

  // Real agent.message.resolved shape (NO body) -> status.update, NEVER blank chat message
  const resolvedActions = projectKontrolEventToNativeSurface(
    makeEvent({
      seq: 23,
      id: "evt_resolved",
      type: "agent.message.resolved",
      payload: { messageId: "msg_1", replyToKind: "question" },
    }),
  );
  assert.equal(resolvedActions[0].action, "status.update");
  assert.equal(resolvedActions[0].payload.phase, "agent_message_resolved");

  // Lifecycle events: failed_protocol, cancellation_requested, worker.attempt.exited (non-terminal!),
  // agent.dispatch.uncertain, agent.dispatch.failed, agent.run.transcript_checkpoint
  const protoFail = projectKontrolEventToNativeSurface(makeEvent({ seq: 24, id: "e24", type: "agent.run.failed_protocol", payload: { reason: "exited without submit" } }));
  assert.deepEqual(protoFail.map((a) => a.action), ["error.append", "session.lifecycle"]);
  assert.equal(protoFail[1].payload.state, "failed_protocol");
  assert.equal(protoFail[1].payload.terminal, true);

  const cancelling = projectKontrolEventToNativeSurface(makeEvent({ seq: 25, id: "e25", type: "agent.run.cancellation_requested", payload: { cancellationRequestId: "cr_1" } }));
  assert.equal(cancelling[0].action, "status.update");
  assert.equal(cancelling[0].payload.phase, "cancelling");
  assert.equal(cancelling[0].payload.terminal, false);

  const attemptExited = projectKontrolEventToNativeSurface(makeEvent({ seq: 26, id: "e26", type: "worker.attempt.exited", payload: { resumable: true, reason: "process exited while awaiting review" } }));
  assert.equal(attemptExited[0].action, "status.update");
  assert.equal(attemptExited[0].payload.terminal, false);
  assert.equal(attemptExited[0].payload.resumable, true);

  const uncertain = projectKontrolEventToNativeSurface(makeEvent({ seq: 27, id: "e27", type: "agent.dispatch.uncertain", payload: { reason: "timeout after send" } }));
  assert.equal(uncertain[0].action, "status.update");
  assert.equal(uncertain[0].payload.reconciliationRequired, true);

  const dispatchFail = projectKontrolEventToNativeSurface(makeEvent({ seq: 28, id: "e28", type: "agent.dispatch.failed", payload: { reason: "503" } }));
  assert.deepEqual(dispatchFail.map((a) => a.action), ["error.append", "status.update"]);

  const compacted = projectKontrolEventToNativeSurface(makeEvent({
    seq: 29,
    id: "e29",
    type: "agent.run.transcript_checkpoint",
    payload: { compacted: true, originalTelemetryCount: 150, cutoff: "2026-11-22T16:00:00.000Z", compactedAt: "2026-11-22T17:00:00.000Z" },
  }));
  assert.equal(compacted[0].action, "status.update");
  assert.equal(compacted[0].payload.history_truncated, true);
  assert.equal(compacted[0].payload.transcript_compacted, true);
}

// 6. Session-isolated NativeSurfaceReducer & multi-session NativeSurfaceStore
{
  const single = new NativeSurfaceReducer("ws_A");
  single.apply({
    action: "chat.append",
    agent: "crush",
    session_id: "ws_A",
    payload: { role: "assistant", text: "hi" },
    seq: 1,
    at: "2026-11-22T17:00:00.000Z",
  });
  assert.throws(
    () => single.apply({
      action: "chat.append",
      agent: "hermes",
      session_id: "ws_B",
      payload: { role: "assistant", text: "foreign" },
      seq: 2,
      at: "2026-11-22T17:00:01.000Z",
    }),
    /rejected foreign session/,
  );

  // Interleaved workspace events with identical tool_call_id across two sessions
  const store = new NativeSurfaceStore();
  store.applyMany([
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 1, id: "a1", sessionId: "ws_A", type: "agent.run.output_delta", payload: { agentName: "crush", text: "Alpha" } })),
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 2, id: "b1", sessionId: "ws_B", type: "agent.run.output_delta", payload: { agentName: "hermes", text: "Beta" } })),
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 3, id: "a2", sessionId: "ws_A", type: "agent.tool.started", payload: { agentName: "crush", toolCallId: "tc_shared", title: "A tool" } })),
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 4, id: "b2", sessionId: "ws_B", type: "agent.tool.completed", payload: { agentName: "hermes", toolCallId: "tc_shared", title: "B tool" } })),
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 5, id: "a3", sessionId: "ws_A", type: "policy.approval_requested", payload: { approvalId: "apr_A", tool: "write", options: [] } })),
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 6, id: "b3", sessionId: "ws_B", type: "agent.plan.updated", payload: { entries: [{ content: "B step" }] } })),
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 7, id: "b4", sessionId: "ws_B", type: "agent.run.approved", payload: { agentName: "hermes" } })),
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 8, id: "a4", sessionId: "ws_A", type: "agent.run.transcript_checkpoint", payload: { compacted: true, originalTelemetryCount: 10 } })),
  ]);

  const viewA = store.getSession("ws_A")!;
  const viewB = store.getSession("ws_B")!;
  assert.equal(viewA.messages[0].text, "Alpha");
  assert.equal(viewB.messages[0].text, "Beta");
  const toolA = Object.values(viewA.tools).find((t) => t.tool_call_id === "tc_shared")!;
  const toolB = Object.values(viewB.tools).find((t) => t.tool_call_id === "tc_shared")!;
  assert.equal(toolA.title, "A tool");
  assert.equal(toolA.status, "in_progress");
  assert.equal(toolB.title, "B tool");
  assert.equal(toolB.status, "completed");
  assert.ok(viewA.pendingApprovals.apr_A);
  assert.equal(Object.keys(viewB.pendingApprovals).length, 0);
  assert.equal(viewA.plan.length, 0);
  assert.equal(viewB.plan.length, 1);
  assert.equal(viewA.terminal, false);
  assert.equal(viewB.terminal, true);
  assert.equal(viewA.historyTruncated, true);
  assert.equal(viewB.historyTruncated, false);

  // Handoff within ONE work session: two runs/agents reusing tool_call_id "tc_same"
  // must NOT overwrite each other and must keep message provenance distinct.
  const handoffReducer = new NativeSurfaceReducer("ws_handoff");
  for (const act of [
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 1, id: "h1", sessionId: "ws_handoff", type: "agent.run.output_delta", payload: { agentId: "agent_A", agentName: "hermes", runId: "run_1", text: "From Hermes" } })),
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 2, id: "h2", sessionId: "ws_handoff", type: "agent.tool.started", payload: { agentId: "agent_A", agentName: "hermes", runId: "run_1", toolCallId: "tc_same", title: "Hermes grep" } })),
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 3, id: "h3", sessionId: "ws_handoff", type: "agent.run.output_delta", payload: { agentId: "agent_B", agentName: "crush", runId: "run_2", text: "From Crush" } })),
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 4, id: "h4", sessionId: "ws_handoff", type: "agent.tool.completed", payload: { agentId: "agent_B", agentName: "crush", runId: "run_2", toolCallId: "tc_same", title: "Crush grep" } })),
  ]) {
    handoffReducer.apply(act);
  }
  const handoffView = handoffReducer.snapshot();
  assert.equal(handoffView.messages.length, 2, "messages from different post-handoff runs/agents must not merge");
  assert.equal(handoffView.messages[0].agent, "hermes");
  assert.equal(handoffView.messages[0].runId, "run_1");
  assert.equal(handoffView.messages[1].agent, "crush");
  assert.equal(handoffView.messages[1].runId, "run_2");
  assert.equal(Object.keys(handoffView.tools).length, 2, "identical tool_call_id across post-handoff runs must not collide");
  assert.equal(handoffView.tools["run_1:agent_A:tc_same"].title, "Hermes grep");
  assert.equal(handoffView.tools["run_2:agent_B:tc_same"].title, "Crush grep");
}

// 7. Upstream v3 HostAction + Kontrol-namespaced translations (strict consistency & safe semantics!)
{
  // Conflicting outer vs nested sessionId / workspaceId MUST fail closed!
  const sessionMismatch = translateNativeSurfaceHostAction(
    { action: "tui.submit_prompt", agent: "hermes", session_id: "ws_B", text: "hi" },
    { workSessionId: "ws_A" },
  );
  assert.equal(sessionMismatch.supported, false);
  assert.equal(sessionMismatch.code, "native_surface_session_context_mismatch");

  const workspaceMismatch = translateNativeSurfaceHostAction(
    { action: "kontrol.approval.present", approvalId: "apr_1", workspaceId: "wsp_B", reviewerContextId: "rc", uiGeneration: "g", deliveryCorrelationId: "d" },
    { workspaceId: "wsp_A" },
  );
  assert.equal(workspaceMismatch.supported, false);
  assert.equal(workspaceMismatch.code, "native_surface_workspace_context_mismatch");

  // Untargeted prompt -> agent_prompt (NEVER passive note, NEVER review verdict!)
  const promptCmd = translateNativeSurfaceHostAction(
    { action: "tui.submit_prompt", agent: "hermes", text: "Check edge cases please" },
    { workSessionId: "ws_123" },
  );
  assert.deepEqual(promptCmd, {
    supported: true,
    authority: "kontrol",
    kind: "agent_prompt",
    sessionId: "ws_123",
    expectedAgent: "hermes",
    text: "Check edge cases please",
  });

  // Explicit passive note -> kontrol.reviewer.note
  const noteCmd = translateNativeSurfaceHostAction(
    { action: "kontrol.reviewer.note", agent: "hermes", text: "FYI background context" },
    { workSessionId: "ws_123" },
  );
  assert.deepEqual(noteCmd, {
    supported: true,
    authority: "kontrol",
    kind: "post_reviewer_message",
    sessionId: "ws_123",
    expectedAgent: "hermes",
    body: "FYI background context",
  });

  // Reply to open agent message -> resolve_agent_message with exact sessionId + messageId
  const reply = translateNativeSurfaceHostAction(
    { action: "prompt", agent: "hermes", text: "Use Postgres", messageId: "msg_7" },
    { workSessionId: "ws_123" },
  );
  assert.deepEqual(reply, {
    supported: true,
    authority: "kontrol",
    kind: "resolve_agent_message",
    sessionId: "ws_123",
    expectedAgent: "hermes",
    messageId: "msg_7",
    reply: "Use Postgres",
  });

  // cancel_permission MUST map to approval_cancel (NEVER decision: "deny"!)
  const cancelPerm = translateNativeSurfaceHostAction(
    {
      action: "cancel_permission",
      agent: "hermes",
      permissionId: "apr_42",
      workspaceId: "wsp_1",
      uiGeneration: "tui-gen-1",
      deliveryCorrelationId: "del_1",
      presentationCorrelationId: "pres_1",
    },
  );
  assert.deepEqual(cancelPerm, {
    supported: true,
    authority: "kontrol",
    kind: "approval_cancel",
    approvalId: "apr_42",
    workspaceId: "wsp_1",
    uiGeneration: "tui-gen-1",
    deliveryCorrelationId: "del_1",
    presentationCorrelationId: "pres_1",
  });

  // policy.approval.cancelled projects approval.close with status=cancelled & option_id=null
  const cancelledClose = projectKontrolEventToNativeSurface(
    makeEvent({
      seq: 30,
      id: "e30",
      type: "policy.approval.cancelled",
      payload: { approvalId: "apr_42", decision: "cancel", status: "cancelled", optionId: null, effect: null },
    }),
  );
  assert.equal(cancelledClose[0].action, "approval.close");
  assert.equal(cancelledClose[0].payload.status, "cancelled");
  assert.equal(cancelledClose[0].payload.decision, "cancel");
  assert.equal(cancelledClose[0].payload.option_id, null);

  // Explicit review verdict -> kontrol.review.feedback
  const verdict = translateNativeSurfaceHostAction(
    {
      action: "kontrol.review.feedback",
      sessionId: "ws_123",
      submissionId: "sub_9",
      diffSha256: "b".repeat(64),
      reviewEpoch: 2,
      verdict: "approve",
      comments: "LGTM",
    },
  );
  assert.equal(verdict.supported, true);
  assert.equal(verdict.kind, "review_feedback");

  // Upstream v3 permission response with presentation correlations
  const perm = translateNativeSurfaceHostAction(
    {
      action: "tui.select_permission",
      agent: "hermes",
      permissionId: "apr_42",
      optionId: "approve",
      workspaceId: "wsp_1",
      uiGeneration: "tui-gen-1",
      deliveryCorrelationId: "del_1",
      presentationCorrelationId: "pres_1",
    },
  );
  assert.deepEqual(perm, {
    supported: true,
    authority: "kontrol",
    kind: "approval_decide",
    approvalId: "apr_42",
    decision: "approve",
    workspaceId: "wsp_1",
    uiGeneration: "tui-gen-1",
    deliveryCorrelationId: "del_1",
    presentationCorrelationId: "pres_1",
  });

  // tui.cancel_turn MUST NOT map to cancel_work_session (work-session destruction)
  const cancelTurn = translateNativeSurfaceHostAction(
    { action: "tui.cancel_turn", agent: "hermes" },
    { workSessionId: "ws_123" },
  );
  assert.equal(cancelTurn.supported, false);
  assert.equal(cancelTurn.code, "unsupported_host_action");

  // Capability filtering sanity check
  const cap = parseNativeSurfaceCapability({
    extensions: { [NATIVE_SURFACE_CAPABILITY]: { version: 1, surfaceActions: ["chat.append"] } },
  })!;
  const filtered = projectKontrolEventsForCapability(
    [
      makeEvent({ seq: 1, id: "e1", type: "agent.run.started" }),
      makeEvent({ seq: 2, id: "e2", type: "agent.run.output_delta", payload: { text: "ok" } }),
    ],
    cap,
  );
  assert.deepEqual(filtered.map((a) => a.action), ["chat.append"]);

  // Merged streaming chunks preserve firstSeq and advance lastSeq (and seq)
  const chunkStore = new NativeSurfaceStore();
  chunkStore.applyMany([
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 10, id: "c1", type: "agent.run.output_delta", payload: { text: "Hello " } })),
    ...projectKontrolEventToNativeSurface(makeEvent({ seq: 11, id: "c2", type: "agent.run.output_delta", payload: { text: "world" } })),
  ]);
  const chunkView = chunkStore.getSession("ws_123")!;
  assert.equal(chunkView.messages.length, 1);
  assert.equal(chunkView.messages[0].text, "Hello world");
  assert.equal(chunkView.messages[0].firstSeq, 10);
  assert.equal(chunkView.messages[0].lastSeq, 11);
  assert.equal(chunkView.messages[0].seq, 11);

  // projectAppSurface uses rewriteUri callback (never raw namespace string concat)
  const { projectAppSurface, WORKSPACE_APP_URI } = await import("../workspace-app-resource.js");
  const expectedProjected = WORKSPACE_APP_URI.replace("ui://kontrol/", "ui://gateway/kontrol/");
  const rewritten = projectAppSurface({
    rewriteUri: (uri) => uri.replace("ui://kontrol/", "ui://gateway/kontrol/"),
  });
  assert.equal(rewritten.resourceUri, expectedProjected);
  assert.equal((rewritten.metadata.ui as Record<string, unknown>).resourceUri, expectedProjected);
  assert.equal(rewritten.metadata["openai/outputTemplate"], expectedProjected);

  // P1 #2: Capability advertisement must NOT claim generic unsolicited prompt support;
  // it advertises kontrol.message.reply and hostActionFeatures.prompt = { messageReply: true, unsolicited: false }.
  const { serverNativeSurfaceCapabilityAdvertisement } = await import("./types.js");
  const adv = serverNativeSurfaceCapabilityAdvertisement();
  const advHostActions = adv.hostActions as string[];
  assert.ok(advHostActions.includes("kontrol.message.reply"), "kontrol.message.reply must be advertised");
  assert.equal(advHostActions.includes("prompt"), false, "generic unsolicited prompt must not be advertised as generally supported");
  assert.equal(advHostActions.includes("tui.submit_prompt"), false, "generic unsolicited tui.submit_prompt must not be advertised as generally supported");
  assert.deepEqual(adv.hostActionFeatures, {
    prompt: {
      messageReply: true,
      unsolicited: false,
    },
  });
  const explicitReply = translateNativeSurfaceHostAction({
    action: "kontrol.message.reply",
    sessionId: "ws_123",
    messageId: "msg_77",
    text: "Explicit reply via kontrol.message.reply",
  });
  assert.deepEqual(explicitReply, {
    supported: true,
    authority: "kontrol",
    kind: "resolve_agent_message",
    sessionId: "ws_123",
    messageId: "msg_77",
    reply: "Explicit reply via kontrol.message.reply",
  });
}

console.log("native-surface projector.test.ts: all assertions passed");
