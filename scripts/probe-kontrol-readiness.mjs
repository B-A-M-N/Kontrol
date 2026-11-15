#!/usr/bin/env node
// End-to-end readiness probe for the local KONTROL control plane.
// This intentionally exercises the same boundary that Devdesktop uses:
// initialize -> tools/list -> discover_agents -> open_workspace -> structured read-only tools.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { REQUIRED_INSPECTION_TOOLS } from "../src/mcp/tool-names.ts";

const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}

const url = flag("--url", "http://127.0.0.1:7676/mcp");
const workspace = resolve(flag("--workspace", process.cwd()));
const skipDiscover = args.includes("--skip-discover");
const probeBash = args.includes("--probe-bash");
const buildMetaPath = flag("--build-meta", undefined);
const expectedMcpVersion = flag("--expected-mcp-version", undefined);
const rpcTimeoutMs = Number(flag("--rpc-timeout-ms", "10000"));
if (!Number.isInteger(rpcTimeoutMs) || rpcTimeoutMs < 1_000 || rpcTimeoutMs > 120_000) {
  throw new Error("--rpc-timeout-ms must be an integer between 1000 and 120000");
}
const agentSpecs = args
  .map((value, index) => value === "--agent" ? args[index + 1] : undefined)
  .filter(Boolean)
  .map((value) => {
    const separator = value.indexOf("=");
    if (separator < 1 || separator === value.length - 1) throw new Error(`Invalid --agent ${value}; expected name=url`);
    return { name: value.slice(0, separator), url: value.slice(separator + 1) };
  });
if (!url || !workspace) throw new Error("usage: probe-kontrol-readiness.mjs --url URL --workspace PATH [--agent name=url] [--build-meta PATH]");

let immutableServerVersion = expectedMcpVersion;
if (!immutableServerVersion && buildMetaPath) {
  const buildMeta = JSON.parse(readFileSync(resolve(buildMetaPath), "utf8"));
  if (typeof buildMeta.version === "string" && typeof buildMeta.contentSha256 === "string") {
    immutableServerVersion = `${buildMeta.version}+${buildMeta.contentSha256}`;
  }
}

const token = process.env.KONTROL_TUNNEL_TOKEN;
const reviewerToken = process.env.KONTROL_ACP_REVIEWER_SECRET;
let requestId = 0;
let sessionId;

function decode(text) {
  const trimmed = text.trim();
  const data = trimmed.split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("\n");
  return JSON.parse(data || trimmed);
}

async function jsonOrText(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { text: text.trim() };
  }
}

async function rpc(method, params, { withSession = true } = {}) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (reviewerToken) headers["x-kontrol-reviewer-token"] = reviewerToken;
  if (withSession && sessionId) headers["mcp-session-id"] = sessionId;
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
    signal: AbortSignal.timeout(rpcTimeoutMs),
  });
  const payload = decode(await response.text());
  if (method === "initialize") sessionId = response.headers.get("mcp-session-id") ?? sessionId;
  const acceptedWithoutId = method === "notifications/initialized" && payload.error?.code === -32601 && response.status === 200;
  assert.equal(response.status, 200, `${method} returned HTTP ${response.status}: ${JSON.stringify(payload)}`);
  assert.ok(acceptedWithoutId || !payload.error, `${method}: ${payload.error?.message ?? "JSON-RPC error"}`);
  return payload.result;
}

async function callTool(name, arguments_) {
  const result = await rpc("tools/call", { name, arguments: arguments_ });
  assert.notEqual(result?.isError, true, `${name} returned an MCP tool error: ${JSON.stringify(result)}`);
  return result?.structuredContent ?? result;
}

const healthUrl = new URL("/healthz", url);
const readyUrl = new URL("/readyz", url);
const health = await (async () => {
  const response = await fetch(healthUrl, { signal: AbortSignal.timeout(3_000) });
  const body = await jsonOrText(response);
  assert.equal(response.status, 200, `healthz returned HTTP ${response.status}`);
  return body;
})();
assert.deepEqual(health, { ok: true, name: "kontrol" }, "liveness must not disclose runtime/build details");

if (agentSpecs.length > 0) {
  readyUrl.searchParams.set("agents", agentSpecs.map((agent) => `${agent.name}=${agent.url}`).join(","));
}
const readyResponse = await fetch(readyUrl, { signal: AbortSignal.timeout(3_000) });
const readyBody = await jsonOrText(readyResponse);
assert.equal(readyResponse.status, 200, `readyz returned HTTP ${readyResponse.status}: ${JSON.stringify(readyBody)}`);
assert.ok(readyBody.ready === true || readyBody.text === "ready", "KONTROL/tunnel is not ready");

const initialized = await rpc("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "kontrol-readiness-probe", version: "1" },
}, { withSession: false });
assert.ok(sessionId, "initialize did not provide an MCP session id");
if (immutableServerVersion) {
  assert.equal(initialized?.serverInfo?.version, immutableServerVersion,
    `initialize server version does not match immutable build metadata: ${JSON.stringify(initialized?.serverInfo)}`);
}

const listedTools = await rpc("tools/list", {});
const toolsByName = new Map((listedTools?.tools ?? []).map((tool) => [tool.name, tool]));
const publicToolNames = new Set(toolsByName.keys());
for (const requiredTool of [...REQUIRED_INSPECTION_TOOLS, "poll_process"]) {
  assert.ok(publicToolNames.has(requiredTool), `public MCP tools/list is missing ${requiredTool}`);
  if (requiredTool !== "poll_process") {
    assert.equal(toolsByName.get(requiredTool)?.annotations?.readOnlyHint, true,
      `${requiredTool} must be advertised as read-only`);
  }
}
assert.doesNotMatch(
  toolsByName.get("bash")?.description ?? "",
  /minimal tool mode.*disabled/i,
  "bash must not advertise the obsolete minimal-mode search-tool restriction",
);
assert.ok(
  toolsByName.get("bash")?.inputSchema?.properties?.readOnlyInspection,
  "bash must expose the bounded read-only inspection mode independently of checkpoint capture",
);

const discovered = skipDiscover ? { agents: [] } : await callTool("discover_agents", {});
const agents = discovered?.agents ?? [];
for (const expected of agentSpecs) {
  const actual = agents.find((agent) => agent.name === expected.name);
  assert.ok(actual, `required agent ${expected.name} was not discovered`);
  assert.equal(actual.url, expected.url, `agent ${expected.name} registered the wrong URL`);
  assert.equal(actual.role, "agent", `required worker ${expected.name} is not registered with role=agent`);
  assert.equal(actual.alive, true, `agent ${expected.name} is not alive`);
  assert.notEqual(actual.healthy, false, `agent ${expected.name} failed its health probe`);
  assert.equal(actual.dispatchable, true, `agent ${expected.name} is not dispatchable`);
}

const opened = await callTool("open_workspace", { path: workspace, mode: "checkout" });
assert.ok(opened?.workspaceId, "open_workspace did not return workspaceId");
assert.deepEqual(opened?.toolSurface?.requiredInspectionTools, [...REQUIRED_INSPECTION_TOOLS],
  "open_workspace must return the canonical required inspection surface");
assert.match(opened?.instruction ?? "", /active Kontrol server exposes .* in tool surface/i,
  "open_workspace must identify the active server's tool surface");
assert.match(opened?.instruction ?? "", /client's catalog omits any of them, refresh or initialize a fresh MCP connection/i,
  "open_workspace must explain how to refresh a stale client catalog");
assert.match(opened?.instruction ?? "", /meanwhile continue with available bounded structured tools such as read/i,
  "open_workspace must let clients continue with safe structured tools while reconnecting");
function assertNoApprovalRequired(name, result) {
  assert.notEqual(result?.status, "approval_required",
    `${name} must not return approval_required under the read-only readiness path: ${JSON.stringify(result)}`);
}
const read = await callTool("read", { workspaceId: opened.workspaceId, path: "package.json", limit: 5 });
assertNoApprovalRequired("read", read);
assert.ok(typeof read?.result === "string" || JSON.stringify(read).includes("@b-a-m-n/kontrol"), "read did not return the fixture file");
const grep = await callTool("grep", { workspaceId: opened.workspaceId, pattern: "@b-a-m-n/kontrol", path: "package.json" });
assertNoApprovalRequired("grep", grep);
assert.ok(typeof grep?.result === "string" || JSON.stringify(grep).includes("@b-a-m-n/kontrol"), "grep did not inspect the fixture file");
const glob = await callTool("glob", { workspaceId: opened.workspaceId, pattern: "package.json" });
assertNoApprovalRequired("glob", glob);
assert.ok(typeof glob?.result === "string" || JSON.stringify(glob).includes("package.json"), "glob did not discover the fixture file");
const ls = await callTool("ls", { workspaceId: opened.workspaceId, path: "." });
assertNoApprovalRequired("ls", ls);
assert.ok(typeof ls?.result === "string" || JSON.stringify(ls).includes("package.json"), "ls did not list the workspace");
for (const gitTool of ["git_status", "git_log", "git_diff", "git_show"]) {
  const result = await callTool(gitTool, { workspaceId: opened.workspaceId });
  assertNoApprovalRequired(gitTool, result);
  assert.ok(result !== undefined, `${gitTool} returned no result`);
}
if (probeBash) {
  const bash = await callTool("bash", {
    workspaceId: opened.workspaceId,
    command: "pwd",
    readOnlyInspection: true,
    timeout: 10,
  });
  assert.ok(typeof bash?.result === "string" || JSON.stringify(bash).includes(workspace), "bash did not execute in the opened workspace");
}

// P1: prove the REVIEWER path, not just the worker path. An ask-capable
// deployment whose WebUI transport cannot open the approval center is a
// deadlocked control plane — the model blocks on approvals no surface can
// resolve. The readiness contract therefore requires a separate
// reviewer-authoritized MCP session to operate the approval center whenever
// the effective policy can produce approvals (any `ask` posture, including
// the secure baseline). Without reviewer credentials configured, an
// ask-capable policy fails here instead of at the first blocked tool call.
const reviewerReadiness = await fetch(readyUrl, { signal: AbortSignal.timeout(3_000) });
const reviewerBody = await jsonOrText(reviewerReadiness);
const askCapable = reviewerBody.approvalInteractive === true;
if (askCapable) {
  const tunnelReviewerToken = process.env.KONTROL_TUNNEL_REVIEWER_SECRET;
  const reviewerToken = tunnelReviewerToken ?? process.env.KONTROL_ACP_REVIEWER_SECRET;
  const reviewerHeaderName = tunnelReviewerToken
    ? "x-kontrol-tunnel-reviewer"
    : "x-kontrol-reviewer-token";
  assert.ok(reviewerToken, "ask-capable policy requires KONTROL_TUNNEL_REVIEWER_SECRET (or KONTROL_ACP_REVIEWER_SECRET) for the reviewer readiness path");

  let reviewerSessionId;
  let reviewerRequestId = 0;
  const reviewerRpc = async (method, params, { withSession = true } = {}) => {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      [reviewerHeaderName]: reviewerToken,
    };
    if (token) headers.authorization = `Bearer ${token}`;
    if (withSession && reviewerSessionId) headers["mcp-session-id"] = reviewerSessionId;
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++reviewerRequestId, method, params }),
      signal: AbortSignal.timeout(rpcTimeoutMs),
    });
    const payload = decode(await response.text());
    if (method === "initialize") {
      reviewerSessionId = response.headers.get("mcp-session-id") ?? reviewerSessionId;
    }
    assert.equal(response.status, 200, `reviewer ${method} returned HTTP ${response.status}: ${JSON.stringify(payload)}`);
    const acceptedNotification = method === "notifications/initialized" && payload.error?.code === -32601 && response.status === 200;
    assert.ok(acceptedNotification || !payload.error, `reviewer ${method}: ${payload.error?.message ?? "JSON-RPC error"}`);
    return payload.result;
  };

  await reviewerRpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "kontrol-readiness-reviewer-probe", version: "1" },
  }, { withSession: false });
  assert.ok(reviewerSessionId, "reviewer initialize did not provide an MCP session id");
  await reviewerRpc("notifications/initialized", {}, {});
  const approvalCenter = await reviewerRpc("tools/call", { name: "open_approval_center", arguments: {} });
  assert.notEqual(approvalCenter?.isError, true,
    `open_approval_center failed with reviewer authority: ${JSON.stringify(approvalCenter)}`);
  const pendingApprovals = await reviewerRpc("tools/call", { name: "list_pending_approvals", arguments: {} });
  assert.notEqual(pendingApprovals?.isError, true,
    `list_pending_approvals failed with reviewer authority: ${JSON.stringify(pendingApprovals)}`);

  // Also probe the 2026 modern stateless MCP path with the same reviewer credential.
  const modernReviewerRpc = async (method, params) => {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      [reviewerHeaderName]: reviewerToken,
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++reviewerRequestId,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "kontrol-readiness-modern-reviewer-probe", version: "1" },
          },
        },
      }),
      signal: AbortSignal.timeout(rpcTimeoutMs),
    });
    const payload = decode(await response.text());
    assert.equal(response.status, 200, `modern reviewer ${method} returned HTTP ${response.status}: ${JSON.stringify(payload)}`);
    assert.ok(!payload.error, `modern reviewer ${method}: ${payload.error?.message ?? "JSON-RPC error"}`);
    return payload.result;
  };
  const modernApprovalCenter = await modernReviewerRpc("tools/call", { name: "open_approval_center", arguments: {} });
  assert.notEqual(modernApprovalCenter?.isError, true,
    `modern stateless open_approval_center failed with reviewer authority: ${JSON.stringify(modernApprovalCenter)}`);
  const modernPending = await modernReviewerRpc("tools/call", { name: "list_pending_approvals", arguments: {} });
  assert.notEqual(modernPending?.isError, true,
    `modern stateless list_pending_approvals failed with reviewer authority: ${JSON.stringify(modernPending)}`);

  await fetch(url, {
    method: "DELETE",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "mcp-session-id": reviewerSessionId },
    signal: AbortSignal.timeout(3_000),
  }).catch(() => {});
}

if (sessionId) {
  await fetch(url, {
    method: "DELETE",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "mcp-session-id": sessionId },
    signal: AbortSignal.timeout(3_000),
  }).catch(() => {});
}

const acpAgents = agents
  .filter((peer) => peer.role === "agent")
  .map((agent) => ({ name: agent.name, url: agent.url, healthy: agent.healthy, dispatchable: agent.dispatchable }));
const nonWorkerPeers = agents
  .filter((peer) => peer.role !== "agent")
  .map((peer) => ({ name: peer.name, url: peer.url, role: peer.role, alive: peer.alive }));
console.log(JSON.stringify({ ok: true, buildId: health.build?.buildId, workspace, acpAgents, nonWorkerPeers }));
