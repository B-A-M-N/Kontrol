/**
 * Real ordinary reviewed-task UAT.
 *
 * This is NOT a mission test. It drives the default product flow:
 *   submit_to_coding_agent -> real ACP worker -> review barrier ->
 *   human-style changes_requested -> durable continuation -> resubmit ->
 *   approve -> same logical work session.
 *
 * Emits a canonical qualification receipt envelope under
 * `$KONTROL_STATE_DIR/qualification/reviewed-task-uat-receipt.json` (never
 * dirtying the repo root) that `kontrol qualify import` can validate directly.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const baseUrl = process.env.KONTROL_UAT_URL ?? "http://127.0.0.1:7676/mcp";
const bearer = process.env.KONTROL_TUNNEL_TOKEN;
const reviewer = process.env.KONTROL_ACP_REVIEWER_SECRET;
if (!reviewer) throw new Error("KONTROL_ACP_REVIEWER_SECRET is required.");

const agentName = process.env.KONTROL_REVIEWED_TASK_UAT_AGENT ?? "hermes-agent";
const expectedProvider = process.env.KONTROL_HERMES_EXPECTED_PROVIDER?.trim() || undefined;
const expectedModel = process.env.KONTROL_HERMES_EXPECTED_MODEL?.trim() || undefined;
const explicitWorkspace = process.env.KONTROL_UAT_WORKSPACE?.trim() || undefined;
const stateDir = resolve(process.env.KONTROL_STATE_DIR ?? join(homedir(), ".local", "state", "kontrol"));
const receiptPath = process.env.KONTROL_REVIEWED_TASK_UAT_RECEIPT
  ? resolve(process.env.KONTROL_REVIEWED_TASK_UAT_RECEIPT)
  : join(stateDir, "qualification", "reviewed-task-uat-receipt.json");
const toolSurfaceVersion = process.env.KONTROL_TOOL_SURFACE_VERSION ?? "unspecified";

function prepareFixtureWorkspace() {
  if (explicitWorkspace) {
    const wsPath = resolve(explicitWorkspace);
    const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: wsPath, encoding: "utf8" }).trim();
    if (dirty.length > 0) {
      throw new Error(`Qualification workspace ${wsPath} has uncommitted changes before dispatch:\n${dirty}`);
    }
    return { fixture: wsPath, cleanup: () => undefined };
  }
  const wsPath = resolve(".kontrol-qualify-tmp", `uat-reviewed-task-${Date.now()}-${randomUUID().slice(0, 8)}`);
  mkdirSync(wsPath, { recursive: true, mode: 0o700 });
  writeFileSync(join(wsPath, "package.json"), `${JSON.stringify({
    name: "kontrol-uat-fixture",
    version: "1.0.0",
    type: "module",
    scripts: {
      test: "node --test math.test.js",
      "uat:hold": "node -e \"setInterval(() => {}, 1000)\"",
    },
  }, null, 2)}\n`, "utf8");
  writeFileSync(join(wsPath, "math.js"), "export function add(a, b) {\n  return a - b;\n}\n", "utf8");
  writeFileSync(
    join(wsPath, "math.test.js"),
    "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { add } from \"./math.js\";\n\ntest(\"add sums two numbers\", () => {\n  assert.equal(add(2, 3), 5);\n});\n",
    "utf8",
  );
  execFileSync("git", ["init", "-q"], { cwd: wsPath });
  execFileSync("git", ["add", "package.json", "math.js", "math.test.js"], { cwd: wsPath });
  execFileSync("git", ["-c", "user.name=Kontrol", "-c", "user.email=kontrol@local", "commit", "-q", "--no-verify", "-m", "initial qualification fixture"], { cwd: wsPath });
  return {
    fixture: wsPath,
    cleanup: () => {
      try {
        rmSync(wsPath, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    },
  };
}

const { fixture, cleanup: cleanupFixture } = prepareFixtureWorkspace();

let sessionId;
let rpcId = 0;
function decode(text) {
  const body = text.trim();
  const data = body.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
  return JSON.parse(data || body);
}
async function rpc(method, params, { session = true } = {}) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-kontrol-reviewer-token": reviewer,
  };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (session && sessionId) headers["mcp-session-id"] = sessionId;
  const response = await fetch(baseUrl, {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    signal: AbortSignal.timeout(120_000),
  });
  const payload = decode(await response.text());
  if (method === "initialize") sessionId = response.headers.get("mcp-session-id") ?? sessionId;
  if (!response.ok || payload.error) throw new Error(`${method}: ${payload.error?.message ?? response.status}`);
  return payload.result;
}
async function tool(name, args) {
  const result = await rpc("tools/call", { name, arguments: args });
  if (result.isError) throw new Error(`${name}: ${result.content?.map((item) => item.text).join(" ")}`);
  return result.structuredContent ?? result;
}
async function notify(method, params) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-kontrol-reviewer-token": reviewer,
    "mcp-session-id": sessionId,
  };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const response = await fetch(baseUrl, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method, params }) });
  if (!response.ok) throw new Error(`${method}: ${response.status}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function computeSubjectFingerprint(kind, subject) {
  const normalised = Object.fromEntries(
    Object.entries(subject)
      .filter(([, value]) => value !== undefined && value !== null && value !== "")
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  return createHash("sha256").update(JSON.stringify({ kind, subject: normalised })).digest("hex");
}

await rpc("initialize", {
  protocolVersion: "2025-06-18", capabilities: {},
  clientInfo: { name: "kontrol-live-reviewed-task-uat", version: "1" },
}, { session: false });
if (!sessionId) throw new Error("Server did not return an MCP session id.");
await notify("notifications/initialized", {});

// Preflight: the exact agent must be registered, healthy, AND dispatchable.
const agents = await tool("discover_agents", {});
const list = agents.agents ?? agents.data ?? agents;
const candidate = Array.isArray(list)
  ? list.find((a) => a.name === agentName || a.id === agentName)
  : undefined;
assert.ok(candidate, `agent ${agentName} is not registered`);
assert.equal(candidate.healthy, true, `agent ${agentName} must be healthy`);
assert.equal(candidate.dispatchable, true, `agent ${agentName} must be dispatchable`);

const opened = await tool("open_workspace", { path: fixture });
const workspaceId = opened.workspaceId ?? opened.workspaceSessionId;
assert.ok(workspaceId, "open_workspace did not return a workspace id");

// Fetch authoritative buildId/serverVersion/toolSurfaceVersion from the running
// server (KONTROL_EXPECTED_BUILD_ID is an assertion, never the source of evidence).
const liveIdentity = await tool("get_runtime_qualification_identity", { workspaceId });
const liveBuildId = liveIdentity.buildId;
const liveServerVersion = liveIdentity.serverVersion ?? "1.0.4";
const liveToolSurfaceVersion = liveIdentity.toolSurfaceVersion ?? toolSurfaceVersion;
assert.ok(liveBuildId && liveBuildId !== "unknown", "running server did not report an immutable buildId");
if (process.env.KONTROL_EXPECTED_BUILD_ID) {
  assert.equal(liveBuildId, process.env.KONTROL_EXPECTED_BUILD_ID,
    `running server buildId (${liveBuildId}) does not match KONTROL_EXPECTED_BUILD_ID`);
}

async function snapshot(workSessionId) {
  return tool("get_work_session_snapshot", { sessionId: workSessionId });
}
async function waitForSubmission(workSessionId, number, timeoutMs = 900_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await snapshot(workSessionId);
    const sub = snap.latestSubmission;
    if (snap.status === "awaiting_review" && sub && (sub.submissionNumber ?? 1) === number) return { snap, sub };
    await sleep(5_000);
  }
  throw new Error(`timed out waiting for submission #${number} on ${workSessionId}`);
}

const FIRST_TASK = [
  "Inspect this workspace and the failing test. Do NOT modify any files during this first turn.",
  "Read math.js and math.test.js, summarize your findings, and finish this turn so Kontrol's review barrier captures submission #1.",
  "Do not declare the task completed and do not request policy approvals.",
].join(" ");

let workSessionId;
try {
  const dispatched = await tool("submit_to_coding_agent", {
    task: FIRST_TASK,
    taskKind: "implementation",
    workspaceId,
    agentName,
    dispatchIntent: "required_delegate",
    completionPolicy: "webui_approval_required",
    clientMutationId: `uat-reviewed-first-${Date.now()}`,
  });
  workSessionId = dispatched.workSessionId;
  assert.ok(workSessionId, "submit_to_coding_agent returned no workSessionId");

  const first = await waitForSubmission(workSessionId, 1);
  const submission1 = first.sub;
  const exec1 = first.snap.execution;
  // Fail closed on exact trusted attempt execution identity — never silently skip.
  assert.ok(exec1 && typeof exec1 === "object", "get_work_session_snapshot must return trusted execution identity");
  if (expectedProvider) {
    assert.equal(exec1.provider, expectedProvider, `expected provider ${expectedProvider}, got ${exec1.provider}`);
  }
  if (expectedModel) {
    assert.equal(exec1.model, expectedModel, `expected model ${expectedModel}, got ${exec1.model}`);
  }
  assert.ok(exec1.providerConfigSha256, "trusted execution identity must include providerConfigSha256");
  assert.equal(Number(submission1.additions ?? 0), 0, "submission #1 must have 0 additions");
  assert.equal(Number(submission1.removals ?? 0), 0, "submission #1 must have 0 removals");

  for (const action of ["approve", "requestChanges", "reject"]) {
    assert.equal(first.snap.reviewerActions?.[action]?.enabled, true, `${action} must be enabled on a real pending submission`);
  }
  assert.equal(first.snap.reviewerActions?.handoff?.enabled, false, "handoff must be fenced while awaiting review");
  const review1 = await tool("get_review_submission", { sessionId: workSessionId });
  const firstSubmissionId = review1.submissionId ?? submission1.submissionId;
  assert.ok(firstSubmissionId, "first submission must have a submissionId");
  assert.ok(review1.submissionId ?? review1.patch, "review submission has no immutable content");

  const changes = await tool("provide_review_feedback", {
    sessionId: workSessionId,
    submissionId: firstSubmissionId,
    diffSha256: review1.diffSha256 ?? submission1.diffSha256,
    reviewEpoch: review1.reviewEpoch ?? submission1.reviewEpoch,
    verdict: "changes_requested",
    comments: "Fix add() so the supplied test passes. Run the test and resubmit.",
    allowedNextActions: ["read_files", "edit_files", "run_commands", "resubmit", "await_feedback", "cancel"],
    clientMutationId: `uat-reviewed-changes-${Date.now()}`,
  });
  assert.ok(changes.status ?? changes.verdict, "changes_requested was not accepted");

  const second = await waitForSubmission(workSessionId, 2);
  const secondSubmissionId = second.sub.submissionId;
  assert.ok(secondSubmissionId, "second submission must have a submissionId");
  assert.notEqual(secondSubmissionId, firstSubmissionId, "continuation must create a distinct submission id");
  assert.ok((second.sub.reviewEpoch ?? 2) > (submission1.reviewEpoch ?? 1), "review epoch must advance on resubmission");
  assert.equal(second.snap.execution?.provider, exec1.provider, "continuation must preserve provider");
  assert.equal(second.snap.execution?.model, exec1.model, "continuation must preserve model");

  const review2 = await tool("get_review_submission", { sessionId: workSessionId });
  assert.match(review2.patch ?? "", /add\(a, b\)/, "the diff must contain the corrected implementation");
  const testOutput = execFileSync("npm", ["test"], { cwd: fixture, encoding: "utf8", timeout: 120_000 });
  assert.match(testOutput, /pass|ok/i, "fixture npm test did not pass");

  const approved = await tool("provide_review_feedback", {
    sessionId: workSessionId,
    submissionId: review2.submissionId ?? secondSubmissionId,
    diffSha256: review2.diffSha256 ?? second.sub.diffSha256,
    reviewEpoch: review2.reviewEpoch ?? second.sub.reviewEpoch,
    verdict: "approve",
    clientMutationId: `uat-reviewed-approve-${Date.now()}`,
  });
  assert.ok(approved.status ?? approved.verdict, "approve was not accepted");

  const final = await snapshot(workSessionId);
  assert.equal(final.status, "approved", `expected approved terminal status, got ${final.status}`);
  assert.equal(final.latestSubmission?.status, "reviewed", "latest submission must be reviewed");
  assert.equal(final.hasMission, false, "ordinary reviewed work must not attach a mission");

  const subjectFingerprint = computeSubjectFingerprint("reviewed_task_real_agent", {
    buildId: liveBuildId,
    agentRegistrationId: exec1.agentId,
    agentGeneration: exec1.adapterGeneration,
    runtimeGeneration: exec1.runtimeGeneration,
    provider: exec1.provider,
    model: exec1.model,
    providerConfigSha256: exec1.providerConfigSha256,
  });

  const receipt = {
    kind: "reviewed_task_real_agent",
    buildId: liveBuildId,
    serverVersion: liveServerVersion,
    toolSurfaceVersion: liveToolSurfaceVersion,
    subjectFingerprint,
    status: "passed",
    workspaceSessionId: workspaceId,
    workSessionId,
    agentId: exec1.agentId,
    agentName: exec1.agentName ?? agentName,
    agentGeneration: exec1.adapterGeneration,
    provider: exec1.provider,
    model: exec1.model,
    providerConfigSha256: exec1.providerConfigSha256,
    createdAt: new Date().toISOString(),
    evidence: {
      workSessionId,
      firstSubmissionId,
      secondSubmissionId,
      continuationObserved: true,
      reviewVerdicts: ["changes_requested", "approve"],
      executionIdentitySha256: exec1.executionIdentitySha256,
      identitySource: exec1.identitySource,
      executionIdentitySource: exec1.executionIdentitySource,
      adapter: exec1.adapter,
      fixtureVerification: { command: "npm test", passed: true },
      execution: exec1,
    },
  };

  mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(receipt, null, 2));
} finally {
  if (workSessionId) {
    try {
      const snap = await snapshot(workSessionId);
      if (!["approved", "completed", "rejected", "cancelled", "failed", "failed_protocol"].includes(snap.status)) {
        await tool("cancel_work_session", {
          sessionId: workSessionId,
          reason: "live-reviewed-task-uat cleanup",
          clientMutationId: `uat-reviewed-cleanup-${workSessionId}`,
        });
      }
    } catch {
      // best-effort cleanup
    }
  }
  cleanupFixture();
}
