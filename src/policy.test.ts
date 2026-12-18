import assert from "node:assert/strict";
import { brandWorkSessionId, brandWorkspaceId } from "./branded.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { openDatabase, databasePath } from "./db/client.js";
import { createPolicyEngine, parseMode, loadPolicyConfig } from "./policy.js";
import { createSqliteGrantStore } from "./policy-grants.js";
import { createEventStore } from "./event-log.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { createPolicyEnforcer } from "./policy-enforcement.js";
import { createApprovalRequestManager } from "./approval-requests.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-policy-test-"));
const db = openDatabase(root);
const eventStore = createEventStore(db);
const workSessions = createWorkSessionManager(db);
const grantStore = createSqliteGrantStore(db);
const approvalRequests = createApprovalRequestManager(db);

const WS = "ws-test";
const WS_ID = brandWorkspaceId(WS);

function seedWorkspace(dir: string, id: string): void {
  const sqlite = new Database(databasePath(dir));
  sqlite.pragma("foreign_keys = OFF");
  sqlite.exec(
    `insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) ` +
    `values ('${id}', '/tmp', 'active', 'checkout', 'false', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')`,
  );
  sqlite.close();
}

// ── Test 1: parseMode / loadPolicyConfig ──

assert.equal(parseMode("allow"), "allow");
assert.equal(parseMode("deny"), "deny");
assert.equal(parseMode("ask"), "ask");
assert.equal(parseMode("ALLOW"), "allow");
assert.equal(parseMode("Ask"), "ask");
assert.equal(parseMode("invalid"), undefined);
assert.equal(parseMode(undefined), undefined);

const baseEnv = {
  KONTROL_CONFIG_DIR: root,
  KONTROL_ALLOWED_ROOTS: process.cwd(),
  KONTROL_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
};

assert.throws(
  () => loadPolicyConfig({ ...baseEnv, KONTROL_POLICY_MODE: "asks" }),
  /KONTROL_POLICY_MODE must be one of allow\|deny\|ask/,
);
assert.throws(
  () => loadPolicyConfig({ ...baseEnv, KONTROL_POLICY_TOOL_WRITE: "asks" }),
  /must be exactly one of allow\|ask\|deny/,
  "invalid tool mode fails closed",
);
assert.throws(
  () => loadPolicyConfig({ ...baseEnv, KONTROL_POLICY_TOOL_BSAH: "allow" }),
  /Unknown policy tool.*KONTROL_POLICY_TOOL_BSAH/,
  "unknown tool names fail closed",
);
assert.throws(
  () => loadPolicyConfig({ ...baseEnv, KONTROL_POLICY_TOOL_BASH: "ALLOW" }),
  /must be exactly one of allow\|ask\|deny/,
  "per-tool modes are case-sensitive",
);
assert.equal(loadPolicyConfig({ ...baseEnv, KONTROL_POLICY_TOOL_EXEC_COMMAND: "deny" }).toolRules.bash, "deny");
assert.equal(loadPolicyConfig({ ...baseEnv, KONTROL_POLICY_TOOL_KONTROL_SHELL: "ask" }).toolRules.bash, "ask");
assert.throws(
  () => loadPolicyConfig({ ...baseEnv, KONTROL_POLICY_FOO: "allow" }),
  /Unknown policy configuration key/,
  "unknown policy keys fail closed",
);

const cfg = loadPolicyConfig(baseEnv);
assert.equal(cfg.defaultMode, "allow");

// Secure-by-default baseline: a zero-policy environment must NOT silently
// grant arbitrary shell/write authority — mutating tools gate behind `ask`
// while read-only inspection stays frictionless.
const zeroPolicy = loadPolicyConfig(baseEnv);
assert.equal(zeroPolicy.toolRules.bash, "ask", "bash must default to ask");
assert.equal(zeroPolicy.toolRules.write, "ask", "write must default to ask");
assert.equal(zeroPolicy.toolRules.edit, "ask", "edit must default to ask");
assert.equal(zeroPolicy.toolRules.apply_patch, "ask", "apply_patch must default to ask");
const zeroEngine = createPolicyEngine(zeroPolicy);
assert.equal(zeroEngine.evaluate("bash", undefined, "ws").mode, "ask", "zero-policy bash evaluates to ask");
assert.equal(zeroEngine.evaluate("exec_command", undefined, "ws").mode, "ask", "exec_command alias gates as bash -> ask");
assert.equal(zeroEngine.evaluate("kontrol-shell", undefined, "ws").mode, "ask", "kontrol-shell alias gates as bash -> ask");
assert.equal(zeroEngine.evaluate("write", "/tmp/x", "ws").mode, "ask", "zero-policy write evaluates to ask");
assert.equal(zeroEngine.evaluate("read", "/tmp/x", "ws").mode, "allow", "read stays frictionless under the baseline");
assert.equal(zeroEngine.evaluate("grep", undefined, "ws").mode, "allow", "grep stays frictionless under the baseline");

// Explicit per-tool rules win over the baseline.
const explicitBash = loadPolicyConfig({ ...baseEnv, KONTROL_POLICY_TOOL_BASH: "allow" });
assert.equal(explicitBash.toolRules.bash, "allow", "operator may explicitly promote bash");

// Explicit global mode overrides the baseline entirely (operator decision).
const explicitGlobal = loadPolicyConfig({ ...baseEnv, KONTROL_POLICY_MODE: "allow" });
assert.deepEqual(explicitGlobal.toolRules, {}, "explicit global allow suppresses the baseline");

// Path rules via JSON
const envWithPathRules = {
  ...baseEnv,
  KONTROL_POLICY_PATH_RULES: JSON.stringify([
    { pattern: "/etc/ssh/**", mode: "deny" },
    { pattern: "**/.env", mode: "ask" },
  ]),
};
const cfg2 = loadPolicyConfig(envWithPathRules);
assert.equal(cfg2.pathRules.length, 2);
assert.equal(cfg2.pathRules[0].pattern, "/etc/ssh/**");
assert.equal(cfg2.pathRules[0].mode, "deny");
assert.equal(cfg2.pathRules[1].mode, "ask");

assert.throws(
  () => loadPolicyConfig({ ...baseEnv, KONTROL_POLICY_PATH_RULES: "not json" }),
  /KONTROL_POLICY_PATH_RULES is not valid JSON/,
);
assert.throws(
  () => loadPolicyConfig({ ...baseEnv, KONTROL_POLICY_PATH_RULES: "[{}]" }),
  /each entry needs a "pattern" and a valid "mode"/,
);

// ── Test 2: evaluate returns canonical approval keys ──

const policy = createPolicyEngine(
  { defaultMode: "ask", toolRules: { write: "ask" }, pathRules: [{ pattern: "src/**", mode: "ask" }] },
  grantStore,
);

const d1 = policy.evaluate("write", "src/server.ts", WS);
assert.equal(d1.mode, "ask");
assert.equal(d1.approvalKey, "path:src/**");
assert.equal(d1.source, "path");

const d2 = policy.evaluate("write", "other/file.ts", WS);
assert.equal(d2.mode, "ask");
assert.equal(d2.approvalKey, "tool:write");
assert.equal(d2.source, "tool");

// Path rules match both canonical spellings and the most-specific rule wins,
// regardless of declaration order.
const specificPolicy = createPolicyEngine({
  defaultMode: "allow",
  toolRules: {},
  pathRules: [
    { pattern: "src/**", mode: "deny" },
    { pattern: "src/private/**", mode: "allow" },
  ],
});
const specificDecision = specificPolicy.evaluate("write", {
  relativePath: "src/private/credentials.ts",
  absolutePath: "/workspace/src/private/credentials.ts",
}, WS);
assert.equal(specificDecision.mode, "allow");
assert.equal(specificDecision.approvalKey, "path:src/private/**");

const policyDefault = createPolicyEngine({ defaultMode: "ask", toolRules: {}, pathRules: [] });
const d3 = policyDefault.evaluate("write", "unmatched.ts", WS);
assert.equal(d3.mode, "ask");
assert.equal(d3.approvalKey, "default:write");
assert.equal(d3.source, "default");

// ── Test 3b: policy asks survive a manager/engine restart ──

const durablePolicy = createPolicyEngine(
  { defaultMode: "ask", toolRules: { write: "ask" }, pathRules: [] },
  undefined,
  approvalRequests,
);
durablePolicy.addPending({
  id: "pol_durable_restart",
  principalId: "principal-durable",
  workspaceId: WS_ID,
  workSessionId: brandWorkSessionId("wsess-durable"),
  tool: "write",
  path: "durable.txt",
  requestedAt: new Date().toISOString(),
});
const approvalManagerAfterRestart = createApprovalRequestManager(db);
const restartedPolicy = createPolicyEngine(
  { defaultMode: "ask", toolRules: { write: "ask" }, pathRules: [] },
  undefined,
  approvalManagerAfterRestart,
);
assert.equal(restartedPolicy.getPendingApprovals(WS)[0]?.id, "pol_durable_restart");
assert.ok(
  approvalManagerAfterRestart.get("pol_durable_restart")?.options.some((option) => option.id === "approve_workspace"),
  "policy approval cards must offer durable workspace approval",
);
restartedPolicy.resolvePending("pol_durable_restart", "approved", "test restart recovery");
assert.equal(approvalManagerAfterRestart.get("pol_durable_restart")?.status, "approved");

// ── Test 3: isApproved uses canonical keys ──

policy.recordApproval("principal-1", "path:src/**", "work_session", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-1") });
const approved = policy.isApproved("principal-1", "path:src/**", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-1") });
assert.equal(approved, true, "same principal+scope+key is approved");

const approved2 = policy.isApproved("principal-1", "path:src/**", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-2") });
assert.equal(approved2, false, "work_session approval does not leak to another work session");

// ── Test 4: scopes are isolated ──

policy.recordApproval("principal-2", "tool:write", "work_session", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-A") });
assert.equal(policy.isApproved("principal-2", "tool:write", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-B") }), false);
policy.recordApproval("principal-2", "tool:write", "workspace", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-C") });
assert.equal(policy.isApproved("principal-2", "tool:write", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-D") }), true);

// ── P1.12: workspace grants are strictly scoped to one workspace ──
// A workspace grant in WS must NOT cross over into a different workspace,
// even for the same principal and same approval key. The P1.10 durable
// workspace grant is intentionally narrow; if this ever regressed, a
// reviewer granting trust in workspace A would silently unlock privileged
// operations in workspace B.
policy.recordApproval("principal-boundary", "tool:write", "workspace", {
  workspaceId: WS_ID,
  workSessionId: brandWorkSessionId("wsess-boundary-A"),
});
assert.equal(policy.isApproved("principal-boundary", "tool:write", {
  workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-boundary-A"),
}), true, "workspace grant applies inside its own workspace");
assert.equal(policy.isApproved("principal-boundary", "tool:write", {
  workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-boundary-B"),
}), true, "workspace grant covers any work session within the workspace");
assert.equal(policy.isApproved("principal-boundary", "tool:write", {
  workspaceId: brandWorkspaceId(`${WS}-other`), workSessionId: brandWorkSessionId("wsess-boundary-A"),
}), false, "workspace grant does NOT cross into a different workspace");
assert.equal(policy.isApproved("principal-boundary", "tool:write", {
  workspaceId: brandWorkspaceId("ws-arbitrary"), workSessionId: brandWorkSessionId("wsess-boundary-A"),
}), false, "workspace grant does NOT cross into an unrelated workspace");

// Composite cache identities use structured tuples, so delimiter characters
// in principal, workspace, or approval-key values cannot alias another grant.
const delimiterWorkspace = brandWorkspaceId("ws|delimiter");
policy.recordApproval("principal|delimiter", "tool|write", "workspace", { workspaceId: delimiterWorkspace });
assert.equal(policy.isApproved("principal|delimiter", "tool|write", { workspaceId: delimiterWorkspace }), true);
policy.revokeScope("workspace", "ws|delimiter");
assert.equal(policy.isApproved("principal|delimiter", "tool|write", { workspaceId: delimiterWorkspace }), false);

const grantLookupPlan = db.sqlite.prepare(`
  explain query plan
  select id from policy_approval_grants
   where principal_id = ? and scope = ? and scope_id = ? and approval_key = ?
     and revoked_at is null and (expires_at is null or expires_at > ?)
   limit 1
`).all("principal-1", "work_session", "wsess-1", "path:src/**", new Date().toISOString()) as Array<{ detail: string }>;
assert.ok(grantLookupPlan.some((step) => step.detail.includes("policy_approval_grants_principal_idx")),
  "exact effective-grant checks use the composite identity index");

const boundaryGrant = grantStore.listEffective().find((g) => g.principalId === "principal-boundary");
assert.ok(boundaryGrant);
assert.equal(boundaryGrant.scope, "workspace");
assert.equal(boundaryGrant.scopeId, WS, "grant scopeId is the granting workspace");

// Work-session grants require an actual session and can be revoked without
// restarting the policy engine. IDs are intentionally opaque so re-approval
// after revocation cannot collide with a historical row.
policy.recordApproval("principal-revoke", "tool:write", "work_session", { workspaceId: WS_ID });
assert.equal(policy.isApproved("principal-revoke", "tool:write", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("missing") }), false);
policy.recordApproval("principal-revoke", "tool:write", "work_session", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-revoke") });
const firstGrant = grantStore.listEffective().find((g) => g.principalId === "principal-revoke");
assert.ok(firstGrant);
policy.revokeScope("work_session", "wsess-revoke");
assert.equal(policy.isApproved("principal-revoke", "tool:write", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-revoke") }), false);
policy.recordApproval("principal-revoke", "tool:write", "work_session", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-revoke") });
const secondGrant = grantStore.listEffective().find((g) => g.principalId === "principal-revoke");
assert.ok(secondGrant);
assert.notEqual(firstGrant.id, secondGrant.id);

// ── Test 5: durable grant store survives restart ──

const grant = grantStore.listEffective().find(g => g.principalId === "principal-1" && g.approvalKey === "path:src/**");
assert.ok(grant, "grant is persisted to store");

const db2 = openDatabase(root);
const grantStore2 = createSqliteGrantStore(db2);
const policy2 = createPolicyEngine(
  { defaultMode: "ask", toolRules: { write: "ask" }, pathRules: [] },
  grantStore2,
);
assert.equal(policy2.isApproved("principal-1", "path:src/**", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-1") }), true);
db2.close();

// ── Exact-grant revocation: one id, siblings untouched ──

policy.recordApproval("principal-exact-a", "tool:exact-a", "work_session", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-exact") });
policy.recordApproval("principal-exact-b", "tool:exact-b", "work_session", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-exact") });
policy.recordApproval("principal-exact-w", "tool:exact-w", "workspace", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-exact") });
const grantA = grantStore.listEffective().find((g) => g.principalId === "principal-exact-a" && g.scope === "work_session");
const grantB = grantStore.listEffective().find((g) => g.principalId === "principal-exact-b" && g.scope === "work_session");
const grantW = grantStore.listEffective().find((g) => g.principalId === "principal-exact-w" && g.scope === "workspace");
assert.ok(grantA && grantB && grantW);

policy.revokeGrant(grantA.id);
assert.equal(grantStore.listEffective().some((g) => g.id === grantA.id), false, "exact revoke removes the targeted grant");
assert.ok(grantStore.listEffective().some((g) => g.id === grantB.id), "exact revoke leaves a sibling work-session grant");
assert.ok(grantStore.listEffective().some((g) => g.id === grantW.id), "exact revoke leaves a workspace grant");

// Workspace-scoped grant hydration must not depend on the bounded UI session
// page: the server projection includes old sessions, excludes other
// workspaces, and keyset-paginates the effective result.
const grantWorkspaceA = "workspace-grants-a";
const grantWorkspaceB = "workspace-grants-b";
seedWorkspace(root, grantWorkspaceA);
seedWorkspace(root, grantWorkspaceB);
const insertGrantTestSession = db.sqlite.prepare(`
  insert into work_sessions (id, workspace_session_id, submitted_by, created_at, updated_at)
  values (?, ?, ?, ?, ?)
`);
insertGrantTestSession.run("old-grant-session", grantWorkspaceA, "fixture", "2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z");
insertGrantTestSession.run("other-grant-session", grantWorkspaceB, "fixture", "2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z");
const insertWorkspaceTestGrant = (input: {
  id: string;
  scope: "workspace" | "work_session";
  scopeId: string;
  expiresAt?: string;
}) => grantStore.insert({
  id: input.id,
  principalId: `principal-${input.id}`,
  scope: input.scope,
  scopeId: input.scopeId,
  approvalKey: "tool:write",
  createdAt: "2020-01-01T00:00:00.000Z",
  ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
});
insertWorkspaceTestGrant({ id: "a-workspace-grant", scope: "workspace", scopeId: grantWorkspaceA });
insertWorkspaceTestGrant({ id: "b-old-session-grant", scope: "work_session", scopeId: "old-grant-session" });
insertWorkspaceTestGrant({ id: "c-other-session-grant", scope: "work_session", scopeId: "other-grant-session" });
insertWorkspaceTestGrant({ id: "d-expired-grant", scope: "workspace", scopeId: grantWorkspaceA, expiresAt: "2000-01-01T00:00:00.000Z" });
const grantPageOne = policy.listGrantsForWorkspace(grantWorkspaceA, undefined, 1);
assert.deepEqual(grantPageOne.grants.map((item) => item.id), ["a-workspace-grant"]);
assert.equal(grantPageOne.nextCursor, "a-workspace-grant", "a full grant page returns a stable ID cursor");
const grantPageTwo = policy.listGrantsForWorkspace(grantWorkspaceA, grantPageOne.nextCursor, 1);
assert.deepEqual(grantPageTwo.grants.map((item) => item.id), ["b-old-session-grant"],
  "workspace projection includes an older session absent from the active UI session page");
assert.equal(grantPageTwo.nextCursor, undefined);
assert.equal(policy.listGrantsForWorkspace(grantWorkspaceB).grants.some((item) => item.id === "b-old-session-grant"), false,
  "work-session grants do not cross workspace boundaries");
assert.equal(policy.listGrantsForWorkspace(grantWorkspaceA).grants.some((item) => item.id === "d-expired-grant"), false,
  "workspace projection excludes expired authority");
assert.equal(
  policy.isApproved("principal-exact-a", "tool:exact-a", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-exact") }),
  false,
  "the revoked approval key no longer approves (in-memory twin evicted)",
);
assert.equal(
  policy.isApproved("principal-exact-b", "tool:exact-b", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-exact") }),
  true,
  "sibling work-session grant still approves",
);
assert.equal(
  policy.isApproved("principal-exact-w", "tool:exact-w", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-exact") }),
  true,
  "workspace grant still approves",
);

// Revoking an unknown id is a no-op, never an error.
policy.revokeGrant("grant-does-not-exist");
assert.ok(grantStore.listEffective().some((g) => g.id === grantB.id), "unknown-id revoke touches nothing");

// ── Test 6: approve_once does not cache ──

const policy3 = createPolicyEngine({ defaultMode: "ask", toolRules: {}, pathRules: [] });
assert.equal(policy3.isApproved("p", "tool:read", { workspaceId: WS_ID }), false);
policy3.recordApproval("p", "tool:read", "once", { workspaceId: WS_ID });
assert.equal(policy3.isApproved("p", "tool:read", { workspaceId: WS_ID }), false);

// ── Test 7: policy enforcer integration ──

const enforcerPolicy = createPolicyEngine({ defaultMode: "ask", toolRules: { write: "ask" }, pathRules: [] }, grantStore);
const enforcer = createPolicyEnforcer(enforcerPolicy, eventStore, { timeoutMs: 100 });

// First call: no approval -> blocks (timeout)
const r1 = await enforcer.enforce({
  principalId: "test-principal",
  principalRole: "worker",
  workspaceId: WS_ID,
  workSessionId: brandWorkSessionId("wsess-1"),
  runId: "run-1",
  tool: "write",
  path: "x.txt",
});
assert.equal(r1.allowed, false);
assert.equal(r1.decision.mode, "ask");

// Manually record the approval on the policy engine (simulating reviewer decision)
enforcerPolicy.recordApproval("test-principal", r1.decision.approvalKey!, "work_session", { workspaceId: WS_ID, workSessionId: brandWorkSessionId("wsess-1") });

// Second call: should be allowed now
const r2 = await enforcer.enforce({
  principalId: "test-principal",
  principalRole: "worker",
  workspaceId: WS_ID,
  workSessionId: brandWorkSessionId("wsess-1"),
  runId: "run-1",
  tool: "write",
  path: "x.txt",
});
assert.equal(r2.allowed, true);

// Blocking policy approval must not silently fall back to the old five-minute
// request lifetime. The server may supply a deployment-specific backstop, but
// the library default is deliberately long-lived and caller disconnects are a
// separate cancellation path.
const longWaitPolicy = createPolicyEngine({ defaultMode: "ask", toolRules: {}, pathRules: [] });
const longWaitEnforcer = createPolicyEnforcer(longWaitPolicy, eventStore);
const originalLongWait = eventStore.waitForMatchingEventAfter;
let observedDefaultTimeout = 0;
(eventStore as any).waitForMatchingEventAfter = async (...args: any[]) => {
  observedDefaultTimeout = args[3];
  return null;
};
try {
  await longWaitEnforcer.enforce({
    principalId: "long-lived-principal",
    principalRole: "client",
    workspaceId: WS_ID,
    tool: "write",
    path: "long-lived.txt",
  });
} finally {
  (eventStore as any).waitForMatchingEventAfter = originalLongWait;
}
assert.ok(observedDefaultTimeout > 5 * 60_000, "default approval wait must exceed five minutes");

// A disconnected originating request cancels only its own parked approval.
// P0.3: the durable approval row is RETAINED (only the live waiter is
// detached) so a reconnecting invocation with the same row key can still
// attach to it.
const cancellationPolicy = createPolicyEngine({ defaultMode: "ask", toolRules: {}, pathRules: [] });
const cancellationEnforcer = createPolicyEnforcer(cancellationPolicy, eventStore);
const cancellation = new AbortController();
const cancellationResult = cancellationEnforcer.enforce({
  principalId: "disconnecting-principal",
  principalRole: "client",
  workspaceId: WS_ID,
  tool: "write",
  path: "disconnecting.txt",
  mcpSessionId: "mcp-cancel-session",
  mcpRequestId: "mcp-cancel-request-1",
  signal: cancellation.signal,
});
await new Promise((resolve) => setTimeout(resolve, 0));
cancellation.abort();
const cancelled = await cancellationResult;
assert.equal(cancelled.allowed, false);
assert.equal(cancelled.outcome, "caller_gone");
const cancellationRow = cancellationPolicy.getPendingApprovals()[0];
assert.ok(cancellationRow, "durable approval row survives caller_gone");
assert.equal(cancellationPolicy.countLiveWaiters(cancellationRow.id), 0, "live waiter is detached even though durable row survives");

// ── Test 8: identical concurrent invocations remain independently approved ──

const duplicatePolicy = createPolicyEngine({ defaultMode: "ask", toolRules: { write: "ask" }, pathRules: [] });
const duplicateEnforcer = createPolicyEnforcer(duplicatePolicy, eventStore, { timeoutMs: 1_000 });
const duplicateInvocation = {
  principalId: "reconnecting-client",
  principalRole: "client" as const,
  workspaceId: WS_ID,
  tool: "write",
  path: "same-file.txt",
  command: undefined,
};
const firstReplay = duplicateEnforcer.enforce(duplicateInvocation);
const secondReplay = duplicateEnforcer.enforce(duplicateInvocation);
await new Promise((resolve) => setTimeout(resolve, 0));
const pendingReplays = duplicatePolicy.getPendingApprovals();
assert.equal(pendingReplays.length, 2, "approve-once must not merge separate identical invocations");
for (const pending of pendingReplays) {
  eventStore.appendEvent({
    type: "policy.approval.provided",
    sessionId: WS,
    payload: { approvalId: pending.id, decision: "approve", scope: "once" },
  });
}
assert.deepEqual((await Promise.all([firstReplay, secondReplay])).map((result) => result.allowed), [true, true]);

// ── Test 8b: same live MCP request retrying re-attaches to the durable row ──

const reattachPolicy = createPolicyEngine({ defaultMode: "ask", toolRules: { write: "ask" }, pathRules: [] });
const reattachEnforcer = createPolicyEnforcer(reattachPolicy, eventStore, { timeoutMs: 1_000 });
const reattachInvocation = {
  principalId: "reconnecting-client",
  principalRole: "client" as const,
  workspaceId: WS_ID,
  tool: "write",
  path: "same-file.txt",
  mcpSessionId: "mcp-reattach-session",
  mcpRequestId: "mcp-reattach-request-1",
  approvalCorrelationId: "trusted-conversation-reattach",
};
const firstAttempt = reattachEnforcer.enforce(reattachInvocation);
await new Promise((resolve) => setTimeout(resolve, 0));
const firstRow = reattachPolicy.getPendingApprovals()[0];
assert.ok(firstRow, "first attempt created a durable approval row");
assert.equal(reattachPolicy.countLiveWaiters(firstRow.id), 1, "first attempt attached a live waiter");

// The MCP caller died; only the LIVE waiter detached, the durable row stays.
reattachPolicy.detachLiveWaiter(firstRow.id, "mcp-reattach-request-1");
assert.equal(reattachPolicy.countLiveWaiters(firstRow.id), 0, "detach removes the live waiter but preserves the durable row");
assert.equal(reattachPolicy.getPendingApprovals().length, 1, "durable row survives the dead live waiter");

// A reconnecting invocation with the same durable operation fingerprint reuses
// the durable row even when transient MCP IDs change.
const retryInvocation = {
  ...reattachInvocation,
  mcpSessionId: "mcp-reattach-session-2",
  mcpRequestId: "mcp-reattach-request-2",
};
const secondAttempt = reattachEnforcer.enforce(retryInvocation);
await new Promise((resolve) => setTimeout(resolve, 0));
const allPending = reattachPolicy.getPendingApprovals();
assert.equal(allPending.length, 1, "retry reattaches to the same durable row, no duplicate");
const reusedRow = allPending[0];
assert.equal(reusedRow.id, firstRow.id, "durable approvalId is reused for the reconnecting live invocation");
assert.equal(reattachPolicy.countLiveWaiters(reusedRow.id), 1, "retry attached a fresh live waiter to the existing row");

// Reviewer decides once. The disconnected original waiter remains cancelled;
// only the reattached live invocation observes the durable resolution.
eventStore.appendEvent({
  type: "policy.approval.provided",
  sessionId: WS,
  payload: { approvalId: reusedRow.id, decision: "approve", scope: "workspace" },
});
const reattachResults = await Promise.all([firstAttempt, secondAttempt]);
assert.equal(reattachResults[0]?.outcome, "caller_gone", "dead original waiter remains cancelled");
assert.equal(reattachResults[1]?.allowed, true, "single reviewer decision resolves the live retry");
assert.equal(reattachPolicy.getPendingApprovals().length, 0, "durable row cleared after the resolution");

// Without a trusted upstream identity, a new MCP transport is a different
// operation even when its payload is byte-for-byte identical. Generic
// clientInfo name/version must never merge unrelated conversations.
const isolatedPolicy = createPolicyEngine({ defaultMode: "ask", toolRules: { write: "ask" }, pathRules: [] });
const isolatedEnforcer = createPolicyEnforcer(isolatedPolicy, eventStore, { timeoutMs: 1_000 });
const isolatedOne = isolatedEnforcer.enforce({
  principalId: "isolated-client", principalRole: "client", workspaceId: WS_ID,
  tool: "write", path: "isolated.txt", mcpSessionId: "isolated-session-a", mcpRequestId: "isolated-request-a",
});
const isolatedTwo = isolatedEnforcer.enforce({
  principalId: "isolated-client", principalRole: "client", workspaceId: WS_ID,
  tool: "write", path: "isolated.txt", mcpSessionId: "isolated-session-b", mcpRequestId: "isolated-request-b",
});
await new Promise((resolve) => setTimeout(resolve, 0));
const isolatedPending = isolatedPolicy.getPendingApprovals();
assert.equal(isolatedPending.length, 2, "untrusted cross-session retries remain isolated");
for (const pending of isolatedPending) {
  eventStore.appendEvent({ type: "policy.approval.provided", sessionId: WS, payload: { approvalId: pending.id, decision: "approve", scope: "once" } });
}
assert.deepEqual((await Promise.all([isolatedOne, isolatedTwo])).map((result) => result.allowed), [true, true]);

// ── P1.10: authoritative session approval options are carried in the event payload ──
// Rehydrating clients (e.g. via list_pending_approvals) must reconcile
// against the server-authored options, never invent their own. The
// policy.approval_requested event carries the canonical list.
{
  const eventOptionsPolicy = createPolicyEngine(
    { defaultMode: "ask", toolRules: { write: "ask" }, pathRules: [] },
    undefined,
    approvalRequests,
  );
  const eventOptionsEnforcer = createPolicyEnforcer(eventOptionsPolicy, eventStore, { timeoutMs: 200 });
  const observer = (event: { type: string; payload: { options?: unknown[] } }): void => {
    if (event.type !== "policy.approval_requested") return;
    observedOptions = event.payload.options as Array<{ id: string; effect: string; scope?: string }>;
  };
  const unsubscribe = eventStore.subscribe("wsess-event-options", observer);
  let observedOptions: Array<{ id: string; effect: string; scope?: string }> | undefined;
  try {
    const eventRequest = eventOptionsEnforcer.enforce({
      principalId: "event-options-principal",
      principalRole: "worker",
      workspaceId: WS_ID,
      workSessionId: brandWorkSessionId("wsess-event-options"),
      tool: "write",
      path: "event-options.txt",
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const row = eventOptionsPolicy.getPendingApprovals(WS).find((p) => p.workSessionId === "wsess-event-options");
    assert.ok(row, "policy approval row created");
    eventStore.appendEvent({
      type: "policy.approval.provided",
      sessionId: "wsess-event-options",
      payload: { approvalId: row.id, decision: "approve", scope: "once" },
    });
    await eventRequest;
    assert.ok(observedOptions, "policy.approval_requested was observed");
    const ids = observedOptions!.map((option) => option.id).sort();
    assert.deepEqual(ids, ["approve", "approve_session", "deny"],
      `session-bound event payload carries Approve Once / Approve Session / Deny: ${ids.join(",")}`);
    // Approve Session only appears when a work session is bound.
    const sessionOption = observedOptions!.find((option) => option.id === "approve_session");
    assert.ok(sessionOption, "approve_session present when workSessionId is bound");
    assert.equal(sessionOption?.scope, "work_session");
    assert.ok(!observedOptions!.some((option) => option.id === "approve_workspace"),
      "session-bound worker operations do not offer a workspace-wide grant");
  } finally {
    unsubscribe();
  }
}

// ── Test 9: approval emitted in the append/wait gap is not lost ──

const racePolicy = createPolicyEngine({ defaultMode: "ask", toolRules: { write: "ask" }, pathRules: [] });
const raceEnforcer = createPolicyEnforcer(racePolicy, eventStore, { timeoutMs: 250 });
const originalDurableWait = eventStore.waitForMatchingEventAfter;
let injectedRaceApproval = false;
(eventStore as any).waitForMatchingEventAfter = async (
  sessionId: string,
  afterSeq: number,
  predicate: (event: any) => boolean,
  timeoutMs: number,
) => {
  if (!injectedRaceApproval) {
    injectedRaceApproval = true;
    const request = racePolicy.getPendingApprovals("ws-race")[0];
    assert.ok(request);
    eventStore.appendEvent({
      type: "policy.approval.provided",
      sessionId,
      payload: { approvalId: request.id, decision: "approve", scope: "once" },
    });
  }
  return originalDurableWait(sessionId, afterSeq, predicate, timeoutMs);
};
try {
  const raceResult = await raceEnforcer.enforce({
    principalId: "race-principal",
    principalRole: "client",
    workspaceId: brandWorkspaceId("ws-race"),
    tool: "write",
    path: "race.txt",
  });
  assert.equal(raceResult.allowed, true, "durable reread catches an approval emitted before waiter setup");
  assert.equal(raceResult.outcome, "approved");
} finally {
  (eventStore as any).waitForMatchingEventAfter = originalDurableWait;
}

db.close();

// ── P0 #1 regression: shell aliases must produce IDENTICAL decisions ──
// default=allow + bash=deny: exec_command/kontrol-shell evaluate to bash.
{
  const denyBash = createPolicyEngine({ defaultMode: "allow", toolRules: { bash: "deny" }, pathRules: [] });
  for (const alias of ["bash", "exec_command", "kontrol-shell"]) {
    const decision = denyBash.evaluate(alias, undefined, WS);
    assert.equal(decision.mode, "deny", `alias ${alias} must be gated by the bash rule`);
    assert.equal(decision.approvalKey, "tool:bash", `alias ${alias} must use the canonical bash approval key`);
  }
  // default=allow + bash=ask: same canonical key so one approval covers all aliases.
  const askBash = createPolicyEngine({ defaultMode: "allow", toolRules: { bash: "ask" }, pathRules: [] });
  const viaBash = askBash.evaluate("bash", undefined, WS);
  const viaExec = askBash.evaluate("exec_command", undefined, WS);
  const viaShell = askBash.evaluate("kontrol-shell", undefined, WS);
  assert.equal(viaBash.mode, "ask");
  assert.equal(viaExec.mode, "ask", "exec_command inherits the bash ask rule");
  assert.equal(viaShell.mode, "ask", "kontrol-shell inherits the bash ask rule");
  assert.equal(viaBash.approvalKey, viaExec.approvalKey);
  assert.equal(viaBash.approvalKey, viaShell.approvalKey);
}

// ── P1.11: denial must NEVER be weakened into an approval ──
// If policy evaluates to deny, the enforcer must return allowed=false
// without consulting any approval state — even when the caller already
// holds a workspace grant for the same key. The new live-vs-durable
// separation must not silently promote a denied decision into an
// approval-worthy wait.
{
  const strictPolicy = createPolicyEngine({ defaultMode: "allow", toolRules: { bash: "deny" }, pathRules: [] });
  const strictEnforcer = createPolicyEnforcer(strictPolicy, eventStore, { timeoutMs: 100 });
  // Even with a pre-existing workspace grant, a freshly evaluated deny must
  // short-circuit before the wait path is even considered.
  strictPolicy.recordApproval("strict-principal", "tool:bash", "workspace", { workspaceId: WS_ID });
  const denial = await strictEnforcer.enforce({
    principalId: "strict-principal",
    principalRole: "client",
    workspaceId: WS_ID,
    tool: "bash",
  });
  assert.equal(denial.allowed, false, "denial never waits");
  assert.equal(denial.decision.mode, "deny", "decision.mode stays deny under the new live-vs-durable split");
  assert.equal(denial.outcome, undefined, "denial has no PolicyWaitOutcome (it never reached the wait)");

  // Path-rule deny is similarly immune to grants.
  const pathPolicy = createPolicyEngine(
    { defaultMode: "allow", toolRules: {}, pathRules: [{ pattern: "/etc/**", mode: "deny" }] },
  );
  const pathEnforcer = createPolicyEnforcer(pathPolicy, eventStore, { timeoutMs: 100 });
  const pathDenial = await pathEnforcer.enforce({
    principalId: "strict-principal",
    principalRole: "client",
    workspaceId: WS_ID,
    tool: "write",
    path: "/etc/shadow",
  });
  assert.equal(pathDenial.allowed, false);
  assert.equal(pathDenial.decision.mode, "deny");
}

// ── Explicit opaque operation-resume identity (audit P1) ──
// A direct MCP retry that echoes the approvalId from its approval_required
// card must consume the human's original decision even when the reconnect
// changed the conversation/session correlation. Content verification binds
// the token to the operation: a mismatching retry fingerprints as fresh.
{
  const resumeDb = openDatabase(mkdtempSync(join(tmpdir(), "kontrol-resume-")));
  const resumeApprovals = createApprovalRequestManager(resumeDb);
  const resumeEventDir = mkdtempSync(join(tmpdir(), "kontrol-resume-events-"));
  const resumeEventStore = createEventStore(resumeEventDir);
  const resumePolicy = createPolicyEngine(
    { defaultMode: "ask", toolRules: { bash: "ask" }, pathRules: [] },
    undefined,
    resumeApprovals,
  );
  const resumeEnforcer = createPolicyEnforcer(resumePolicy, resumeEventStore, { timeoutMs: 1_000 });

  const base = {
    principalId: "resume-principal",
    principalRole: "client" as const,
    workspaceId: WS_ID,
    tool: "bash",
    command: "printf resume-target",
    // Direct MCP surface: approval_required returns immediately with a
    // durable card; nothing parks a live waiter.
    blockingApproval: false as const,
  };

  // Step 1: initial call returns approval_required and a durable row.
  const r1 = await resumeEnforcer.enforce({ ...base, mcpSessionId: "transport-1", conversationId: "conv-1" });
  assert.equal(r1.allowed, false);
  assert.equal(r1.approvalRequired, true);
  const originalApprovalId = r1.approvalId!;
  assert.ok(originalApprovalId.startsWith("pol_"));

  // Step 2: reviewer approves once. The row resolves but stays consumable.
  resumePolicy.resolvePending(originalApprovalId, "approved", "reviewer decided", { scope: "once", optionId: "approve" });

  // Step 3: the host reconnects WITHOUT the conversation header and retries
  // with approvalResumeId + identical content. It must consume the original
  // decision instead of prompting again.
  const r2 = await resumeEnforcer.enforce({
    ...base,
    mcpSessionId: "transport-2",
    approvalResumeId: originalApprovalId,
  });
  assert.equal(r2.allowed, true, `resume with matching content must consume the original approval: ${JSON.stringify(r2)}`);
  assert.equal(r2.outcome, "approved");

  // Step 4: K-O28-006 — the one-shot approval is consumed — a third call with
  // the consumed approvalResumeId returns explicit approval_already_consumed
  // and does NOT create a new approval request.
  const r3 = await resumeEnforcer.enforce({
    ...base,
    mcpSessionId: "transport-2",
    approvalResumeId: originalApprovalId,
  });
  assert.equal(r3.allowed, false, "one-shot approval must not be reusable across resumed retries");
  assert.equal(r3.approvalRequired, undefined, "consumed resume must not create a fresh approval request");
  assert.match(r3.decision.reason ?? "", /approval_already_consumed/);

  // Step 5: content verification — the SAME valid id presented with
  // different content is rejected without creating a new approval or leaking
  // foreign approval information.
  const tampered = await resumeEnforcer.enforce({
    ...base,
    command: "rm -rf /elsewhere",
    mcpSessionId: "transport-3",
    approvalResumeId: originalApprovalId,
  });
  assert.equal(tampered.allowed, false, "resume with different command must never adopt the original identity");
  assert.equal(tampered.approvalRequired, undefined, "tampered explicit resume must be rejected without creating a new approval");
  assert.match(tampered.decision.reason ?? "", /approval_resume_rejected/);

  // Step 6: a resumed operation with an unknown id is rejected cleanly without
  // creating a new approval request.
  const unknown = await resumeEnforcer.enforce({
    ...base,
    mcpSessionId: "transport-3",
    approvalResumeId: "pol_does-not-exist",
  });
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.approvalRequired, undefined);
  assert.match(unknown.decision.reason ?? "", /approval_resume_rejected/);

  // Step 7: a PENDING row is resumable pre-approval — a reconnecting host
  // reattaches to the original card instead of creating a duplicate.
  const pendingFirst = await resumeEnforcer.enforce({ ...base, command: "printf resume-second", mcpSessionId: "transport-4" });
  assert.equal(pendingFirst.approvalRequired, true);
  const pendingResume = await resumeEnforcer.enforce({
    ...base,
    command: "printf resume-second",
    mcpSessionId: "transport-5",
    approvalResumeId: pendingFirst.approvalId!,
  });
  assert.equal(pendingResume.approvalRequired, true);
  assert.equal(pendingResume.approvalId, pendingFirst.approvalId, "pending resume reattaches to the SAME durable card");

  // An expired durable approval is no longer a pending card, even if this
  // PolicyEngine still has the pre-expiry request in its in-memory map.
  const expiring = await resumeEnforcer.enforce({
    ...base,
    command: "printf expires-during-retry",
    mcpSessionId: "transport-expiring-first",
  });
  assert.equal(expiring.approvalRequired, true);
  const expiredAt = new Date(Date.now() - 1_000).toISOString();
  resumeDb.sqlite.prepare("update approval_requests set expires_at = ? where id = ?")
    .run(expiredAt, expiring.approvalId);
  for (let index = 0; index < 100; index += 1) {
    resumeApprovals.create({
      kind: "tool",
      workspaceSessionId: WS_ID,
      principalId: "expiry-backlog",
      title: `older-expired-${index}`,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
  }
  assert.equal(resumeApprovals.get(expiring.approvalId!)?.status, "expired",
    "the human TTL expires the exact approval even when a bounded expiry batch has an older backlog");
  const expiredRetry = await resumeEnforcer.enforce({
    ...base,
    command: "printf expires-during-retry",
    mcpSessionId: "transport-expiring-retry",
    approvalResumeId: expiring.approvalId,
  });
  assert.equal(expiredRetry.allowed, false, "an expired one-shot approval cannot authorize a retry");
  assert.equal(expiredRetry.approvalRequired, undefined, "K-O28-006: explicit expired resume must return approval_expired without creating a new approval");
  assert.match(expiredRetry.decision.reason ?? "", /approval_expired/);
  for (let index = 0; index < 100; index += 1) {
    resumeApprovals.create({
      kind: "tool",
      workspaceSessionId: WS_ID,
      principalId: "expiry-backlog-retry",
      title: `older-retry-expired-${index}`,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
  }
  const implicitExpiredRetry = await resumeEnforcer.enforce({
    ...base,
    command: "printf expires-during-retry",
    mcpSessionId: "transport-expiring-implicit-retry",
  });
  assert.equal(implicitExpiredRetry.allowed, false, "a retry without a resume token cannot consume expired authority");
  assert.equal(implicitExpiredRetry.approvalRequired, true, "expired retries still require human approval");
  assert.notEqual(implicitExpiredRetry.approvalId, expiredRetry.approvalId,
    "an expired row hidden behind a full bounded sweep cannot be reused");

  // Approval history retains only a redacted bounded preview; exact retry
  // identity comes from the operation and command digests, not stored text.
  const secret = `ghp_${"A".repeat(36)}`;
  const sensitiveCommand = `printf --api-key ${secret}\ncat <<'EOF'\nGITHUB_TOKEN=${secret}\nEOF`;
  const sensitive = await resumeEnforcer.enforce({
    ...base,
    command: sensitiveCommand,
    mcpSessionId: "transport-secret",
    blockingApproval: false,
  });
  assert.equal(sensitive.approvalRequired, true);
  const safeCard = resumePolicy.getPendingApprovals().find((request) => request.id === sensitive.approvalId);
  assert.ok(safeCard?.command);
  assert.equal(safeCard.command!.includes(secret), false, "pending approval projection must not expose the credential");
  assert.equal(safeCard.commandDigest, createHash("sha256").update(sensitiveCommand).digest("hex"));
  const persistedApproval = resumeDb.sqlite.prepare("select command, command_digest from approval_requests where id = ?")
    .get(sensitive.approvalId) as { command: string | null; command_digest: string | null };
  assert.equal(JSON.stringify(persistedApproval).includes(secret), false, "SQLite approval row must not retain the credential");
  assert.equal(persistedApproval.command_digest, createHash("sha256").update(sensitiveCommand).digest("hex"));
  const eventDb = new Database(databasePath(resumeEventDir));
  const eventRows = eventDb.prepare("select payload from event_log").all() as Array<{ payload: string }>;
  assert.equal(eventRows.some((row) => row.payload.includes(secret)), false, "durable approval events must redact the credential");
  eventDb.close();
  const sensitiveRetry = await resumeEnforcer.enforce({
    ...base,
    command: sensitiveCommand,
    mcpSessionId: "transport-secret-retry",
    approvalResumeId: sensitive.approvalId,
    blockingApproval: false,
  });
  assert.equal(sensitiveRetry.approvalId, sensitive.approvalId, "exact digest-bound retry reattaches to the same approval");
  resumeDb.close();
}

console.log("policy.test.ts: all assertions passed");
