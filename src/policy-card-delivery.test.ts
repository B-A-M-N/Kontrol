// P0.1 / P0.2 — policy-aware widget attachment and renderable blocked cards.
//
// In `changes` widget mode a tool whose effective policy can produce an ask
// outcome must still advertise the Workspace App descriptor, and a blocked
// result must carry the `_meta.tool` / `_meta.card` envelope the app uses to
// render it. Without the descriptor a blocked bash call becomes a dead-end
// approval: the host never mounts the surface that could approve it.
//
// All assertions exercise the public MCP surface — no internal hooks.

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./server.js";
import { loadConfig } from "./config.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-policy-card-root-"));
const stateDir = mkdtempSync(join(tmpdir(), "kontrol-policy-card-state-"));
const worktreeRoot = mkdtempSync(join(tmpdir(), "kontrol-policy-card-worktrees-"));
const configDir = mkdtempSync(join(tmpdir(), "kontrol-policy-card-config-"));
writeFileSync(join(root, "marker.txt"), "policy-card-marker\n");

const reviewerToken = "policy-card-reviewer-token-that-is-long-enough";
const config = loadConfig({
  KONTROL_CONFIG_DIR: configDir,
  KONTROL_ALLOWED_ROOTS: root,
  KONTROL_STATE_DIR: stateDir,
  KONTROL_WORKTREE_ROOT: worktreeRoot,
  KONTROL_AUTH_MODE: "tunnel",
  KONTROL_ACP_ENABLED: "false",
  KONTROL_POLICY_MODE: "ask",
  KONTROL_LOG_LEVEL: "error",
  KONTROL_LOG_REQUESTS: "0",
  KONTROL_WIDGETS: "changes",
  KONTROL_OAUTH_OWNER_TOKEN: reviewerToken,
  KONTROL_TUNNEL_REVIEWER_SECRET: reviewerToken,
  KONTROL_ACP_REVIEWER_SECRET: reviewerToken,
  KONTROL_DIAGNOSTICS_SECRET: "policy-card-test-secret",
});

assert.equal(config.widgets, "changes", "this regression must run in changes mode");
assert.equal(config.policy.defaultMode, "ask", `policy.defaultMode must be ask; got ${JSON.stringify(config.policy)}`);

const running = createServer(config);
const httpServer = running.app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => httpServer.once("listening", resolve));
const address = httpServer.address();
assert.ok(address && typeof address === "object");
const url = `http://127.0.0.1:${address.port}/mcp`;

let nextId = 0;

function parseRpc(text: string): any {
  const data = text.split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("\n");
  return JSON.parse(data || text);
}

async function rpc(
  method: string,
  params: Record<string, unknown>,
  opts: { sessionId?: string } = {},
): Promise<{ response: Response; payload?: any; sessionId?: string }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-kontrol-reviewer-token": reviewerToken,
    ...(opts.sessionId ? { "mcp-session-id": opts.sessionId } : {}),
    "x-kontrol-conversation-id": "policy-card-conversation",
  };
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
  });
  const text = await response.text();
  return {
    response,
    payload: text.trim() ? parseRpc(text) : undefined,
    sessionId: response.headers.get("mcp-session-id") ?? opts.sessionId,
  };
}

async function openSession(): Promise<{ sessionId: string; workspaceId: string }> {
  const initialized = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "policy-card-test-client", version: "1.0.0" },
  });
  assert.equal(initialized.response.status, 200);
  const sessionId = initialized.sessionId;
  assert.ok(sessionId, "initialize did not return mcp-session-id");
  const notification = await rpc("notifications/initialized", {}, { sessionId });
  assert.ok([200, 202].includes(notification.response.status));
  const opened = await rpc("tools/call", {
    name: "open_workspace",
    arguments: { path: root, mode: "checkout" },
  }, { sessionId });
  assert.equal(opened.response.status, 200, JSON.stringify(opened.payload));
  const workspaceId = opened.payload?.result?.structuredContent?.workspaceId
    ?? opened.payload?.result?.workspaceId;
  assert.equal(typeof workspaceId, "string");
  return { sessionId, workspaceId };
}

try {
  const { sessionId, workspaceId } = await openSession();

  // Conditional approval renderer metadata: in changes mode with ask policy,
  // policy-gated execution tools (`bash`, `write`, `edit`) MUST advertise the
  // canonical Workspace App URI directly so hosts (including ChatGPT) mount
  // the actionable approval UI on the blocked tool result without depending on
  // a second model call to `open_approval_center`. Read-only tools (`read`,
  // `poll_process`) remain renderer-free, and `open_approval_center` remains
  // the explicit global/manual renderer entry point.
  const tools = await rpc("tools/list", {}, { sessionId });
  assert.equal(tools.response.status, 200);
  const listed: any[] = tools.payload?.result?.tools ?? [];
  assert.ok(listed.length > 0);
  const byName = new Map(listed.map((tool) => [tool.name, tool]));
  const approvalCenter = byName.get("open_approval_center");
  assert.ok(approvalCenter, "open_approval_center tool is registered");
  const canonicalAppUri = approvalCenter._meta?.ui?.resourceUri;
  assert.ok(
    typeof canonicalAppUri === "string" && canonicalAppUri.startsWith("ui://kontrol/workspace-app-"),
    `open_approval_center must advertise the canonical modern Workspace App URI; got ${JSON.stringify(approvalCenter._meta)}`,
  );
  assert.equal(
    approvalCenter._meta?.["openai/outputTemplate"],
    canonicalAppUri,
    "open_approval_center openai/outputTemplate must match its canonical modern resourceUri",
  );
  for (const gatedName of ["bash", "write", "edit"]) {
    const gatedTool = byName.get(gatedName);
    assert.ok(gatedTool, `${gatedName} tool is registered`);
    assert.equal(
      gatedTool._meta?.ui?.resourceUri,
      canonicalAppUri,
      `${gatedName} must advertise canonical Workspace App URI for conditional approval rendering`,
    );
    assert.equal(
      gatedTool._meta?.["openai/outputTemplate"],
      canonicalAppUri,
      `${gatedName} openai/outputTemplate must match canonical Workspace App URI`,
    );
    assert.equal(
      gatedTool._meta?.["kontrol/rendererMode"],
      "conditional_approval",
      `${gatedName} must declare conditional_approval renderer mode`,
    );
    assert.deepEqual(
      gatedTool._meta?.ui?.visibility,
      ["model", "app"],
      `${gatedName} must remain model- and app-visible`,
    );
  }
  const pollTool = byName.get("poll_process");
  assert.ok(pollTool, "poll_process tool is registered");
  assert.equal(pollTool._meta?.ui?.resourceUri, undefined, "read-only poll_process must not mount the Workspace App renderer");
  assert.equal(pollTool._meta?.["openai/outputTemplate"], undefined, "read-only poll_process must not advertise openai/outputTemplate");
  const readTool = byName.get("read");
  assert.ok(readTool, "read tool is registered");
  assert.equal(readTool._meta?.ui?.resourceUri, undefined, "read must not mount the Workspace App renderer");
  assert.equal(readTool._meta?.["openai/outputTemplate"], undefined, "read must not advertise openai/outputTemplate");

  // Acceptance flow:
  // blocked bash -> host has canonical renderer association on the tool itself ->
  // approvalId hydrates via list_pending_approvals -> approve via resolve_approval_request ->
  // exact original bash invocation resumes using approvalResumeId.
  const blocked = await rpc("tools/call", {
    name: "bash",
    arguments: { workspaceId, command: "printf policy-card-runs" },
  }, { sessionId });
  assert.equal(blocked.response.status, 200, JSON.stringify(blocked.payload));
  assert.equal(blocked.payload?.result?.structuredContent?.status, "approval_required", JSON.stringify(blocked.payload));
  const approvalId = blocked.payload?.result?.structuredContent?.approvalId;
  const meta = blocked.payload?.result?._meta;
  assert.equal(meta?.tool, "bash", `blocked bash must carry _meta.tool; got ${JSON.stringify(meta)}`);
  const card = meta?.card;
  assert.ok(card && typeof card === "object", `blocked bash must carry a _meta.card object; got ${JSON.stringify(meta)}`);
  assert.equal(card.tool, "bash");
  assert.equal(card.workspaceId, workspaceId);
  assert.equal(card.status, "approval_required");
  assert.equal(card.approvalId, approvalId);
  assert.equal(typeof card.approvalId, "string");
  assert.equal(card.payload?.content, undefined,
    "compact approval cards must not duplicate model-facing content in metadata");
  assert.ok(blocked.payload?.result?.content?.[0]?.text?.includes("Approval required."),
    "the model-facing result content remains available for the app's compact-card fallback");
  assert.equal(typeof card.summary?.command, "string");

  // Hydrate the authoritative approval by approvalId and resolve it without needing open_approval_center.
  const pending = await rpc("tools/call", {
    name: "list_pending_approvals",
    arguments: { workspaceId },
  }, { sessionId });
  assert.equal(pending.response.status, 200, JSON.stringify(pending.payload));
  const pendingApprovals: any[] = pending.payload?.result?.structuredContent?.approvals ?? [];
  const hydrated = pendingApprovals.find((item) => item.approvalId === approvalId);
  assert.ok(hydrated, `expected approvalId ${approvalId} in list_pending_approvals: ${JSON.stringify(pendingApprovals)}`);
  assert.equal(hydrated.tool, "bash");
  assert.ok(Array.isArray(hydrated.options) && hydrated.options.length > 0, "hydrated approval must expose actionable options");
  assert.ok(hydrated.presentation?.deliveryCorrelationId, "hydrated approval must carry durable presentation deliveryCorrelationId");

  const presentationBase = {
    approvalId,
    workspaceId,
    reviewerContextId: hydrated.presentation.reviewerContextId,
    uiGeneration: "policy-card-ui-gen-1",
    deliveryCorrelationId: hydrated.presentation.deliveryCorrelationId,
  };
  const presented = await rpc("tools/call", {
    name: "report_approval_presentation",
    arguments: presentationBase,
  }, { sessionId });
  assert.equal(presented.response.status, 200, JSON.stringify(presented.payload));
  assert.notEqual(presented.payload?.result?.isError, true, JSON.stringify(presented.payload));
  const presentationCorrelationId = presented.payload?.result?.structuredContent?.presentation?.presentationCorrelationId;
  assert.ok(presentationCorrelationId, "report_approval_presentation must return presentationCorrelationId");

  const acknowledged = await rpc("tools/call", {
    name: "acknowledge_approval_presentation",
    arguments: {
      ...presentationBase,
      presentationCorrelationId,
    },
  }, { sessionId });
  assert.equal(acknowledged.response.status, 200, JSON.stringify(acknowledged.payload));
  assert.notEqual(acknowledged.payload?.result?.isError, true, JSON.stringify(acknowledged.payload));

  const resolved = await rpc("tools/call", {
    name: "provide_policy_approval",
    arguments: {
      ...presentationBase,
      presentationCorrelationId,
      decision: "approve",
      reason: "approved via conditional-approval card hydration",
      clientMutationId: "policy-card-approve-once-1",
    },
  }, { sessionId });
  assert.equal(resolved.response.status, 200, JSON.stringify(resolved.payload));
  assert.notEqual(resolved.payload?.result?.isError, true, JSON.stringify(resolved.payload));

  const resumed = await rpc("tools/call", {
    name: "bash",
    arguments: {
      workspaceId,
      command: "printf policy-card-runs",
      approvalResumeId: approvalId,
    },
  }, { sessionId });
  assert.equal(resumed.response.status, 200, JSON.stringify(resumed.payload));
  assert.notEqual(resumed.payload?.result?.isError, true, JSON.stringify(resumed.payload));
  assert.ok(
    String(resumed.payload?.result?.content?.[0]?.text ?? "").includes("policy-card-runs"),
    `resumed bash must execute and emit expected stdout; got ${JSON.stringify(resumed.payload)}`,
  );

  // A blocked write carries the same envelope with its own canonical tool name.
  const blockedWrite = await rpc("tools/call", {
    name: "write",
    arguments: { workspaceId, path: "blocked.txt", content: "blocked\n" },
  }, { sessionId });
  assert.equal(blockedWrite.response.status, 200, JSON.stringify(blockedWrite.payload));
  assert.equal(blockedWrite.payload?.result?.structuredContent?.status, "approval_required");
  assert.equal(blockedWrite.payload?.result?._meta?.tool, "write");
  assert.equal(blockedWrite.payload?.result?._meta?.card?.path, "blocked.txt");
  assert.equal(blockedWrite.payload?.result?._meta?.card?.workspaceId, workspaceId);

  console.log("policy-card-delivery.test.ts: all assertions passed");
} finally {
  await running.drain();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
}
