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
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { deriveAgentSubjectFingerprint } from "../qualification/runtime-qualification.js";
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
console.log("qualification.test.ts: all assertions passed");
