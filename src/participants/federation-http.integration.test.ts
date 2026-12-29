/**
 * Real HTTP MCP Transport Integration Test for Multi-Participant Federation
 * (Section 9 & 15, F-001..F-027).
 *
 * Spins up a real Kontrol Express + Streamable HTTP MCP server on loopback and
 * exercises:
 * - Protected out-of-band HTTP one-time credential exchange (`POST /participants/:id/exchange-credential`)
 *   with zero raw credentials in MCP outputs and single-use replay rejection (F-020)
 * - Conflicting multi-auth header fail-closed rejection (F-020)
 * - Transport-header participant authentication (`X-Kontrol-Participant-Id` + `X-Kontrol-Participant-Token`)
 * - Common MCP boundary capability enforcement + live mid-connection grant narrowing & revocation (F-015, F-017)
 * - `task:review` denied generic work-session mutation (`cancel_work_session`) (F-016)
 * - Pull-based task claim returning full immutable `ParticipantExecutionEnvelope`
 * - Round 1 `submit_for_review` -> self/cross-alias rejection -> independent `changes_requested`
 * - Mandatory continuation claim & acknowledgement advancing `executionGeneration` 1 -> 2,
 *   fencing stale generation 1, and attributing Round 2 to generation 2 (F-021, F-022)
 * - Real parent-to-descendant cancellation propagation + exact `acknowledge_participant_cancellation`
 *   with `{ assignmentId, executionGeneration, cancellationIntentId, terminationReceiptId }` (F-014)
 * - Durability & startup recovery across full HTTP server restart on same SQLite stateDir
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/client.js";
import { createServer } from "../server.js";
import { createWorkSessionManager } from "../work-sessions.js";

const workspaceRoot = mkdtempSync(join(tmpdir(), "kontrol-fed-http-ws-"));
const stateDir = mkdtempSync(join(tmpdir(), "kontrol-fed-http-state-"));
const configDir = mkdtempSync(join(tmpdir(), "kontrol-fed-http-cfg-"));
const worktreeRoot = mkdtempSync(join(tmpdir(), "kontrol-fed-http-wt-"));

mkdirSync(workspaceRoot, { recursive: true });
writeFileSync(
  join(workspaceRoot, "package.json"),
  JSON.stringify({ name: "fed-http-fixture", version: "1.0.0", type: "module", scripts: { test: "node --test math.test.js" } }, null, 2),
);
writeFileSync(join(workspaceRoot, "math.js"), "export function add(a, b) {\n  return a - b;\n}\n");
writeFileSync(
  join(workspaceRoot, "math.test.js"),
  'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "./math.js";\ntest("add", () => assert.equal(add(2, 3), 5));\n',
);
execFileSync("git", ["init", "-q"], { cwd: workspaceRoot });
execFileSync("git", ["config", "user.email", "fed-test@kontrol.local"], { cwd: workspaceRoot });
execFileSync("git", ["config", "user.name", "Fed Test"], { cwd: workspaceRoot });
execFileSync("git", ["add", "."], { cwd: workspaceRoot });
execFileSync("git", ["commit", "-q", "--no-verify", "-m", "init"], { cwd: workspaceRoot });

const tunnelReviewerSecret = "fed-http-test-tunnel-reviewer-secret-32chars";
writeFileSync(join(configDir, "tunnel-reviewer.secret"), tunnelReviewerSecret, { mode: 0o600 });

function makeConfig() {
  return loadConfig({
    KONTROL_CONFIG_DIR: configDir,
    KONTROL_ALLOWED_ROOTS: workspaceRoot,
    KONTROL_STATE_DIR: stateDir,
    KONTROL_WORKTREE_ROOT: worktreeRoot,
    KONTROL_AUTH_MODE: "tunnel",
    KONTROL_ACP_ENABLED: "true",
    KONTROL_ACP_AGENT_SECRET: "fed-http-test-agent-secret-32chars",
    KONTROL_ACP_REVIEWER_SECRET: "fed-http-test-reviewer-secret-32chars",
    KONTROL_ACP_ADAPTER_SECRET: "fed-http-test-adapter-secret-32chars",
    KONTROL_TUNNEL_REVIEWER_SECRET: tunnelReviewerSecret,
    KONTROL_POLICY_MODE: "allow",
    KONTROL_TOOL_MODE: "full",
    KONTROL_LOG_LEVEL: "error",
    KONTROL_BUILD_ID: "fed-http-build-v1",
  });
}

async function startServer() {
  const running = createServer(makeConfig());
  const httpServer = running.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => httpServer.once("listening", resolve));
  const address = httpServer.address();
  assert.ok(address && typeof address === "object");
  return { running, httpServer, origin: `http://127.0.0.1:${address.port}`, url: `http://127.0.0.1:${address.port}/mcp` };
}

async function stopServer(srv: Awaited<ReturnType<typeof startServer>>) {
  await new Promise<void>((resolve) => srv.httpServer.close(() => resolve()));
  await srv.running.close?.();
}

async function connectMcp(url: string, name: string, headers: Record<string, string>): Promise<Client> {
  const client = new Client({ name, version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } });
  await client.connect(transport);
  return client;
}

async function callOk(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await client.callTool({ name, arguments: args });
  if ((res as { isError?: boolean }).isError) {
    const text = ((res as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join(" ");
    throw new Error(`Expected ${name} to succeed, got error: ${text}`);
  }
  return ((res as { structuredContent?: Record<string, unknown> }).structuredContent ?? res) as Record<string, unknown>;
}

async function callErr(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const res = await client.callTool({ name, arguments: args });
  if (!(res as { isError?: boolean }).isError) {
    throw new Error(`Expected ${name} to fail closed, but it succeeded: ${JSON.stringify(res)}`);
  }
  return ((res as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join(" ");
}

async function exchangeCredentialOnce(origin: string, approval: Record<string, unknown>): Promise<string> {
  // F-020: Reusable transport credential MUST NOT appear in MCP approval output!
  assert.equal(approval.participantCredential, undefined, "F-020: raw participantCredential MUST NOT appear in MCP tool output");
  const ex = approval.enrollmentExchange as {
    participantId: string;
    enrollmentExchangeHandle: string;
    exchangeEndpoint: string;
  };
  assert.ok(ex?.enrollmentExchangeHandle && ex?.exchangeEndpoint, "Approval must return one-time enrollmentExchange handle");
  const res = await fetch(`${origin}${ex.exchangeEndpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ exchangeHandle: ex.enrollmentExchangeHandle }),
  });
  assert.equal(res.status, 200, "First out-of-band HTTP credential exchange must succeed");
  const body = await res.json() as { ok: boolean; participantCredential: string };
  assert.equal(body.ok, true);
  assert.ok(body.participantCredential.length >= 20);

  // Replay MUST be rejected (409)!
  const replay = await fetch(`${origin}${ex.exchangeEndpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ exchangeHandle: ex.enrollmentExchangeHandle }),
  });
  assert.equal(replay.status, 409, "F-020: replayed enrollmentExchangeHandle must be rejected with 409");
  return body.participantCredential;
}

let srv = await startServer();
const clientsToClose: Client[] = [];

try {
  const operator = await connectMcp(srv.url, "fed-http-operator", {
    "x-kontrol-tunnel-reviewer": tunnelReviewerSecret,
  });
  clientsToClose.push(operator);

  const opened = await callOk(operator, "open_workspace", { path: workspaceRoot });
  const workspaceId = String(opened.workspaceId ?? "");
  assert.ok(workspaceId, "open_workspace returned workspaceId");

  // 1. Idempotent enrollment + fail-closed workspaceScope=none before approval (F-003, F-005)
  const workerEnroll1 = await callOk(operator, "request_participant_enrollment", {
    displayName: "HTTP Worker Agent",
    transportType: "mcp_only",
    principalId: "federated-agent:http-worker",
    advertisedCapabilities: ["task:execute", "task:review", "workspace:inspect"],
    requestedWorkspaceIds: [workspaceId],
    clientMutationId: "http-enroll-worker-1",
  });
  const workerEnroll2 = await callOk(operator, "request_participant_enrollment", {
    displayName: "HTTP Worker Agent",
    transportType: "mcp_only",
    principalId: "federated-agent:http-worker",
    advertisedCapabilities: ["task:execute", "task:review", "workspace:inspect"],
    requestedWorkspaceIds: [workspaceId],
    clientMutationId: "http-enroll-worker-1",
  });
  const workerPart = workerEnroll1.participant as Record<string, unknown>;
  const workerId = String(workerPart.participantId);
  assert.equal(String((workerEnroll2.participant as Record<string, unknown>).participantId), workerId);
  assert.equal((workerPart.workspaceScope as { kind?: string })?.kind, "none");

  const workerAliasEnroll = await callOk(operator, "request_participant_enrollment", {
    displayName: "HTTP Worker Alias",
    transportType: "mcp_only",
    principalId: "federated-agent:http-worker",
    advertisedCapabilities: ["task:review", "workspace:inspect"],
    requestedWorkspaceIds: [workspaceId],
    clientMutationId: "http-enroll-worker-alias-1",
  });
  const workerAliasId = String((workerAliasEnroll.participant as Record<string, unknown>).participantId);

  const reviewerEnroll = await callOk(operator, "request_participant_enrollment", {
    displayName: "HTTP Reviewer Agent",
    transportType: "mcp_only",
    principalId: "federated-agent:http-reviewer",
    advertisedCapabilities: ["task:review", "workspace:inspect"],
    requestedWorkspaceIds: [workspaceId],
    clientMutationId: "http-enroll-reviewer-1",
  });
  const reviewerId = String((reviewerEnroll.participant as Record<string, unknown>).participantId);

  const delegatorEnroll = await callOk(operator, "request_participant_enrollment", {
    displayName: "HTTP Delegator Agent",
    transportType: "mcp_only",
    principalId: "federated-agent:http-delegator",
    advertisedCapabilities: ["task:delegate", "workspace:inspect"],
    requestedWorkspaceIds: [workspaceId],
    clientMutationId: "http-enroll-delegator-1",
  });
  const delegatorId = String((delegatorEnroll.participant as Record<string, unknown>).participantId);

  // Approve participants and exchange one-time handles out-of-band over HTTP (F-020)
  const workerToken = await exchangeCredentialOnce(srv.origin, await callOk(operator, "approve_participant_enrollment", {
    participantId: workerId,
    grantedCapabilities: ["task:execute", "task:review", "workspace:inspect"],
    workspaceScopeKind: "selected",
    allowedWorkspaceIds: [workspaceId],
  }));
  const workerAliasToken = await exchangeCredentialOnce(srv.origin, await callOk(operator, "approve_participant_enrollment", {
    participantId: workerAliasId,
    grantedCapabilities: ["task:review", "workspace:inspect"],
    workspaceScopeKind: "selected",
    allowedWorkspaceIds: [workspaceId],
  }));
  const reviewerToken = await exchangeCredentialOnce(srv.origin, await callOk(operator, "approve_participant_enrollment", {
    participantId: reviewerId,
    grantedCapabilities: ["task:review", "workspace:inspect"],
    workspaceScopeKind: "selected",
    allowedWorkspaceIds: [workspaceId],
  }));
  const delegatorToken = await exchangeCredentialOnce(srv.origin, await callOk(operator, "approve_participant_enrollment", {
    participantId: delegatorId,
    grantedCapabilities: ["task:delegate", "workspace:inspect"],
    workspaceScopeKind: "selected",
    allowedWorkspaceIds: [workspaceId],
  }));

  // F-020: Conflicting multi-auth headers MUST fail closed at HTTP ingress!
  const conflictRes = await fetch(srv.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "accept": "application/json, text/event-stream",
      "x-kontrol-tunnel-reviewer": tunnelReviewerSecret,
      "x-kontrol-participant-id": workerId,
      "x-kontrol-participant-token": workerToken,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "conflict-test", version: "1.0.0" } } }),
  });
  assert.equal(conflictRes.status, 403, "F-020: conflicting reviewer + participant headers MUST fail closed with HTTP 403");

  // Verify credentials NEVER leak in list_participants or inspect_participant
  const listed = await callOk(operator, "list_participants", {});
  assert.ok(!JSON.stringify(listed).includes(workerToken));
  assert.ok(!JSON.stringify(listed).includes(reviewerToken));

  // 2. Connect real separate Streamable HTTP MCP clients authenticated ONLY via HTTP headers
  const worker = await connectMcp(srv.url, "fed-http-worker", {
    "x-kontrol-participant-id": workerId,
    "x-kontrol-participant-token": workerToken,
  });
  const workerAlias = await connectMcp(srv.url, "fed-http-worker-alias", {
    "x-kontrol-participant-id": workerAliasId,
    "x-kontrol-participant-token": workerAliasToken,
  });
  const reviewer = await connectMcp(srv.url, "fed-http-reviewer", {
    "x-kontrol-participant-id": reviewerId,
    "x-kontrol-participant-token": reviewerToken,
  });
  const delegator = await connectMcp(srv.url, "fed-http-delegator", {
    "x-kontrol-participant-id": delegatorId,
    "x-kontrol-participant-token": delegatorToken,
  });
  clientsToClose.push(worker, workerAlias, reviewer, delegator);

  // F-015: Reviewer participant's MCP tool surface MUST NOT include operator governance or write tools!
  const reviewerTools = await reviewer.listTools();
  const reviewerToolNames = new Set(reviewerTools.tools.map((t) => t.name));
  assert.equal(reviewerToolNames.has("activate_review_thread"), true);
  assert.equal(reviewerToolNames.has("claim_review_handoff"), true);
  assert.equal(reviewerToolNames.has("provide_review_feedback"), true);
  assert.equal(reviewerToolNames.has("get_review_submission"), true);
  assert.equal(reviewerToolNames.has("approve_participant_enrollment"), false, "F-015/F-019: participant cannot see governance tools");
  assert.equal(reviewerToolNames.has("cancel_work_session"), false, "F-015/F-016: task:review participant cannot see cancel_work_session");

  // Delegator without task:review MUST NOT be permitted to call claim_review_handoff
  const delegatorClaimErr = await callErr(delegator, "claim_review_handoff", {
    handoffId: "handoff_nonexistent",
    expectedRevision: 1,
  });
  assert.match(delegatorClaimErr, /forbidden|not permitted|capability/i);

  const withWorkSessions = <T>(fn: (wsMgr: ReturnType<typeof createWorkSessionManager>) => T): T => {
    const db = openDatabase(stateDir);
    try {
      return fn(createWorkSessionManager(db));
    } finally {
      db.close();
    }
  };

  const parentSession = withWorkSessions((wsMgr) =>
    wsMgr.create({
      workspaceSessionId: workspaceId,
      submittedBy: "operator-http-test",
      completionPolicy: "webui_approval_required",
    }),
  );

  // 3. F-004 / F-015: Unauthorized delegation denied at MCP boundary & delegation authority
  const workerDelegateErr = await callErr(worker, "delegate_subtask", {
    parentWorkSessionId: parentSession.id,
    targetParticipantId: reviewerId,
    task: "Unauthorized delegation by worker",
  });
  assert.match(workerDelegateErr, /task:delegate|denied|capability|forbidden|not permitted/i);

  const unownedParentErr = await callErr(delegator, "delegate_subtask", {
    parentWorkSessionId: parentSession.id,
    targetParticipantId: workerId,
    task: "Delegation under unowned parent session must fail closed",
  });
  assert.match(unownedParentErr, /parent|authority|denied|not owned/i);

  // 4. Operator delegates bounded child work session to worker (>120 char full task, F-001)
  const longTask = [
    "Implement federated HTTP integration fix: read math.js and math.test.js carefully,",
    "submit Round 1 checkpoint for independent review, then apply the exact add(a, b) => a + b fix",
    "after reviewer feedback requests changes and verify npm test passes cleanly.",
  ].join(" ");
  const delegated = await callOk(operator, "delegate_subtask", {
    parentWorkSessionId: parentSession.id,
    targetParticipantId: workerId,
    task: longTask,
    completionPolicy: "webui_approval_required",
    clientMutationId: "http-delegate-child-1",
  });
  const childSessionId = String(delegated.childWorkSessionId ?? "");
  assert.ok(childSessionId);

  // F-016: Reviewer holding ONLY `task:review` MUST NOT cancel childSession!
  const reviewerCancelErr = await callErr(reviewer, "cancel_work_session", {
    sessionId: childSessionId,
    reason: "task:review must not imply cancel authority",
  });
  assert.match(reviewerCancelErr, /forbidden|not permitted|cancel/i);

  // 5. Worker claims via real HTTP MCP and receives full immutable ParticipantExecutionEnvelope (F-001, F-022)
  const claimed = await callOk(worker, "claim_assigned_task", { workSessionId: childSessionId });
  const envelope = claimed.envelope as Record<string, unknown>;
  assert.ok(envelope);
  assert.equal(envelope.task, longTask);
  assert.equal(envelope.executionGeneration, 1);
  assert.equal(envelope.continuityKind, "mcp_logical_task_continuity");
  const assignmentId = String(envelope.assignmentId);

  // 6. Round 1 submit_for_review over real HTTP MCP with exact assignmentId & executionGeneration (F-021)
  const staleGenErr = await callErr(worker, "submit_for_review", {
    sessionId: childSessionId,
    assignmentId,
    executionGeneration: 99,
    message: "Stale generation must fail",
  });
  assert.match(staleGenErr, /generation|stale/i);

  const sub1 = await callOk(worker, "submit_for_review", {
    sessionId: childSessionId,
    assignmentId,
    executionGeneration: 1,
    message: "Round 1 federated HTTP submission",
  });
  const sub1Id = String(sub1.submissionId);
  const sub1DiffSha = String(sub1.diffSha256);
  const sub1Epoch = Number(sub1.reviewEpoch);
  assert.ok(sub1Id);

  // 7. F-009: Worker self-approval AND cross-alias principal approval MUST BOTH be rejected!
  const selfApproveErr = await callErr(worker, "provide_review_feedback", {
    sessionId: childSessionId,
    submissionId: sub1Id,
    diffSha256: sub1DiffSha,
    reviewEpoch: sub1Epoch,
    verdict: "approve",
    comments: "Self-approval must fail",
  });
  assert.match(selfApproveErr, /independence|conflict|cannot review|producer|assigned|self/i);

  const aliasApproveErr = await callErr(workerAlias, "provide_review_feedback", {
    sessionId: childSessionId,
    submissionId: sub1Id,
    diffSha256: sub1DiffSha,
    reviewEpoch: sub1Epoch,
    verdict: "approve",
    comments: "Cross-alias principal self-approval must also fail",
  });
  assert.match(aliasApproveErr, /conflict|cannot review|principal|assigned/i);

  // 8. Independent Reviewer C requests changes over real HTTP MCP
  const fb1 = await callOk(reviewer, "provide_review_feedback", {
    sessionId: childSessionId,
    submissionId: sub1Id,
    diffSha256: sub1DiffSha,
    reviewEpoch: sub1Epoch,
    verdict: "changes_requested",
    comments: "Fix add(a, b) in math.js to return a + b.",
    clientMutationId: "http-fb-changes-1",
  });
  assert.equal(fb1.status, "changes_requested");

  // F-022: Resubmitting BEFORE claiming/acknowledging continuation MUST fail with continuation_required!
  writeFileSync(join(workspaceRoot, "math.js"), "export function add(a, b) {\n  return a + b;\n}\n");
  const unackedResubmitErr = await callErr(worker, "submit_for_review", {
    sessionId: childSessionId,
    assignmentId,
    executionGeneration: 1,
    message: "Must fail before continuation ack",
  });
  assert.match(unackedResubmitErr, /continuation_required|continuation/i);

  // Claim & acknowledge continuation -> advances executionGeneration 1 -> 2 and fences generation 1!
  const claimedCont = await callOk(worker, "claim_participant_continuation", { workSessionId: childSessionId });
  const contId = String((claimedCont.continuation as Record<string, unknown>).id);
  assert.ok(contId);
  const ackedCont = await callOk(worker, "acknowledge_participant_continuation", {
    workSessionId: childSessionId,
    assignmentId,
    executionGeneration: 1,
    continuationId: contId,
  });
  assert.equal(ackedCont.executionGeneration, 2, "F-022: continuation ack must advance executionGeneration to 2");

  // K-150-002: a REAL authenticated MCP participant can complete an authorized `write` through the
  // registered schema (execution envelope fields are declared), while stale/missing envelopes are rejected.
  {
    const mutEnroll = await callOk(operator, "request_participant_enrollment", {
      displayName: "HTTP Mutator",
      transportType: "mcp_only",
      principalId: "federated-agent:http-mutator",
      advertisedCapabilities: ["task:execute", "workspace:inspect", "workspace:mutate"],
      requestedWorkspaceIds: [workspaceId],
      clientMutationId: "http-enroll-mutator-1",
    });
    const mutatorId = String((mutEnroll.participant as Record<string, unknown>).participantId);
    const mutatorToken = await exchangeCredentialOnce(srv.origin, await callOk(operator, "approve_participant_enrollment", {
      participantId: mutatorId,
      grantedCapabilities: ["task:execute", "workspace:inspect", "workspace:mutate"],
      workspaceScopeKind: "selected",
      allowedWorkspaceIds: [workspaceId],
    }));
    const mutator = await connectMcp(srv.url, "fed-http-mutator", {
      "x-kontrol-participant-id": mutatorId,
      "x-kontrol-participant-token": mutatorToken,
    });
    clientsToClose.push(mutator);
    const writeTool = (await mutator.listTools()).tools.find((t) => t.name === "write");
    assert.ok(writeTool, "participant with workspace:mutate must see write");
    const props = Object.keys((writeTool!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
    for (const field of ["workSessionId", "assignmentId", "executionGeneration"]) {
      assert.ok(props.includes(field), `K-150-002: registered write schema must declare ${field}`);
    }
    const mutDelegated = await callOk(operator, "delegate_subtask", {
      parentWorkSessionId: parentSession.id,
      targetParticipantId: mutatorId,
      task: "Envelope write probe: create envelope-probe.txt under the exact execution identity.",
      completionPolicy: "webui_approval_required",
      clientMutationId: "http-delegate-mutator-1",
    });
    const mutSessionId = String(mutDelegated.childWorkSessionId ?? "");
    const mutClaim = await callOk(mutator, "claim_assigned_task", { workSessionId: mutSessionId });
    const mutEnv = mutClaim.envelope as Record<string, unknown>;
    const writeArgs = { workspaceId, path: "envelope-probe.txt", content: "probe\n" };
    assert.match(await callErr(mutator, "write", writeArgs), /execution identity|generation|stale/i, "missing envelope must fail closed");
    assert.match(await callErr(mutator, "write", { ...writeArgs, workSessionId: mutSessionId, assignmentId: String(mutEnv.assignmentId), executionGeneration: 99 }), /generation|stale/i, "stale generation must fail closed");
    const okWrite = await callOk(mutator, "write", {
      ...writeArgs,
      workSessionId: mutSessionId,
      assignmentId: String(mutEnv.assignmentId),
      executionGeneration: Number(mutEnv.executionGeneration),
    });
    assert.ok(okWrite, "current-generation participant write must succeed through the registered schema");
    assert.equal(readFileSync(join(workspaceRoot, "envelope-probe.txt"), "utf8"), "probe\n");
    // Unresolvable process / handoff resources are denied rather than treated as unscoped (K-150-003).
    assert.match(await callErr(mutator, "poll_process", { workspaceId, sessionId: "proc_does_not_exist" }), /forbidden|not permitted|capability|process/i);
  }

  // Old generation 1 is now fenced!
  const oldGenErr = await callErr(worker, "submit_for_review", {
    sessionId: childSessionId,
    assignmentId,
    executionGeneration: 1,
    continuationId: contId,
    message: "Old generation 1 must be fenced",
  });
  assert.match(oldGenErr, /stale|generation/i);

  // Submit Round 2 under generation 2 + continuationId!
  const sub2 = await callOk(worker, "submit_for_review", {
    sessionId: childSessionId,
    assignmentId,
    executionGeneration: 2,
    continuationId: contId,
    message: [
      "## Conclusion",
      "Applied the exact add(a, b) => a + b fix in math.js for Round 2 federated review.",
      "## Scope",
      "- math.js",
      "- math.test.js",
      "## Changes",
      "- `math.js`: Fixed add(a, b) to return a + b — Resolve defect flagged in Round 1 review.",
      "## Verification",
      "- Unit check: not_run",
      "## Remaining Issues",
      "- None",
      "## Limitations",
      "- None",
      "## Recommended Next Steps",
      "- Approve Round 2 submission.",
    ].join("\n"),
  });
  const sub2Id = String(sub2.submissionId);
  assert.notEqual(sub2Id, sub1Id);

  // Independent Reviewer C approves Round 2 -> terminal approved + claim marked completed (F-024)
  const fb2 = await callOk(reviewer, "provide_review_feedback", {
    sessionId: childSessionId,
    submissionId: sub2Id,
    diffSha256: String(sub2.diffSha256),
    reviewEpoch: Number(sub2.reviewEpoch),
    verdict: "approve",
    comments: "Verified fix passes.",
    clientMutationId: "http-fb-approve-2",
  });
  assert.equal(fb2.status, "approved");

  // 9. F-008 / F-014: Parent-to-descendant cancellation quiescence + exact intent & receipt over real HTTP MCP
  const cancelParent = withWorkSessions((wsMgr) =>
    wsMgr.create({
      workspaceSessionId: workspaceId,
      submittedBy: "operator-http-test",
      completionPolicy: "webui_approval_required",
    }),
  );
  const cancelDeleg = await callOk(operator, "delegate_subtask", {
    parentWorkSessionId: cancelParent.id,
    targetParticipantId: workerId,
    task: "Cancellable HTTP federated subtask",
    completionPolicy: "webui_approval_required",
    clientMutationId: "http-cancel-child-1",
  });
  const cancelChildId = String(cancelDeleg.childWorkSessionId);
  const cancelClaimed = await callOk(worker, "claim_assigned_task", { workSessionId: cancelChildId });
  const cancelEnv = cancelClaimed.envelope as Record<string, unknown>;

  await callOk(operator, "cancel_work_session", {
    sessionId: cancelParent.id,
    reason: "HTTP cancellation quiescence check",
    clientMutationId: "http-cancel-parent-req",
  });
  assert.equal(withWorkSessions((wsMgr) => wsMgr.get(cancelChildId)?.status), "cancelling");
  assert.equal(withWorkSessions((wsMgr) => wsMgr.get(cancelParent.id)?.status), "cancelling");

  // Discover exact pending cancellation intent via heartbeat
  const hbWithIntents = await callOk(worker, "participant_heartbeat", {});
  const pendingIntents = (hbWithIntents.pendingCancellationIntents as Array<Record<string, unknown>>) ?? [];
  const childIntent = pendingIntents.find((i) => i.targetWorkSessionId === cancelChildId);
  assert.ok(childIntent?.id, "F-014: durable cancellation intent must be observable for cancelling child");

  // Foreign participant attempting to ack MUST be rejected!
  const foreignAckErr = await callErr(reviewer, "acknowledge_participant_cancellation", {
    workSessionId: cancelChildId,
    assignmentId: String(cancelEnv.assignmentId),
    executionGeneration: Number(cancelEnv.executionGeneration),
    cancellationIntentId: String(childIntent.id),
    terminationReceiptId: "term_forged_001",
  });
  assert.match(foreignAckErr, /does not own|forbidden|conflict/i);

  // Valid ack from owning participant finalizes BOTH child AND parent, and duplicate replay is idempotent!
  const ackRes = await callOk(worker, "acknowledge_participant_cancellation", {
    workSessionId: cancelChildId,
    assignmentId: String(cancelEnv.assignmentId),
    executionGeneration: Number(cancelEnv.executionGeneration),
    cancellationIntentId: String(childIntent.id),
    terminationReceiptId: "term_http_worker_001",
    reason: "External HTTP worker stopped cleanly",
  });
  assert.equal(ackRes.status, "cancelled");
  assert.equal(withWorkSessions((wsMgr) => wsMgr.get(cancelParent.id)?.status), "cancelled");

  const ackReplay = await callOk(worker, "acknowledge_participant_cancellation", {
    workSessionId: cancelChildId,
    assignmentId: String(cancelEnv.assignmentId),
    executionGeneration: Number(cancelEnv.executionGeneration),
    cancellationIntentId: String(childIntent.id),
    terminationReceiptId: "term_http_worker_001",
  });
  assert.equal(ackReplay.alreadyCommitted, true, "F-014: duplicate matching cancellation ack must return immutable result");

  // 10. F-017: Live mid-connection grant narrowing + immediate revocation over persistent HTTP MCP session!
  await callOk(operator, "grant_participant_capabilities", {
    participantId: reviewerId,
    grantedCapabilities: ["workspace:inspect"], // Removed task:review mid-session!
  });
  const narrowedErr = await callErr(reviewer, "provide_review_feedback", {
    sessionId: childSessionId,
    verdict: "approve",
    comments: "Must fail after live grant narrowing",
  });
  assert.match(narrowedErr, /not permitted|lacks effective|forbidden/i);

  await callOk(operator, "revoke_participant", {
    participantId: workerId,
    reason: "HTTP live revocation check",
  });
  const revokedErr = await callErr(worker, "claim_assigned_task", {});
  assert.match(revokedErr, /revoked/i);

  // 11. Durability across full HTTP server restart on same SQLite stateDir
  for (const c of clientsToClose.splice(0)) {
    await c.close().catch(() => undefined);
  }
  await stopServer(srv);
  srv = await startServer();

  const operatorAfterRestart = await connectMcp(srv.url, "fed-http-operator-2", {
    "x-kontrol-tunnel-reviewer": tunnelReviewerSecret,
  });
  clientsToClose.push(operatorAfterRestart);
  const listedAfterRestart = await callOk(operatorAfterRestart, "list_participants", {});
  const participantsAfterRestart = (listedAfterRestart.participants as Array<{ participantId: string; enrollmentStatus: string }>) ?? [];
  assert.equal(participantsAfterRestart.find((p) => p.participantId === workerId)?.enrollmentStatus, "revoked");
  assert.equal(participantsAfterRestart.find((p) => p.participantId === reviewerId)?.enrollmentStatus, "approved");

  console.log("federation-http.integration.test.ts: all real-HTTP MCP federation assertions passed");
} finally {
  for (const c of clientsToClose) {
    await c.close().catch(() => undefined);
  }
  await stopServer(srv).catch(() => undefined);
  for (const d of [workspaceRoot, stateDir, configDir, worktreeRoot]) {
    rmSync(d, { recursive: true, force: true });
  }
}
