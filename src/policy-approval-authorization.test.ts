import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db/client.js";
import { createEventStore } from "./event-log.js";
import { createApprovalRequestManager } from "./approval-requests.js";
import { createPolicyEngine, type ToolApprovalRequest } from "./policy.js";
import { createSqliteGrantStore } from "./policy-grants.js";
import { createWorkSessionManager } from "./work-sessions.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { registerPolicyTools } from "./policy-tools.js";
import { brandWorkspaceId, brandWorkSessionId } from "./branded.js";

// Final authorization regressions for the approval decision path, through the
// real MCP handler:
//   O1 a record lacking authoritative options must not honor a client-supplied
//      scope: the granted breadth is derived from the decision id alone
//      (spec item 4)
//   O2 an option is authoritative as a whole: its id, effect and scope must
//      cohere with the requested decision, or the decision is rejected
//      (spec item 4)
//   O3 an ordinary (work-session) approval may only be decided as a
//      work_session-scope approval when that session belongs to the
//      approval's own workspace (spec item 5)
function fakeServer(): {
  registerTool: (n: string, c: unknown, h: (a: any) => any) => undefined;
  handlers: Map<string, (a: any) => any>;
} {
  const handlers = new Map<string, (a: any) => any>();
  return {
    registerTool: (name, _cfg, handler) => {
      handlers.set(name, handler);
      return undefined;
    },
    handlers,
  };
}

const root = mkdtempSync(join(tmpdir(), "kontrol-approval-authz-"));
const database = openDatabase(root);
const workspaceStore = new SqliteWorkspaceStore(database);
const workspaceOne = workspaceStore.createSession({ id: "ws-authz-one", root: "/tmp/authz-one" });
const workspaceTwo = workspaceStore.createSession({ id: "ws-authz-two", root: "/tmp/authz-two" });
const eventStore = createEventStore(database);
const grantStore = createSqliteGrantStore(database);
const workSessions = createWorkSessionManager(database);
const approvalRequests = createApprovalRequestManager(database);
const policyEngine = createPolicyEngine({ defaultMode: "ask", toolRules: { bash: "ask" }, pathRules: [] }, grantStore, approvalRequests);

const OWNER = "v2:principal:principal-a|ctx:conv-a";
const PRINCIPAL = "principal-a";

const server = fakeServer();
registerPolicyTools(server as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
  eventStore,
  policyEngine,
  approvalRequests,
  workSessions,
  principalRole: "reviewer",
  principalId: "test-reviewer",
  connectionContext: {
    conversationId: "conv-a",
    mcpSessionId: "sess-authz",
    authenticatedPrincipalId: "principal-a",
    trustedOwnerContextId: OWNER,
  } as any,
});
const provide = (args: Record<string, unknown>) =>
  server.handlers.get("provide_policy_approval")!(args) as Promise<{ isError?: boolean; content?: Array<{ type: string; text: string }> }>;
const durableGrants = () => policyEngine.listGrants().filter((grant) => grant.scope === "workspace" || grant.scope === "work_session");

function pendingPolicyApproval(id: string, workspaceId: string, options?: ToolApprovalRequest["options"], workSessionId?: string): ToolApprovalRequest {
  return {
    id,
    principalId: PRINCIPAL,
    workspaceId: brandWorkspaceId(workspaceId),
    approvalKey: "bash",
    waiterKey: `operation:${id}`,
    origin: "direct_mcp",
    tool: "bash",
    ownerContextId: OWNER,
    workSessionId: workSessionId === undefined ? undefined : brandWorkSessionId(workSessionId),
    requestedAt: new Date().toISOString(),
    options,
  };
}

// ── O1: a record lacking authoritative options must not honor client scope ──
// The client-controlled scope fallback let a once-authorized decision be
// widened into a workspace grant. The breadth now comes from the decision id
// alone, and historical records fail closed at "once".
{
  // The durable approval store always defaults options, so a record that
  // genuinely lacks them comes from the in-memory engine configuration.
  const legacyEngine = createPolicyEngine({ defaultMode: "ask", toolRules: { bash: "ask" }, pathRules: [] }, grantStore);
  const legacyServer = fakeServer();
  registerPolicyTools(legacyServer as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    eventStore,
    policyEngine: legacyEngine,
    workSessions,
    principalRole: "reviewer",
    principalId: "test-reviewer",
    connectionContext: {
      conversationId: "conv-a",
      mcpSessionId: "sess-authz-legacy",
      authenticatedPrincipalId: "principal-a",
      trustedOwnerContextId: OWNER,
    } as any,
  });
  legacyEngine.addPending(pendingPolicyApproval("approval-authz-legacy", workspaceOne.id, undefined));
  const broadened = await legacyServer.handlers.get("provide_policy_approval")!({
    approvalId: "approval-authz-legacy", decision: "approve", scope: "workspace",
  });
  assert.notEqual(broadened?.isError, true, JSON.stringify(broadened));
  const widenedGrants = grantStore.listEffective().filter((grant) => grant.principalId === PRINCIPAL);
  assert.equal(widenedGrants.length, 0,
    "a client-supplied scope must never widen a once decision into a durable workspace grant");
}

// ── O2: an option is authoritative as a whole (id + effect + scope) ──
{
  // An approving decision cannot ride an option the server declared as a deny.
  const denyShapedApprove = pendingPolicyApproval("approval-authz-effect", workspaceOne.id, [
    { id: "approve", label: "Approve Once", effect: "deny" },
    { id: "deny", label: "Deny", effect: "deny" },
  ]);
  policyEngine.addPending(denyShapedApprove);
  const contradiction = await provide({ approvalId: denyShapedApprove.id, decision: "approve" });
  assert.equal(contradiction?.isError, true, "an approving decision must be rejected on an option whose effect is deny");
  assert.ok(
    policyEngine.getPendingApprovals().some((row) => row.id === denyShapedApprove.id),
    "the rejected decision leaves the approval pending",
  );

  // A deny decision cannot ride an approve-effect option either.
  const approveShapedDeny = pendingPolicyApproval("approval-authz-effect-2", workspaceOne.id, [
    { id: "approve", label: "Approve Once", effect: "approve", scope: "once" },
    { id: "deny", label: "Deny", effect: "approve", scope: "once" },
  ]);
  policyEngine.addPending(approveShapedDeny);
  const denyContradiction = await provide({ approvalId: approveShapedDeny.id, decision: "deny" });
  assert.equal(denyContradiction?.isError, true, "a deny decision must be rejected on an option whose effect is approve");

  // A workspace-wide decision requires the option itself to be workspace-scoped.
  const narrowOption = pendingPolicyApproval("approval-authz-scope", workspaceOne.id, [
    { id: "approve_workspace", label: "Approve Workspace", effect: "approve", scope: "once" },
    { id: "deny", label: "Deny", effect: "deny" },
  ]);
  policyEngine.addPending(narrowOption);
  const scopeContradiction = await provide({ approvalId: narrowOption.id, decision: "approve_workspace" });
  assert.equal(scopeContradiction?.isError, true,
    "a workspace-wide decision must be rejected when the authoritative option is once-scoped");
  const coherent = pendingPolicyApproval("approval-authz-coherent", workspaceOne.id, [
    { id: "approve_workspace", label: "Approve Workspace", effect: "approve", scope: "workspace" },
    { id: "deny", label: "Deny", effect: "deny" },
  ]);
  policyEngine.addPending(coherent);
  const accepted = await provide({ approvalId: coherent.id, decision: "approve_workspace" });
  assert.notEqual(accepted?.isError, true, JSON.stringify(accepted));
  const coherentGrant = durableGrants().find((grant) => grant.scope === "workspace" && grant.principalId === PRINCIPAL);
  assert.ok(coherentGrant, "the coherent server-authorized workspace decision records a workspace grant");
}

// ── O3: ordinary-session workspace ownership validation ──
// A work-session-scoped approval is only decidable when that session belongs
// to the approval's own workspace; a cross-workspace session must fail closed.
{
  // A work session that belongs to the OTHER workspace.
  const foreignSession = workSessions.create({ workspaceSessionId: workspaceTwo.id, submittedBy: "authz-fixture" });
  const foreignApproval = pendingPolicyApproval("approval-authz-foreign-session", workspaceOne.id, [
    { id: "approve", label: "Approve Once", effect: "approve", scope: "once" },
    { id: "approve_session", label: "Approve Session", effect: "approve", scope: "work_session" },
    { id: "deny", label: "Deny", effect: "deny" },
  ], foreignSession.id);
  policyEngine.addPending(foreignApproval);
  const crossWorkspace = await provide({ approvalId: foreignApproval.id, decision: "approve_session" });
  assert.equal(crossWorkspace?.isError, true,
    "a work-session decision must be rejected when the session belongs to another workspace");
  assert.match(JSON.stringify(crossWorkspace?.content ?? ""), /workspace/i);

  // The same decision succeeds when the session belongs to the approval's own workspace.
  const ownSession = workSessions.create({ workspaceSessionId: workspaceOne.id, submittedBy: "authz-fixture" });
  const ownApproval = pendingPolicyApproval("approval-authz-own-session", workspaceOne.id, [
    { id: "approve_session", label: "Approve Session", effect: "approve", scope: "work_session" },
    { id: "deny", label: "Deny", effect: "deny" },
  ], ownSession.id);
  policyEngine.addPending(ownApproval);
  const sameWorkspace = await provide({ approvalId: ownApproval.id, decision: "approve_session" });
  assert.notEqual(sameWorkspace?.isError, true, JSON.stringify(sameWorkspace));
  const sessionGrant = durableGrants().find((grant) => grant.scope === "work_session" && grant.scopeId === ownSession.id);
  assert.ok(sessionGrant, "the work-session-scoped approval decision records the session grant");
}

approvalRequests.close();
workspaceStore.close();
database.close();
try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
console.log("policy-approval-authorization.test.ts: all assertions passed");
