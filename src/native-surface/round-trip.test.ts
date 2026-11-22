/**
 * End-to-end HTTP / MCP / ACP round-trip test for `io.kontrol.nativeSurface`.
 *
 * Proves on a real Express + SQLite + MCP Kontrol server:
 * 1. Modern stateless MCP `initialize` persists `io.kontrol.nativeSurface`
 *    strictly per client instance (never inherited by a second client under the
 *    same authenticated principal).
 * 2. Conditional registration of `dispatch_native_surface_host_action`: visible
 *    to the negotiated native-surface instance, absent from non-native clients.
 * 3. Real ACP HTTP adapter ingress (`/acp/runs/:run_id/events`) injects
 *    server-owned authoritative `agentId` + `agentName` (rejecting adapter
 *    spoofing) and sanitizes terminal control sequences before emitting
 *    `nativeSurfaceActions`.
 * 4. Real `policy.approval_requested` flows through `approval.open` with
 *    canonical presentation metadata, enforces the `ApprovalPresentationStore`
 *    gate (`present -> acknowledge -> decide`) via
 *    `dispatch_native_surface_host_action`, and honors `clientMutationId`
 *    idempotency.
 * 5. `tui.submit_prompt` resolves an open agent clarification message (with
 *    exact `sessionId + messageId`) and projects `agent.message.reply_accepted`;
 *    `tui.cancel_turn` fails closed without cancelling the work session.
 * 6. Cursor reconnect replay into `NativeSurfaceStore` recovers state, and a
 *    strict `native_surface_round_trip` operational qualification receipt
 *    passes `evaluateOperationalQualification`.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../server.js";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/client.js";
import { createAgentRegistryManager } from "../acp-registry.js";
import { createAgentMessageManager } from "../agent-messages.js";
import { createWorkSessionManager } from "../work-sessions.js";
import {
  NATIVE_SURFACE_CAPABILITY,
  NATIVE_SURFACE_DISPATCH_TOOL,
  NativeSurfaceStore,
  nativeSurfaceActionSchema,
  type NativeSurfaceAction,
} from "./index.js";
import { RuntimeQualificationReceiptStore } from "../qualification/runtime-receipts.js";
import { deriveNativeSurfaceSubjectFingerprint } from "../qualification/runtime-qualification.js";
import { evaluateOperationalQualification } from "../qualification/operational-status.js";

const workspaceRoot = mkdtempSync(join(tmpdir(), "kontrol-ns-workspace-"));
const stateDir = mkdtempSync(join(tmpdir(), "kontrol-ns-state-"));
const configDir = mkdtempSync(join(tmpdir(), "kontrol-ns-config-"));
const worktreeRoot = mkdtempSync(join(tmpdir(), "kontrol-ns-worktrees-"));
mkdirSync(workspaceRoot, { recursive: true });
writeFileSync(join(workspaceRoot, "README.md"), "native surface round-trip test\n");

const reviewerSecret = "ns-roundtrip-reviewer-secret-32chars-01";
const agentSecret = "ns-roundtrip-agent-secret-32chars-0001";
const adapterSecret = "ns-roundtrip-adapter-secret-32chars-01";
const tunnelReviewerSecret = "ns-roundtrip-tunnel-reviewer-32chars-1";
writeFileSync(join(configDir, "tunnel-reviewer.secret"), tunnelReviewerSecret, { mode: 0o600 });

const config = loadConfig({
  KONTROL_CONFIG_DIR: configDir,
  KONTROL_ALLOWED_ROOTS: workspaceRoot,
  KONTROL_STATE_DIR: stateDir,
  KONTROL_WORKTREE_ROOT: worktreeRoot,
  KONTROL_AUTH_MODE: "tunnel",
  KONTROL_ACP_ENABLED: "true",
  KONTROL_ACP_AGENT_SECRET: agentSecret,
  KONTROL_ACP_REVIEWER_SECRET: reviewerSecret,
  KONTROL_ACP_ADAPTER_SECRET: adapterSecret,
  KONTROL_TUNNEL_REVIEWER_SECRET: tunnelReviewerSecret,
  KONTROL_POLICY_MODE: "ask",
  KONTROL_APPROVAL_PRESENTATION_ENFORCEMENT: "1",
  KONTROL_TOOL_MODE: "full",
  KONTROL_LOG_LEVEL: "error",
  KONTROL_BUILD_ID: "native-surface-e2e-build",
});

const running = createServer(config);
const httpServer = running.app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => httpServer.once("listening", resolve));
const address = httpServer.address();
assert.ok(address && typeof address === "object");
const baseUrl = `http://127.0.0.1:${address.port}`;
const mcpUrl = `${baseUrl}/mcp`;

let rpcSeq = 0;

async function modernRpc(
  instanceId: string,
  method: string,
  params: Record<string, unknown>,
  options?: { clientCapabilities?: Record<string, unknown>; clientName?: string },
): Promise<{ status: number; payload: any }> {
  const response = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      "x-kontrol-tunnel-reviewer": tunnelReviewerSecret,
      "x-kontrol-client-instance": instanceId,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcSeq,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: options?.clientName ?? "test-host", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": options?.clientCapabilities ?? {},
        },
      },
    }),
  });
  const text = await response.text();
  return { status: response.status, payload: text.trim() ? JSON.parse(text) : undefined };
}

let dbHandle: ReturnType<typeof openDatabase> | undefined;

try {
  // 1a. Verify stateful 2025 `initialize` advertises exact io.kontrol.nativeSurface metadata
  const statefulInitRes = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-kontrol-tunnel-reviewer": tunnelReviewerSecret,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcSeq,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: { extensions: { [NATIVE_SURFACE_CAPABILITY]: { version: 1 } } },
        clientInfo: { name: "crush-tui", version: "1.0.0" },
      },
    }),
  });
  assert.equal(statefulInitRes.status, 200);
  const statefulBody = await statefulInitRes.text();
  const statefulData = statefulBody.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n") || statefulBody;
  const statefulInitJson = JSON.parse(statefulData);
  const serverExt = statefulInitJson?.result?.capabilities?.extensions?.[NATIVE_SURFACE_CAPABILITY];
  assert.ok(serverExt, "server initialize must advertise io.kontrol.nativeSurface");
  assert.equal(serverExt.version, 1);
  assert.equal(serverExt.surfaceActionSchemaVersion, 2);
  assert.equal(serverExt.hostActionSchemaVersion, 3);
  assert.equal(serverExt.dispatchTool, NATIVE_SURFACE_DISPATCH_TOOL);
  assert.equal(serverExt.surfaceActions.includes("client.request"), false);

  // 1b. Modern stateless 2026 discovery: Client A negotiates io.kontrol.nativeSurface ONCE;
  //     Client B (same authenticated principal, different x-kontrol-client-instance) does NOT.
  const discoverA = await modernRpc("tui-instance-A", "server/discover", {}, {
    clientName: "crush-tui",
    clientCapabilities: {
      extensions: {
        [NATIVE_SURFACE_CAPABILITY]: { version: 1 },
      },
    },
  });
  assert.equal(discoverA.status, 200, JSON.stringify(discoverA.payload));

  const discoverB = await modernRpc("webui-instance-B", "server/discover", {}, {
    clientName: "crush-tui", // TUI-like name must NOT grant capability!
    clientCapabilities: {},
  });
  assert.equal(discoverB.status, 200, JSON.stringify(discoverB.payload));

  // Subsequent stateless tools/list WITHOUT repeating capabilities:
  // Client A sees dispatch_native_surface_host_action; Client B does NOT.
  const listA = await modernRpc("tui-instance-A", "tools/list", {});
  const toolsA: string[] = (listA.payload?.result?.tools ?? []).map((t: { name: string }) => t.name);
  assert.ok(
    toolsA.includes(NATIVE_SURFACE_DISPATCH_TOOL),
    `native-surface instance must see dispatch_native_surface_host_action (status=${listA.status}, count=${toolsA.length}, err=${JSON.stringify(listA.payload?.error)})`,
  );

  const listB = await modernRpc("webui-instance-B", "tools/list", {});
  const toolsB: string[] = (listB.payload?.result?.tools ?? []).map((t: { name: string }) => t.name);
  assert.equal(toolsB.includes(NATIVE_SURFACE_DISPATCH_TOOL), false, "non-native instance must NOT inherit dispatch_native_surface_host_action");

  // 2. Open workspace, register a real ACP agent over HTTP, create work session + run in DB,
  //    then POST a real adapter event containing spoofed agentId & ANSI/OSC escapes.
  const openRes = await modernRpc("tui-instance-A", "tools/call", {
    name: "open_workspace",
    arguments: { path: workspaceRoot },
  });
  const workspaceId = openRes.payload?.result?.structuredContent?.workspaceId as string;
  assert.ok(workspaceId, `open_workspace failed: ${JSON.stringify(openRes.payload)}`);

  const regRes = await fetch(`${baseUrl}/acp/agents/register`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${agentSecret}`,
    },
    body: JSON.stringify({
      name: "hermes-live",
      role: "agent",
      url: "http://127.0.0.1:19999",
      capabilities: ["native-acp"],
    }),
  });
  assert.ok(regRes.status === 200 || regRes.status === 201, `agent register failed: ${regRes.status} ${await regRes.clone().text()}`);
  const regJson = await regRes.json() as {
    agent_id?: string;
    id?: string;
    agent_credential?: string;
    agentCredential?: string;
    credential?: string;
    agent?: { id?: string };
  };
  const agentId = regJson.agent_id ?? regJson.id ?? regJson.agent?.id;
  const agentCredential = regJson.agent_credential ?? regJson.agentCredential ?? regJson.credential;
  assert.ok(agentId, `agent registration response missing id: ${JSON.stringify(regJson)}`);
  assert.ok(agentCredential, `agent registration response missing credential: ${JSON.stringify(regJson)}`);

  // Seed durable work session + accepted acp_runs row directly in SQLite
  dbHandle = openDatabase(stateDir);
  const workSession = createWorkSessionManager(dbHandle).create({
    workspaceSessionId: workspaceId,
    submittedBy: "tunnel-reviewer",
    title: "Native surface round-trip verification",
    completionPolicy: "webui_approval_required",
  });
  const workSessionId = workSession.id;
  const registry = createAgentRegistryManager(dbHandle);
  const run = registry.createRun({
    agentId,
    agentName: "hermes-live",
    workSessionId,
    workspaceSessionId: workspaceId,
    inputTask: "Stream ACP updates",
    status: "running",
  });
  const runId = run.runId;
  registry.beginDispatchAttempt({
    key: `dispatch_${runId}_attempt_1`,
    runId,
    agentId,
    attemptNumber: 1,
  });
  registry.updateDispatchAttempt(`dispatch_${runId}_attempt_1`, {
    status: "accepted",
    remoteRunId: `remote_${runId}`,
  });
  registry.close();

  const adapterRes = await fetch(`${baseUrl}/acp/runs/${encodeURIComponent(runId)}/events`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${agentSecret}`,
      "x-kontrol-agent-id": agentId,
      "x-kontrol-agent-credential": agentCredential,
    },
    body: JSON.stringify({
      type: "output_delta",
      event_id: "evt_adapter_acp_1",
      work_session_id: workSessionId,
      attempt_number: 1,
      payload: {
        agentId: "spoofed-agent-id",
        agentName: "spoofed-agent-name",
        channel: "session/update",
        raw: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "\x1b[31mSafe\x1b[0m \x1b]0;evil\x07output" },
          },
        },
      },
    }),
  });
  assert.equal(adapterRes.status, 202, `adapter event failed: ${await adapterRes.text()}`);

  // Wait briefly for telemetry ingress coalescing into event_log
  let chatAction: NativeSurfaceAction | undefined;
  for (let i = 0; i < 20; i++) {
    const eventsA = await modernRpc("tui-instance-A", "tools/call", {
      name: "await_work_session_events",
      arguments: { sessionId: workSessionId, afterSeq: 0, timeoutMs: 1000 },
    });
    const scA = eventsA.payload?.result?.structuredContent;
    if (Array.isArray(scA?.nativeSurfaceActions)) {
      chatAction = (scA.nativeSurfaceActions as NativeSurfaceAction[]).find((a) => a.action === "chat.append");
      if (chatAction) break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(chatAction, "Expected chat.append projected from real adapter ACP event");
  nativeSurfaceActionSchema.parse(chatAction);
  assert.equal(chatAction.agent, "hermes-live", "server-owned authoritative agentName must win over spoofed adapter payload");
  assert.equal(chatAction.payload.agentId, agentId);
  assert.equal(chatAction.payload.text, "Safe output", "terminal escapes must be stripped");

  // Client B calls await_work_session_events -> MUST NOT receive nativeSurfaceActions
  const eventsB = await modernRpc("webui-instance-B", "tools/call", {
    name: "await_work_session_events",
    arguments: { sessionId: workSessionId, afterSeq: 0, timeoutMs: 1000 },
  });
  assert.equal("nativeSurfaceActions" in (eventsB.payload?.result?.structuredContent ?? {}), false, "non-native client must not receive nativeSurfaceActions");

  // 3. Real policy approval triggered via direct MCP bash call under KONTROL_POLICY_MODE=ask
  //    (emits real `policy.approval_requested` event!) + ApprovalPresentationStore gate!
  const bashAsk = await modernRpc("tui-instance-A", "tools/call", {
    name: "bash",
    arguments: { workspaceId, command: "echo native-surface-approval-check" },
  });
  const approvalId = bashAsk.payload?.result?.structuredContent?.approvalId as string | undefined;
  assert.ok(approvalId, `Expected approval_required from bash under ask policy, got: ${JSON.stringify(bashAsk.payload)}`);

  const wsEvents = await modernRpc("tui-instance-A", "tools/call", {
    name: "await_workspace_events",
    arguments: { workspaceId, afterSeq: 0, timeoutMs: 0 },
  });
  const openApproval = ((wsEvents.payload?.result?.structuredContent?.nativeSurfaceActions ?? []) as NativeSurfaceAction[])
    .find((a) => a.action === "approval.open" && a.payload.approvalId === approvalId);
  assert.ok(openApproval, "policy.approval_requested must project as approval.open");
  const presMeta = openApproval.payload.presentation as {
    workspaceId: string;
    reviewerContextId: string;
    deliveryCorrelationId: string;
    presentationRequired: boolean;
  };
  assert.ok(presMeta?.deliveryCorrelationId, "approval.open must carry deliveryCorrelationId");
  assert.ok(presMeta?.reviewerContextId, "approval.open must carry reviewerContextId");
  assert.equal(presMeta.presentationRequired, true);

  // Attempting to decide BEFORE present -> acknowledge MUST fail closed!
  const prematureDecide = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "tui.select_permission",
        agent: "hermes-live",
        permissionId: approvalId,
        optionId: "approve",
        workspaceId,
      },
      workSessionId,
      workspaceId,
    },
  });
  assert.equal(prematureDecide.payload?.result?.isError, true, "unpresented approval decision must fail closed");

  // Step 3a: kontrol.approval.present
  const presented = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "kontrol.approval.present",
        approvalId,
        workspaceId: presMeta.workspaceId,
        reviewerContextId: presMeta.reviewerContextId,
        uiGeneration: "tui-gen-1",
        deliveryCorrelationId: presMeta.deliveryCorrelationId,
      },
      workSessionId,
      workspaceId,
    },
  });
  assert.notEqual(presented.payload?.result?.isError, true, `present failed: ${JSON.stringify(presented.payload)}`);
  const presentationCorrelationId = presented.payload?.result?.structuredContent?.presentation?.presentationCorrelationId as string;
  assert.ok(presentationCorrelationId);

  // Step 3b: kontrol.approval.acknowledge
  const acked = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "kontrol.approval.acknowledge",
        approvalId,
        workspaceId: presMeta.workspaceId,
        reviewerContextId: presMeta.reviewerContextId,
        uiGeneration: "tui-gen-1",
        deliveryCorrelationId: presMeta.deliveryCorrelationId,
        presentationCorrelationId,
      },
      workSessionId,
      workspaceId,
    },
  });
  assert.notEqual(acked.payload?.result?.isError, true, `acknowledge failed: ${JSON.stringify(acked.payload)}`);

  // Step 3c: tui.select_permission with exact correlations + replay-safe clientMutationId
  const decideArgs = {
    hostAction: {
      action: "tui.select_permission",
      agent: "hermes-live",
      permissionId: approvalId,
      optionId: "approve",
      workspaceId: presMeta.workspaceId,
      uiGeneration: "tui-gen-1",
      deliveryCorrelationId: presMeta.deliveryCorrelationId,
      presentationCorrelationId,
    },
    workSessionId,
    workspaceId,
    clientMutationId: "mut-approve-1",
  };
  const decided = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: decideArgs,
  });
  assert.notEqual(decided.payload?.result?.isError, true, `decide failed: ${JSON.stringify(decided.payload)}`);
  assert.equal(decided.payload?.result?.structuredContent?.status, "recorded");
  // Replay with same clientMutationId returns idempotent receipt (does NOT fail as "Approval not found")
  const replayed = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: decideArgs,
  });
  assert.notEqual(replayed.payload?.result?.isError, true, "replayed clientMutationId must succeed idempotently");
  assert.equal(replayed.payload?.result?.structuredContent?.status, "recorded");

  // 4. Adversarial identity mismatch & handoff checks (P0 #1), approval cancellation
  //    vs denial (P0 #2), untargeted prompt fail-closed + WebUI reviewer note parity (P0 #3 / P1 #7).

  // 4a. Conflicting outer vs nested workSessionId -> fails closed with zero side effects
  const sessionConflict = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: { action: "kontrol.reviewer.note", session_id: "ws_other", text: "should not land" },
      workSessionId,
    },
  });
  assert.equal(sessionConflict.payload?.result?.isError, true);
  assert.equal(sessionConflict.payload?.result?.structuredContent?.reason, "native_surface_session_context_mismatch");

  // 4b. Wrong workspaceId for the target work session -> fails closed
  const workspaceConflict = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: { action: "kontrol.reviewer.note", text: "wrong workspace" },
      workSessionId,
      workspaceId: "wsp_wrong_other",
    },
  });
  assert.equal(workspaceConflict.payload?.result?.isError, true);
  assert.equal(workspaceConflict.payload?.result?.structuredContent?.reason, "native_surface_workspace_context_mismatch");

  // 4c. Stale pre-handoff agent rejected; current bound agent accepted
  const wrongAgent = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: { action: "kontrol.reviewer.note", agent: "stale-pre-handoff-agent", text: "stale" },
      workSessionId,
      workspaceId,
    },
  });
  assert.equal(wrongAgent.payload?.result?.isError, true);
  assert.equal(wrongAgent.payload?.result?.structuredContent?.reason, "native_surface_agent_context_mismatch");

  // 4d. Untargeted `tui.submit_prompt` on a non-promptable worker (no open wait,
  //     no native-reviewer-prompt / native-reply-resume) MUST fail closed with worker_not_promptable!
  const unpromptable = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: { action: "tui.submit_prompt", agent: "hermes-live", text: "continue please" },
      workSessionId,
      workspaceId,
    },
  });
  assert.equal(unpromptable.payload?.result?.isError, true);
  assert.equal(unpromptable.payload?.result?.structuredContent?.reason, "worker_not_promptable");

  // 4e. Canonical WebUI `post_reviewer_message` emits full body text so native TUIs project it as chat.append!
  const webuiNote = await modernRpc("webui-instance-B", "tools/call", {
    name: "post_reviewer_message",
    arguments: { sessionId: workSessionId, title: "WebUI note", body: "Message typed from WebUI" },
  });
  assert.notEqual(webuiNote.payload?.result?.isError, true, `post_reviewer_message failed: ${JSON.stringify(webuiNote.payload)}`);

  // 4f. Real `cancel_permission` (distinct from denial!): status=cancelled, optionId=null, effect=null, NO grant!
  const cancelBashAsk = await modernRpc("tui-instance-A", "tools/call", {
    name: "bash",
    arguments: { workspaceId, command: "echo cancel-permission-check" },
  });
  const cancelApprovalId = cancelBashAsk.payload?.result?.structuredContent?.approvalId as string;
  assert.ok(cancelApprovalId);
  const cancelWsPoll = await modernRpc("tui-instance-A", "tools/call", {
    name: "await_workspace_events",
    arguments: { workspaceId, afterSeq: 0, timeoutMs: 0 },
  });
  const cancelOpen = ((cancelWsPoll.payload?.result?.structuredContent?.nativeSurfaceActions ?? []) as NativeSurfaceAction[])
    .find((a) => a.action === "approval.open" && a.payload.approvalId === cancelApprovalId);
  assert.ok(cancelOpen);
  const cancelPres = cancelOpen.payload.presentation as { workspaceId: string; reviewerContextId: string; deliveryCorrelationId: string };
  const cancelPresented = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "kontrol.approval.present",
        approvalId: cancelApprovalId,
        workspaceId: cancelPres.workspaceId,
        reviewerContextId: cancelPres.reviewerContextId,
        uiGeneration: "tui-gen-cancel",
        deliveryCorrelationId: cancelPres.deliveryCorrelationId,
      },
      workspaceId,
    },
  });
  const cancelPresCorrId = cancelPresented.payload?.result?.structuredContent?.presentation?.presentationCorrelationId as string;
  await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "kontrol.approval.acknowledge",
        approvalId: cancelApprovalId,
        workspaceId: cancelPres.workspaceId,
        reviewerContextId: cancelPres.reviewerContextId,
        uiGeneration: "tui-gen-cancel",
        deliveryCorrelationId: cancelPres.deliveryCorrelationId,
        presentationCorrelationId: cancelPresCorrId,
      },
      workspaceId,
    },
  });
  const cancelledRes = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "cancel_permission",
        agent: "hermes-live",
        permissionId: cancelApprovalId,
        workspaceId: cancelPres.workspaceId,
        uiGeneration: "tui-gen-cancel",
        deliveryCorrelationId: cancelPres.deliveryCorrelationId,
        presentationCorrelationId: cancelPresCorrId,
        reason: "User closed approval dialog",
      },
      workspaceId,
    },
  });
  assert.notEqual(cancelledRes.payload?.result?.isError, true, `cancel_permission failed: ${JSON.stringify(cancelledRes.payload)}`);
  assert.equal(cancelledRes.payload?.result?.structuredContent?.status, "cancelled");
  const cancelledStatus = await modernRpc("tui-instance-A", "tools/call", {
    name: "get_approval_status",
    arguments: { approvalId: cancelApprovalId },
  });
  const cancelledApproval = cancelledStatus.payload?.result?.structuredContent?.approval as Record<string, unknown>;
  assert.equal(cancelledApproval?.status, "cancelled");
  assert.equal(cancelledApproval?.optionId, undefined);
  assert.equal(cancelledApproval?.effect, undefined);

  // 4g. Worker posts clarification message; untargeted tui.submit_prompt MUST fail
  //     closed with worker_not_promptable (never silently answering open questions or
  //     abusing agent_message_replies); targeted tui.submit_prompt (with messageId)
  //     succeeds; worker acknowledges exact reply; tui.cancel_turn fails closed!
  const msgManager = createAgentMessageManager(dbHandle);
  const agentMsg = msgManager.post({
    workSessionId,
    runId,
    kind: "clarification_request",
    author: "agent",
    title: "Database choice",
    body: "Should we use SQLite?",
  });
  const agentMsgId = agentMsg.id;

  // Adversarial P0 #1: untargeted prompt without messageId MUST NOT match open question
  // and MUST NOT fabricate synthetic clarification_request / reply rows.
  const untargetedPromptRes = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "tui.submit_prompt",
        agent: "hermes-live",
        text: "Untargeted unsolicited prompt",
      },
      workSessionId,
      workspaceId,
    },
  });
  assert.equal(untargetedPromptRes.payload?.result?.isError, true, "untargeted tui.submit_prompt must fail closed");
  assert.equal(
    untargetedPromptRes.payload?.result?.structuredContent?.reason,
    "worker_not_promptable",
    "untargeted tui.submit_prompt must fail with worker_not_promptable",
  );
  // Verify the open question was NOT silently answered by the untargeted prompt
  assert.equal(
    (dbHandle.sqlite.prepare("select count(*) as cnt from agent_message_replies where message_id = ?").get(agentMsgId) as { cnt?: number } | undefined)?.cnt,
    0,
    "untargeted prompt must never write a reply row for an open clarification message",
  );

  // Adversarial P1 #9: upstream hostAction.requestId derives mutation idempotency when
  // outer clientMutationId is omitted, and rejects conflicting replay content!
  const reqIdNote1 = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "kontrol.reviewer.note",
        requestId: "req-note-idem-1",
        text: "Idempotent note via requestId",
      },
      workSessionId,
      workspaceId,
    },
  });
  assert.notEqual(reqIdNote1.payload?.result?.isError, true, `requestId note 1 failed: ${JSON.stringify(reqIdNote1.payload)}`);
  const reqIdNote1MsgId = reqIdNote1.payload?.result?.structuredContent?.messageId as string;
  assert.ok(reqIdNote1MsgId);
  const reqIdNoteReplay = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "kontrol.reviewer.note",
        requestId: "req-note-idem-1",
        text: "Idempotent note via requestId",
      },
      workSessionId,
      workspaceId,
    },
  });
  assert.notEqual(reqIdNoteReplay.payload?.result?.isError, true);
  assert.equal(
    reqIdNoteReplay.payload?.result?.structuredContent?.messageId,
    reqIdNote1MsgId,
    "identical hostAction.requestId replay must return the cached receipt",
  );
  const reqIdNoteConflict = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "kontrol.reviewer.note",
        requestId: "req-note-idem-1",
        text: "DIFFERENT note text under same requestId",
      },
      workSessionId,
      workspaceId,
    },
  });
  assert.equal(reqIdNoteConflict.payload?.result?.isError, true, "reusing hostAction.requestId with different payload must fail");

  // Adversarial P2 #12: Two distinct work sessions both sending requestId=1 with nested
  // payload.sessionId (and no outer workSessionId) MUST succeed independently (never
  // colliding on "native-host:global:..."), while same session + requestId=1 + different
  // content still conflicts!
  const secondWorkSession = createWorkSessionManager(dbHandle).create({
    workspaceSessionId: workspaceId,
    submittedBy: "tunnel-reviewer",
    title: "Second native surface session for requestId scope check",
    completionPolicy: "webui_approval_required",
  });
  const secondRegistry = createAgentRegistryManager(dbHandle);
  secondRegistry.createRun({
    agentId,
    agentName: "hermes-live",
    workSessionId: secondWorkSession.id,
    workspaceSessionId: workspaceId,
    inputTask: "Second session task",
    status: "running",
  });
  secondRegistry.close();
  const nestedNoteSession1 = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "kontrol.reviewer.note",
        requestId: 1,
        payload: {
          sessionId: workSessionId,
          text: "Session 1 nested requestId=1 note",
        },
      },
      workspaceId,
    },
  });
  assert.notEqual(nestedNoteSession1.payload?.result?.isError, true, `nested session 1 requestId=1 failed: ${JSON.stringify(nestedNoteSession1.payload)}`);
  const nestedNoteSession2 = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "kontrol.reviewer.note",
        requestId: 1,
        payload: {
          sessionId: secondWorkSession.id,
          text: "Session 2 nested requestId=1 note (distinct content!)",
        },
      },
      workspaceId,
    },
  });
  assert.notEqual(
    nestedNoteSession2.payload?.result?.isError,
    true,
    `nested session 2 requestId=1 must not collide with session 1: ${JSON.stringify(nestedNoteSession2.payload)}`,
  );
  const nestedNoteSession1Conflict = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "kontrol.reviewer.note",
        requestId: 1,
        payload: {
          sessionId: workSessionId,
          text: "Conflicting text for session 1 requestId=1",
        },
      },
      workspaceId,
    },
  });
  assert.equal(nestedNoteSession1Conflict.payload?.result?.isError, true, "same nested session + same requestId + different text must conflict");

  // Adversarial P1 #3: generic ACP permission long-poll (POST /acp/runs/:id/events with
  // approval_requested AND GET /acp/approvals/:id/decision) MUST wake IMMEDIATELY on
  // cancel_permission with { status: "cancelled", decision: null, option_id: null }!
  const acpPermPromise = fetch(`${baseUrl}/acp/runs/${encodeURIComponent(runId)}/events`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${agentSecret}`,
      "x-kontrol-agent-id": agentId,
      "x-kontrol-agent-credential": agentCredential,
    },
    body: JSON.stringify({
      type: "approval_requested",
      work_session_id: workSessionId,
      attempt_number: 1,
      payload: {
        approval_id: "apr_acp_cancel_wakeup",
        tool_name: "bash",
        summary: "Run long-poll cancel wakeup test",
        command: "echo wake-me",
        options: [
          { option_id: "allow_once", name: "Allow once", kind: "allow_once" },
          { option_id: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      },
    }),
  });
  // Wait for the approval_requested row to appear, then present/ack/cancel via native surface!
  let acpCancelApprovalId: string | undefined;
  let acpCancelPres: { workspaceId?: string; reviewerContextId?: string; deliveryCorrelationId?: string } | undefined;
  for (let i = 0; i < 30; i++) {
    const poll = await modernRpc("tui-instance-A", "tools/call", {
      name: "await_work_session_events",
      arguments: { sessionId: workSessionId, afterSeq: 0, timeoutMs: 1000 },
    });
    const open = ((poll.payload?.result?.structuredContent?.nativeSurfaceActions ?? []) as NativeSurfaceAction[])
      .find((a) => a.action === "approval.open" && a.payload.command === "echo wake-me");
    if (open && typeof open.payload.approvalId === "string") {
      acpCancelApprovalId = open.payload.approvalId;
      acpCancelPres = open.payload.presentation as typeof acpCancelPres;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(acpCancelApprovalId, "ACP approval_requested must project as approval.open");
  assert.ok(acpCancelPres?.workspaceId && acpCancelPres.reviewerContextId && acpCancelPres.deliveryCorrelationId);
  const acpPresented = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "kontrol.approval.present",
        approvalId: acpCancelApprovalId,
        workspaceId: acpCancelPres.workspaceId,
        reviewerContextId: acpCancelPres.reviewerContextId,
        uiGeneration: "tui-gen-acp-cancel",
        deliveryCorrelationId: acpCancelPres.deliveryCorrelationId,
      },
      workspaceId,
    },
  });
  const acpPresCorrId = acpPresented.payload?.result?.structuredContent?.presentation?.presentationCorrelationId as string;
  assert.ok(acpPresCorrId);
  await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "kontrol.approval.acknowledge",
        approvalId: acpCancelApprovalId,
        workspaceId: acpCancelPres.workspaceId,
        reviewerContextId: acpCancelPres.reviewerContextId,
        uiGeneration: "tui-gen-acp-cancel",
        deliveryCorrelationId: acpCancelPres.deliveryCorrelationId,
        presentationCorrelationId: acpPresCorrId,
      },
      workspaceId,
    },
  });
  const decisionPollPromise = fetch(`${baseUrl}/acp/approvals/${encodeURIComponent(acpCancelApprovalId)}/decision?wait_ms=30000`, {
    method: "GET",
    headers: {
      authorization: `Bearer ${agentSecret}`,
      "x-kontrol-agent-id": agentId,
      "x-kontrol-agent-credential": agentCredential,
    },
  });
  await new Promise((r) => setTimeout(r, 80));
  const acpCancelStartedAt = Date.now();
  const acpCancelRes = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "cancel_permission",
        agent: "hermes-live",
        permissionId: acpCancelApprovalId,
        workspaceId: acpCancelPres.workspaceId,
        uiGeneration: "tui-gen-acp-cancel",
        deliveryCorrelationId: acpCancelPres.deliveryCorrelationId,
        presentationCorrelationId: acpPresCorrId,
        reason: "Reviewer cancelled ACP permission",
      },
      workSessionId,
      workspaceId,
    },
  });
  assert.notEqual(acpCancelRes.payload?.result?.isError, true, `ACP cancel_permission failed: ${JSON.stringify(acpCancelRes.payload)}`);
  const [acpEventHttpRes, acpDecisionHttpRes] = await Promise.all([acpPermPromise, decisionPollPromise]);
  const wakeupElapsedMs = Date.now() - acpCancelStartedAt;
  assert.ok(wakeupElapsedMs < 5_000, `ACP long-poll cancellation wakeup took too long: ${wakeupElapsedMs}ms`);
  assert.equal(acpEventHttpRes.status, 200);
  const acpEventBody = await acpEventHttpRes.json() as Record<string, unknown>;
  assert.equal(acpEventBody.status, "cancelled");
  assert.equal(acpEventBody.decision, null);
  assert.equal(acpEventBody.option_id, null);
  assert.equal(acpDecisionHttpRes.status, 200);
  const acpDecisionBody = await acpDecisionHttpRes.json() as Record<string, unknown>;
  assert.equal(acpDecisionBody.status, "cancelled");
  assert.equal(acpDecisionBody.decision, null);
  assert.equal(acpDecisionBody.option_id, null);

  const replyRes = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "tui.submit_prompt",
        agent: "hermes-live",
        text: "Yes, use SQLite",
        messageId: agentMsgId,
      },
      workSessionId,
      workspaceId,
      clientMutationId: "mut-reply-1",
    },
  });
  assert.notEqual(replyRes.payload?.result?.isError, true, `host reply failed: ${JSON.stringify(replyRes.payload)}`);
  const replyId = replyRes.payload?.result?.structuredContent?.replyId as string;
  assert.ok(replyId);
  const ackedReply = msgManager.acknowledgeReply({
    replyId,
    workSessionId,
    runId,
    attempt: 1,
    actorId: `worker:${agentId}`,
  });
  assert.equal(ackedReply.reply.status, "acknowledged");
  assert.ok(ackedReply.reply.acknowledgedAt);

  // Adversarial P0 #2: uncommitted session.handoff MUST fail closed with handoff_uncommitted
  // even when caller supplies the previous agent name (no fallback masking handoff fences!).
  dbHandle.sqlite.prepare(
    "insert into event_log (id, session_id, type, payload, created_at) values (?, ?, ?, ?, ?)",
  ).run(
    "evt_uncommitted_handoff_1",
    workSessionId,
    "session.handoff",
    JSON.stringify({
      runId,
      transferId: "xfer-uncommitted-1",
      fromAgent: "hermes-live",
      toAgent: "dest-agent",
      sourceAgentId: agentId,
      destinationAgentId: "agent-dest-uncommitted",
    }),
    new Date().toISOString(),
  );
  const uncommittedHandoffRes = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: {
        action: "tui.submit_prompt",
        agent: "hermes-live",
        text: "Attempt to bypass uncommitted handoff",
        messageId: agentMsgId,
      },
      workSessionId,
      workspaceId,
    },
  });
  assert.equal(uncommittedHandoffRes.payload?.result?.isError, true, "uncommitted handoff must block dispatch");
  assert.equal(
    uncommittedHandoffRes.payload?.result?.structuredContent?.reason,
    "handoff_uncommitted",
    `expected handoff_uncommitted, got: ${JSON.stringify(uncommittedHandoffRes.payload?.result?.structuredContent)}`,
  );
  // Clean up synthetic uncommitted handoff event so subsequent replay checks remain clean
  dbHandle.sqlite.prepare("delete from event_log where id = ?").run("evt_uncommitted_handoff_1");

  const cancelRes = await modernRpc("tui-instance-A", "tools/call", {
    name: NATIVE_SURFACE_DISPATCH_TOOL,
    arguments: {
      hostAction: { action: "tui.cancel_turn", agent: "hermes-live" },
      workSessionId,
      workspaceId,
    },
  });
  assert.equal(cancelRes.payload?.result?.isError, true);
  assert.equal(cancelRes.payload?.result?.structuredContent?.reason, "unsupported_host_action");

  const sessionCheck = await modernRpc("tui-instance-A", "tools/call", {
    name: "get_work_session",
    arguments: { sessionId: workSessionId },
  });
  assert.notEqual(
    sessionCheck.payload?.result?.structuredContent?.status,
    "cancelled",
    "tui.cancel_turn must NOT destroy the work session",
  );

  // 5. Cursor reconnect replay into NativeSurfaceStore (verifies WebUI note AND TUI reply both recover!)
  const replayPoll = await modernRpc("tui-instance-A", "tools/call", {
    name: "await_work_session_events",
    arguments: { sessionId: workSessionId, afterSeq: 0, timeoutMs: 1000 },
  });
  const replayActions = (replayPoll.payload?.result?.structuredContent?.nativeSurfaceActions ?? []) as NativeSurfaceAction[];
  const store = new NativeSurfaceStore();
  store.applyMany(replayActions);
  const recovered = store.getSession(workSessionId)!;
  assert.ok(recovered.messages.some((m) => m.role === "assistant" && m.text.includes("Safe output")));
  assert.ok(recovered.messages.some((m) => m.role === "user" && m.text.includes("Message typed from WebUI")));
  assert.ok(recovered.messages.some((m) => m.role === "user" && m.text.includes("Yes, use SQLite")));

  // 6. Strict `native_surface_round_trip` operational qualification receipt with real worker ack!
  const receiptStore = new RuntimeQualificationReceiptStore(dbHandle.db);
  const subjectFp = deriveNativeSurfaceSubjectFingerprint({
    buildId: "native-surface-e2e-build",
    toolSurfaceVersion: "surface-e2e-1",
  });
  receiptStore.record({
    kind: "native_surface_round_trip",
    buildId: "native-surface-e2e-build",
    serverVersion: "1.0.4",
    toolSurfaceVersion: "surface-e2e-1",
    subjectFingerprint: subjectFp,
    status: "passed",
    workSessionId,
    workspaceSessionId: workspaceId,
    agentId,
    evidence: {
      capabilityNegotiated: true,
      protocolVersion: 1,
      adapterEventProjected: true,
      adapterEventSource: "http_event_ingress",
      agentId,
      agentName: "hermes-live",
      agentIdentityAuthoritative: true,
      sanitizationVerified: true,
      approvalLifecycle: {
        approvalId,
        sawPresented: true,
        sawAcknowledged: true,
        decisionCommitted: true,
      },
      hostReplyAccepted: true,
      hostReplyDelivered: true,
      hostReplyAcknowledged: true,
      replyId,
      replyMessageId: agentMsgId,
      acknowledgedRunId: runId,
      acknowledgedAttempt: 1,
      acknowledgedAt: ackedReply.reply.acknowledgedAt,
      nonNativeClientIsolated: true,
      cursorReplayRecovered: true,
    },
  });
  const opStatus = evaluateOperationalQualification({
    db: dbHandle,
    buildIdentity: "native-surface-e2e-build",
    toolSurfaceVersion: "surface-e2e-1",
    requiredKinds: ["native_surface_round_trip"],
  });
  assert.equal(opStatus.qualified, true);
  assert.equal(opStatus.items.find((i) => i.kind === "native_surface_round_trip")?.state, "qualified");

  console.log("native-surface round-trip.test.ts: all assertions passed");
} finally {
  dbHandle?.close();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  await running.close();
  rmSync(workspaceRoot, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
  rmSync(worktreeRoot, { recursive: true, force: true });
}
