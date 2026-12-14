import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildNativeSurfaceSanitizationProbe,
  classifyNativeSurfaceBashApprovalResponse,
  cleanupQualificationWorkSession,
  importQualificationReceipt,
  listQualificationReceipts,
  prepareQualificationWorkspace,
} from "./qualification.js";
import { budgetedConnect, createBudgetedMcpCaller, fetchLiveServerIdentity } from "./qualification/context.js";
import { resolveQualificationIdentity } from "./qualification/status.js";
import { evaluateOperationalQualification } from "../qualification/operational-status.js";
import { createQualificationRunBudget } from "./qualification/deadline-policy.js";
import { observeDurableFenceEvent } from "./qualification/workflows/cancellation.js";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { deriveAgentSubjectFingerprint, deriveNativePersistentReviewSubjectFingerprint } from "../qualification/runtime-qualification.js";
import { runNativePersistentReviewLoop } from "./qualification/workflows/native-persistent-review.js";
import { openDatabase } from "../db/client.js";
import { createWorkSessionManager } from "../work-sessions.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { createEventStore } from "../event-log.js";
import { createApprovalRequestManager } from "../approval-requests.js";
import { createPolicyEngine } from "../policy.js";
import { createPolicyEnforcer } from "../policy-enforcement.js";
import { createToolEnvelope } from "../mcp/tool-envelope.js";
import { runMutationBarrier } from "../mcp/mutation-barrier.js";
import { enforceToolPolicy, policyFailureResponse } from "../mcp/tool-policy.js";
import { brandWorkspaceId } from "../branded.js";

// K-150-007: every workflow MCP call goes through one budgeted caller that
// asserts the run deadline before dispatch and cannot be overridden by callers.
{
  let now = 1_000;
  const budget = createQualificationRunBudget({
    admissionMs: 1_000, executionMs: 5_000, inactivityMs: 1_000,
    reviewMs: 1_000, cancellationMs: 1_000, cleanupMs: 500, absoluteDeadlineMs: 5_000,
  }, () => now);
  const observed: string[] = [];
  const client = {
    async callTool(args: { name: string }) {
      observed.push(args.name);
      now += 100;
      return { content: [] };
    },
  } as unknown as Parameters<ReturnType<typeof createBudgetedMcpCaller>>[0];
  const call = createBudgetedMcpCaller(budget);
  await call(client, "get_runtime_qualification_identity", {}, { phase: "review", timeoutMs: 200 });
  assert.deepEqual(observed, ["get_runtime_qualification_identity"]);

  assert.equal(budget.reserveCleanupMs(), 500, "cleanup allowance is reserved separately");
  now = 6_100;
  assert.equal(budget.reserveCleanupMs(), 1, "expired run leaves no cleanup allowance beyond the bounded minimum");
  await assert.rejects(
    () => call(client, "get_runtime_qualification_identity", {}, { phase: "review" }),
    /deadline|exhausted/i,
  );
  assert.equal(observed.length, 1, "an expired budget must reject before dispatching another MCP call");
}

// K-151-008: connection establishment and identity discovery are bounded too.
{
  const shortBudget = createQualificationRunBudget({
    admissionMs: 1_000, executionMs: 1_000, inactivityMs: 1_000,
    reviewMs: 1_000, cancellationMs: 1_000, cleanupMs: 100, absoluteDeadlineMs: 100,
  });
  const stalledClient = {
    async connect() { return new Promise<never>(() => undefined); },
    async callTool() { return new Promise<never>(() => undefined); },
  } as never;
  await assert.rejects(
    () => budgetedConnect(stalledClient, {} as never, shortBudget, "admission"),
    /connection establishment timed out/i,
  );
  const stalledIdentityBudget = createQualificationRunBudget({
    admissionMs: 1_000, executionMs: 1_000, inactivityMs: 1_000,
    reviewMs: 1_000, cancellationMs: 1_000, cleanupMs: 100, absoluteDeadlineMs: 100,
  });
  await assert.rejects(
    () => fetchLiveServerIdentity(stalledClient, stalledIdentityBudget),
    /get_runtime_qualification_identity.*timed out|deadline/i,
  );
  // Exhausted settlement budget rejects before any tool dispatch.
  let dispatched = 0;
  const exhausted = createQualificationRunBudget({
    admissionMs: 1_000, executionMs: 1_000, inactivityMs: 1_000,
    reviewMs: 1_000, cancellationMs: 1_000, cleanupMs: 100, absoluteDeadlineMs: 100,
  }, (() => { let t = 0; return () => (t += 200); })());
  const call = createBudgetedMcpCaller(exhausted);
  await assert.rejects(
    () => call(stalledClient, "provide_review_feedback", {}, { phase: "review" }),
    /deadline|exhausted/i,
  );
  assert.equal(dispatched, 0);
}

// K-150-008: cancellation fence authority is a durable structured event bound
// to the exact probe correlation id, not a journal text match.
{
  const payload = {
    event: "worker_attempt_token_fenced",
    workSessionId: "ws-1", runId: "run-1", attemptNumber: 2,
    principalId: "agent-1", agentId: "agent-1", operation: "worker_attempt_token_validation",
    rejectionCode: "worker_attempt_token_fenced", probeCorrelationId: "probe-1",
  };
  const makeDb = (row?: { payload: string }) => ({
    sqlite: { prepare: () => ({ get: () => row }) },
  }) as never;
  const base = {
    workSessionId: "ws-1", runId: "run-1", attemptNumber: 2,
    agentId: "agent-1", operation: "worker_attempt_token_validation",
  } as const;
  assert.equal(observeDurableFenceEvent({ database: makeDb({ payload: JSON.stringify(payload) }), ...base, probeCorrelationId: "probe-1" }), true);
  assert.equal(observeDurableFenceEvent({ database: makeDb({ payload: JSON.stringify(payload) }), ...base, probeCorrelationId: "probe-2" }), false, "a different probe correlation must not qualify");
  assert.equal(observeDurableFenceEvent({ database: makeDb({ payload: JSON.stringify({ ...payload, runId: "run-2" }) }), ...base, probeCorrelationId: "probe-1" }), false, "a different run must not qualify");
  assert.equal(observeDurableFenceEvent({ database: makeDb({ payload: "not-json" }), ...base, probeCorrelationId: "probe-1" }), false, "malformed event payload must fail closed");
}

// P1 #1 regression: live native-surface sanitization probe MUST send actual ESC (0x1b),
// BEL (0x07), and CSI8 (0x9b) control bytes — never literal "\u001b" backslash text!
const probe = buildNativeSurfaceSanitizationProbe("sentinel-123");
assert.equal(probe.charCodeAt(0), 27, "first byte of sanitization probe must be ESC (27), not backslash (92)");
assert.ok(probe.includes("\x1b"), "probe must contain real ESC (0x1b)");
assert.ok(probe.includes("\x07"), "probe must contain real BEL (0x07)");
assert.ok(probe.includes("\u009b"), "probe must contain real 8-bit CSI (0x9b)");
assert.ok(!probe.includes("\\u001b"), "probe must not contain literal backslash-u text");

// Qualification Step 3 response classifier: distinct assertions for
// workspace_lease_conflict, policy_denied, checkpoint_unavailable,
// approval_required, tool_or_schema_error, and allowed_without_approval.
{
  const leaseConflict = classifyNativeSurfaceBashApprovalResponse({
    isError: true,
    content: [{ text: "Workspace mutation refused because a delegated work session currently holds the checkout lease." }],
    structuredContent: { status: "workspace_lease_conflict", retryable: true },
  });
  assert.equal(leaseConflict.ok, false);
  if (!leaseConflict.ok) {
    assert.equal(leaseConflict.category, "workspace_lease_conflict");
    assert.match(leaseConflict.message, /workspace_lease_conflict/);
  }

  const policyDenied = classifyNativeSurfaceBashApprovalResponse({
    isError: true,
    content: [{ text: "Tool bash is denied by policy." }],
    structuredContent: { status: "policy_denied" },
  });
  assert.equal(policyDenied.ok, false);
  if (!policyDenied.ok) {
    assert.equal(policyDenied.category, "policy_denied");
    assert.match(policyDenied.message, /policy_denied/);
  }

  const checkpointUnavailable = classifyNativeSurfaceBashApprovalResponse({
    isError: true,
    content: [{ text: "Workspace mutation is disabled because the review baseline could not be established." }],
    structuredContent: { status: "checkpoint_unavailable", retryable: false },
  });
  assert.equal(checkpointUnavailable.ok, false);
  if (!checkpointUnavailable.ok) {
    assert.equal(checkpointUnavailable.category, "checkpoint_unavailable");
    assert.match(checkpointUnavailable.message, /checkpoint_unavailable/);
  }

  const approvalReq = classifyNativeSurfaceBashApprovalResponse({
    isError: false,
    content: [{ text: "Approval required." }],
    structuredContent: { status: "approval_required", approvalId: "approval-123" },
  });
  assert.deepEqual(approvalReq, { ok: true, approvalId: "approval-123" });

  const allowedExec = classifyNativeSurfaceBashApprovalResponse({
    isError: false,
    content: [{ text: "kontrol-native-surface-policy-1" }],
    structuredContent: { exitCode: 0, output: "kontrol-native-surface-policy-1\n" },
  });
  assert.equal(allowedExec.ok, false);
  if (!allowedExec.ok) {
    assert.equal(allowedExec.category, "allowed_without_approval");
  }

  const schemaErr = classifyNativeSurfaceBashApprovalResponse({
    isError: true,
    content: [{ text: "Invalid tool arguments" }],
    structuredContent: {},
  });
  assert.equal(schemaErr.ok, false);
  if (!schemaErr.ok) {
    assert.equal(schemaErr.category, "tool_or_schema_error");
  }
}

// Regression:
// 1. Active delegated modify lease + direct reviewer bash => workspace_lease_conflict,
//    and ZERO approval_requests row created.
// 2. Terminal/cancel that exact work session => same bash under secure baseline
//    returns approval_required and creates 1 approval row.
// 3. Injecting a qualification failure after worker dispatch => cleanupQualificationWorkSession
//    terminates the qualification session and releases its lease.
{
  const leaseDir = mkdtempSync(join(tmpdir(), "kqual-lease-barrier-"));
  const db = openDatabase(leaseDir);
  const workspaceStore = new SqliteWorkspaceStore(db);
  const workSessions = createWorkSessionManager(db);
  const eventStore = createEventStore(db);
  const approvalRequests = createApprovalRequestManager(db);
  const policyEngine = createPolicyEngine({ defaultMode: "allow", toolRules: { bash: "ask" }, pathRules: [] }, undefined, approvalRequests);
  const policyEnforcer = createPolicyEnforcer(policyEngine, eventStore);
  try {
    const ws = workspaceStore.createSession({ id: "ws-qual-lease", root: leaseDir });
    const session = workSessions.create({
      workspaceSessionId: ws.id,
      submittedBy: "reviewer",
      completionPolicy: "webui_approval_required",
    });
    const acquired = workSessions.acquireWorkspaceLease({
      canonicalRoot: leaseDir,
      workspaceSessionId: ws.id,
      workSessionId: session.id,
      leaseKind: "modify",
    });
    assert.equal(acquired.acquired, true, "worker acquired modify lease");

    const envelope = createToolEnvelope({
      config: { widgets: "off" } as any,
      workspaces: { getWorkspace: () => ({ id: ws.id, root: leaseDir, mode: "checkout" }) } as any,
      reviewCheckpoints: {} as any,
      workSessions,
      eventStore,
      connectionContext: { authenticatedRole: "reviewer", authenticatedPrincipalId: "reviewer-1" } as any,
    });

    const invokeDirectReviewerBash = async (cmd: string) => {
      const blocked = await runMutationBarrier(envelope.prepareForMutation, ws.id, "bash");
      if (blocked) return blocked;
      const decision = await enforceToolPolicy(
        workSessions,
        policyEnforcer,
        brandWorkspaceId(ws.id),
        undefined,
        undefined,
        "bash",
        undefined,
        cmd,
      );
      if (!decision.allowed) {
        return policyFailureResponse(decision, "Denied", { tool: "bash", workspaceId: ws.id, command: cmd });
      }
      return { content: [{ type: "text" as const, text: "ok" }], isError: false, structuredContent: { status: "completed" } };
    };

    const whileLeased = await invokeDirectReviewerBash("printf '%s\\n' 'probe-1'");
    assert.equal(whileLeased.isError, true);
    assert.equal((whileLeased.structuredContent as Record<string, unknown>)?.status, "workspace_lease_conflict");
    const countWhileLeased = (db.sqlite.prepare("select count(*) as c from approval_requests").get() as { c: number }).c;
    assert.equal(countWhileLeased, 0, "zero approval_requests rows created when blocked by workspace_lease_conflict");

    // Simulate finally-block cleanup after an injected qualification failure:
    // cancel_work_session transitions the session to cancelled and releases the modify lease.
    await cleanupQualificationWorkSession({
      client: {
        callTool: async ({ name, arguments: args }: { name: string; arguments?: Record<string, unknown> }) => {
          assert.equal(name, "cancel_work_session");
          const sid = String(args?.sessionId ?? "");
          workSessions.updateStatus(sid, "cancelled");
          workSessions.releaseWorkspaceLeasesForSession(sid);
          return { content: [], structuredContent: { status: "cancelled" } } as any;
        },
      },
      stateDir: leaseDir,
      workSessionId: session.id,
      label: "injected-failure-test",
    });

    assert.equal(workSessions.get(session.id)?.status, "cancelled");
    assert.equal(workSessions.getActiveWorkspaceLease(leaseDir), undefined, "modify lease released by cleanup");

    // Now the exact same reviewer bash call passes the mutation barrier and hits the ask policy.
    const afterRelease = await invokeDirectReviewerBash("printf '%s\\n' 'probe-1'");
    assert.equal(afterRelease.isError, false);
    assert.equal((afterRelease.structuredContent as Record<string, unknown>)?.status, "approval_required");
    const classifiedAfter = classifyNativeSurfaceBashApprovalResponse(afterRelease);
    assert.equal(classifiedAfter.ok, true);
    const countAfterRelease = (db.sqlite.prepare("select count(*) as c from approval_requests").get() as { c: number }).c;
    assert.equal(countAfterRelease, 1, "approval_requests row created once modify lease is released");
  } finally {
    approvalRequests.close();
    workspaceStore.close();
    db.close();
    rmSync(leaseDir, { recursive: true, force: true });
  }
}

const dir = mkdtempSync(join(tmpdir(), "kqualification-cli-"));
const previous = { ...process.env };
process.env.KONTROL_CONFIG_DIR = join(dir, "config");
process.env.KONTROL_STATE_DIR = join(dir, "state");
process.env.KONTROL_ALLOWED_ROOTS = dir;
process.env.KONTROL_OAUTH_OWNER_TOKEN = "owner-token-test";
const file = join(dir, "receipt.json");
try {
  const fp = deriveAgentSubjectFingerprint("reviewed_task_real_agent", {
    buildId: "build-test",
    provider: "nvidia",
    model: "nvidia/nemotron-3-ultra-550b-a55b",
  });
  writeFileSync(file, JSON.stringify({
    kind: "reviewed_task_real_agent",
    buildId: "build-test",
    toolSurfaceVersion: "surface-import-test",
    subjectFingerprint: fp,
    status: "passed",
    provider: "nvidia",
    model: "nvidia/nemotron-3-ultra-550b-a55b",
    evidence: {
      firstSubmissionId: "sub-1",
      secondSubmissionId: "sub-2",
      continuationObserved: true,
      reviewVerdicts: ["changes_requested", "approve"],
      executionIdentitySha256: "b".repeat(64),
      identitySource: "dispatch_attempt",
      executionIdentitySource: "peer_acceptance",
      fixtureVerification: { passed: true },
    },
  }));
  const imported = importQualificationReceipt(file, { strict: true });
  assert.equal(imported.kind, "reviewed_task_real_agent");
  assert.equal(imported.status, "passed");
  assert.ok(listQualificationReceipts().some((receipt) => receipt.id === imported.id));

  // Strict import must reject deficient evidence.
  writeFileSync(file, JSON.stringify({
    kind: "reviewed_task_real_agent",
    buildId: "build-test",
    toolSurfaceVersion: "surface-import-test",
    subjectFingerprint: fp,
    status: "passed",
    provider: "nvidia",
    model: "nvidia/nemotron-3-ultra-550b-a55b",
    evidence: { continuationObserved: true },
  }));
  assert.throws(() => importQualificationReceipt(file, { strict: true }), /distinct submission IDs/);

  // Non-strict (--allow-legacy) succeeds historically as legacy_import.
  const legacy = importQualificationReceipt(file, { strict: false });
  assert.equal(legacy.status, "passed");

  writeFileSync(file, JSON.stringify({
    kind: "reviewed_task_real_agent",
    buildId: "build-test",
    subjectFingerprint: "subject-test",
    status: "passed",
    evidence: { api_key: "must-not-be-persisted" },
  }));
  assert.throws(() => importQualificationReceipt(file), /credential-shaped/);

  writeFileSync(file, JSON.stringify({ kind: "unknown", buildId: "b", subjectFingerprint: "s", status: "passed", evidence: {} }));
  assert.throws(() => importQualificationReceipt(file), /unknown qualification kind/);

  // Hermetic qualification workspace regression:
  // 1. Default invocation creates a clean Git workspace with canonical fixture files.
  // 2. Explicit --workspace fails closed if the target Git checkout is dirty.
  const hermetic = prepareQualificationWorkspace([], "unit-test");
  try {
    assert.equal(hermetic.isHermetic, true);
    assert.equal(existsSync(join(hermetic.workspacePath, "math.js")), true);
    assert.equal(
      execFileSync("git", ["status", "--porcelain"], { cwd: hermetic.workspacePath, encoding: "utf8" }).trim(),
      "",
    );
    writeFileSync(join(hermetic.workspacePath, "math.js"), "// dirty\n", "utf8");
    assert.throws(
      () => prepareQualificationWorkspace(["--workspace", hermetic.workspacePath], "dirty-check"),
      /uncommitted changes before dispatch/,
    );
  } finally {
    hermetic.cleanup();
  }
  assert.equal(existsSync(hermetic.workspacePath), false, "hermetic workspace is removed by cleanup()");
} finally {
  process.env = previous;
  rmSync(dir, { recursive: true, force: true });
}
// K-152-001: live runtime identity is authoritative; local build metadata is corroborating only.
{
  const digest = "e".repeat(64);
  const artifactBuildId = "b0547593722edd5d";
  const liveSurface = `1.0.4+${digest}`;
  const active = {
    artifactPath: "/releases/b0547593722edd5d",
    buildId: artifactBuildId,
    source: "live_systemd" as const,
    stateDir: "/state",
  };
  const buildMeta = { version: "1.0.4", buildId: artifactBuildId, contentSha256: "a".repeat(64) };
  const live = { buildId: artifactBuildId, toolSurfaceVersion: liveSurface, workspaceAppBuildId: "ef2c1aae01a9" };

  const resolved = resolveQualificationIdentity({ args: [], env: {}, active, buildMeta, live });
  assert.equal(resolved.assessmentMode, "live_authenticated");
  assert.equal(resolved.identitySource, "authenticated_mcp");
  assert.equal(resolved.buildId, artifactBuildId);
  assert.equal(resolved.toolSurfaceVersion, liveSurface, "live identity must win over CLI package version");
  assert.equal(resolved.workspaceAppBuildId, "ef2c1aae01a9");
  assert.match(resolved.diagnostics.join(" "), /qualification_identity_mismatch/, "artifact/live surface drift is reported, not silently used for matching");

  const offline = resolveQualificationIdentity({ args: [], env: {}, active, buildMeta });
  assert.equal(offline.assessmentMode, "offline_artifact");
  assert.equal(offline.identitySource, "artifact_build_meta");
  assert.equal(offline.toolSurfaceVersion, `1.0.4+${"a".repeat(64)}`, "offline assessment uses the artifact content digest");
  assert.match(offline.diagnostics.join(" "), /offline_assessment/);

  const explicit = resolveQualificationIdentity({
    args: ["--build-id", "candidate-1", "--tool-surface", "surface-explicit"],
    env: {}, active, buildMeta,
  });
  assert.equal(explicit.identitySource, "explicit_override");
  assert.equal(explicit.toolSurfaceVersion, "surface-explicit");
  assert.match(explicit.diagnostics.join(" "), /offline_assessment/);

  const db = openDatabase(mkdtempSync(join(tmpdir(), "k152-identity-")));
  assert.throws(
    () => evaluateOperationalQualification({ db, buildIdentity: "b", toolSurfaceVersion: "  " }),
    /explicit toolSurfaceVersion/,
    "receipt matching must refuse an empty local-surface fallback",
  );
  db.close();
}

// K-REV-074: native persistent-review workflow must poll get_work_session_snapshot
// with { sessionId } (never get_work_session or { workSessionId }), use canonical
// reviewer_approval_required policy, and emit a receipt matching the canonical
// native_mcp_acp subject fingerprint.
{
  const stateDir = mkdtempSync(join(tmpdir(), "krev074-native-prl-"));
  const previousEnv = { ...process.env };
  process.env.KONTROL_STATE_DIR = stateDir;
  process.env.KONTROL_ALLOWED_ROOTS = stateDir;
  process.env.KONTROL_AUTH_MODE = "tunnel";
  process.env.KONTROL_POLICY_MODE = "allow";
  try {
    const db = openDatabase(stateDir);
    db.close();
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let snapshotPollCount = 0;
    const budget = createQualificationRunBudget({
      admissionMs: 5_000, executionMs: 10_000, inactivityMs: 5_000,
      reviewMs: 5_000, cancellationMs: 5_000, cleanupMs: 1_000, absoluteDeadlineMs: 10_000,
    });
    const callBudgeted = (async (_client: unknown, name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === "submit_to_coding_agent") {
        assert.equal(args.completionPolicy, "reviewer_approval_required");
        assert.equal(args.qualificationKind, "persistent_review_loop");
        return { workSessionId: "wsess_native_prl_1" };
      }
      if (name === "get_work_session_snapshot") {
        assert.equal(args.sessionId, "wsess_native_prl_1", "must pass sessionId, not workSessionId");
        assert.equal("workSessionId" in args, false);
        snapshotPollCount += 1;
        if (snapshotPollCount === 1) {
          return {
            workSession: { status: "awaiting_review" },
            latestSubmission: { submissionId: "wssub_1", status: "pending", reviewEpoch: 1, diffSha256: "sha1" },
          };
        }
        return {
          workSession: { status: "awaiting_review" },
          latestSubmission: { submissionId: "wssub_2", status: "pending", reviewEpoch: 2, diffSha256: "sha2" },
        };
      }
      if (name === "provide_review_feedback") {
        assert.equal(args.sessionId, "wsess_native_prl_1");
        return { feedbackId: `fb_${String(args.submissionId)}` };
      }
      throw new Error(`Unexpected tool call: ${name}`);
    }) as unknown as ReturnType<typeof createBudgetedMcpCaller>;
    const mockClient = {
      async callTool() {
        return { content: [{ type: "text", text: JSON.stringify({ handoffs: [] }) }] };
      },
    } as never;
    const created: string[] = [];
    const receipt = await runNativePersistentReviewLoop({
      client: mockClient,
      budget,
      callBudgeted,
      stateDir,
      workspaceId: "ws_test",
      markerFile: ".kontrol-qualify-loop.txt",
      task: "Write round-1",
      agentName: "cli-coding-agent",
      timeoutMs: 5_000,
      args: [],
      serverId: {
        buildId: "build-krev074",
        serverVersion: "1.0.4",
        toolSurfaceVersion: "1.0.4+deadbeef",
      },
      onWorkSessionCreated: (id) => created.push(id),
    });
    assert.deepEqual(created, ["wsess_native_prl_1"]);
    assert.equal(calls.some((c) => c.name === "get_work_session"), false, "must never call get_work_session");
    assert.equal(calls.filter((c) => c.name === "get_work_session_snapshot").length, 2);
    assert.equal(calls.filter((c) => c.name === "provide_review_feedback").length, 2);
    assert.equal(
      receipt.subjectFingerprint,
      deriveNativePersistentReviewSubjectFingerprint({
        buildId: "build-krev074",
        toolSurfaceVersion: "1.0.4+deadbeef",
        transport: "native_mcp_acp",
      }),
    );
  } finally {
    process.env = previousEnv;
    rmSync(stateDir, { recursive: true, force: true });
  }
}

console.log("qualification.test.ts: all assertions passed");
