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
import { brandWorkspaceId } from "./branded.js";

// Phase A/B/C failing-first coverage for the workspace approval center data
// contracts: explicit workspace context from open_approval_center, a usable
// multi-workspace chooser projection, stale/expired approvals never being
// actionable, and server-authorized decisions only.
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

const root = mkdtempSync(join(tmpdir(), "kontrol-approval-center-"));
const database = openDatabase(root);
const workspaceStore = new SqliteWorkspaceStore(database);
const workspaceOne = workspaceStore.createSession({ id: "ws-center-one", root: "/tmp/approval-center-one" });
const workspaceTwo = workspaceStore.createSession({ id: "ws-center-two", root: "/tmp/approval-center-two" });
const eventStore = createEventStore(database);
const policyEngine = createPolicyEngine({ defaultMode: "ask", toolRules: { bash: "ask" }, pathRules: [] });
const approvalRequests = createApprovalRequestManager(database);

const OWNER = "v2:context:conv-a";
const PRINCIPAL = "principal-a";

function reviewerServer() {
  const server = fakeServer();
  registerPolicyTools(server as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    eventStore,
    policyEngine,
    approvalRequests,
    principalRole: "reviewer",
    principalId: "test-reviewer",
    connectionContext: {
      authenticatedPrincipalId: "test-reviewer",
      trustedOwnerContextId: OWNER,
      conversationId: "conv-a",
      mcpSessionId: "sess-center",
    } as any,
  });
  return server;
}

const server = reviewerServer();
const openCenter = (args: Record<string, unknown> = {}) =>
  server.handlers.get("open_approval_center")!(args) as Promise<{
    isError?: boolean;
    structuredContent: Record<string, any>;
  }>;
const provide = (args: Record<string, unknown>) =>
  server.handlers.get("provide_policy_approval")!(args) as Promise<{
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
  }>;
const statusOf = (approvalId: string) =>
  server.handlers.get("get_approval_status")!({ approvalId }).then((r: any) => r.structuredContent.approval);

const SERVER_OPTIONS = [
  { id: "approve", label: "Approve Once", effect: "approve" as const, scope: "once" as const },
  { id: "approve_workspace", label: "Approve Workspace", effect: "approve" as const, scope: "workspace" as const },
  { id: "deny", label: "Deny", effect: "deny" as const },
];

function pendingPolicyApproval(id: string, workspaceId: string, options = SERVER_OPTIONS, ownerContextId = OWNER): ToolApprovalRequest {
  return {
    id,
    principalId: PRINCIPAL,
    workspaceId: brandWorkspaceId(workspaceId),
    approvalKey: "bash",
    waiterKey: `operation:${id}`,
    origin: "direct_mcp",
    tool: "bash",
    ownerContextId,
    requestedAt: new Date().toISOString(),
    options,
  };
}

// ── open_approval_center with no pending approvals and no workspace filter ──
// must return explicit workspace context (a null binding plus an explicit
// chooser set) instead of a contextless payload the client has to guess at.
{
  const result = await openCenter({});
  assert.notEqual(result.isError, true, "an empty approval center is not an error");
  assert.equal(result.structuredContent.count, 0);
  assert.deepEqual(result.structuredContent.approvals, []);
  assert.equal(
    result.structuredContent.workspaceId,
    null,
    "open_approval_center must return explicit (null) workspace context when no workspace is bound",
  );
  assert.deepEqual(
    result.structuredContent.workspaces,
    [],
    "open_approval_center must return an explicit workspace chooser set even when empty",
  );
}

// ── Pending approvals spanning two workspaces ── must produce a usable
// global chooser projection and refuse to silently bind one workspace.
{
  policyEngine.addPending(pendingPolicyApproval("approval-center-one", workspaceOne.id));
  policyEngine.addPending(pendingPolicyApproval("approval-center-two", workspaceTwo.id));
  const all = await openCenter({});
  assert.equal(all.structuredContent.count, 2, "both workspaces' approvals are listed");
  assert.equal(
    all.structuredContent.workspaceId,
    null,
    "ambiguous multi-workspace context must not silently bind one workspace",
  );
  assert.deepEqual(
    all.structuredContent.workspaces,
    [
      { workspaceId: workspaceOne.id, count: 1 },
      { workspaceId: workspaceTwo.id, count: 1 },
    ],
    "the chooser set names every workspace with pending approvals and its count",
  );

  // Single workspace: explicit binding, no ambiguity.
  const scoped = await openCenter({ workspaceId: workspaceOne.id });
  assert.equal(scoped.structuredContent.workspaceId, workspaceOne.id, "a filtered center binds that workspace");
  assert.deepEqual(
    scoped.structuredContent.approvals.map((a: any) => a.approvalId),
    ["approval-center-one"],
    "a filtered center lists only that workspace's approvals",
  );
  assert.deepEqual(
    scoped.structuredContent.workspaces,
    [{ workspaceId: workspaceOne.id, count: 1 }],
    "the chooser set matches the filter",
  );
}

// ── Stale/expired approvals are never actionable ──
{
  const expired = approvalRequests.create({
    kind: "tool",
    workspaceSessionId: workspaceOne.id,
    ownerContextId: OWNER,
    principalId: PRINCIPAL,
    title: "expired tool operation",
    waiterKey: "waiter-expired-tool",
    tool: "bash",
    approvalKey: "bash",
    options: SERVER_OPTIONS,
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  const listed = await openCenter({ workspaceId: workspaceOne.id });
  assert.ok(
    !listed.structuredContent.approvals.some((a: any) => a.approvalId === expired.approvalId),
    "an elapsed approval is not listed as pending",
  );
  const decideExpired = await provide({ approvalId: expired.approvalId, decision: "approve" });
  assert.equal(decideExpired.isError, true, "an elapsed approval cannot be decided");
  const expiredStatus = await statusOf(expired.approvalId);
  assert.equal(expiredStatus.status, "expired", "the authoritative status of an elapsed approval is expired");
  assert.equal(expiredStatus.consumed, false, "an elapsed approval never authorizes anything");
}

// ── Server-authorized decisions only ── a decision the authoritative options
// do not carry must be rejected instead of broadening the grant server-side.
{
  const narrow = pendingPolicyApproval("approval-center-narrow", workspaceOne.id, [
    { id: "approve", label: "Approve Once", effect: "approve" as const, scope: "once" as const },
    { id: "deny", label: "Deny", effect: "deny" as const },
  ]);
  policyEngine.addPending(narrow);
  const broad = await provide({ approvalId: narrow.id, decision: "approve_workspace" });
  assert.equal(broad.isError, true, "a workspace-wide decision the server did not authorize must be rejected");
  assert.match(
    JSON.stringify(broad.content ?? ""),
    /option|authoriz|not valid/i,
    "the rejection explains the decision is not server-authorized",
  );
  assert.ok(
    policyEngine.getPendingApprovals().some((row) => row.id === narrow.id),
    "a rejected decision leaves the approval pending and unconsumed",
  );
  assert.equal(narrow.options?.some((option) => option.id === "approve_workspace"), false,
    "the server never fabricated the option");
}

// ── Authorization failures are explicit at the tool boundary ──
{
  const workerServer = fakeServer();
  registerPolicyTools(workerServer as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    eventStore,
    policyEngine,
    approvalRequests,
    principalRole: "worker",
    principalId: "test-worker",
    connectionContext: { conversationId: "conv-a", mcpSessionId: "sess-center" } as any,
  });
  const denied = await workerServer.handlers.get("open_approval_center")!({});
  assert.equal(denied.isError, true, "a non-reviewer cannot open the approval center");
  assert.match(JSON.stringify(denied.content ?? ""), /reviewer authority/);
}

// ── Durable workspace grants are visible to their own principal ──
// The approval center's "Current permissions" surface reads this listing. A
// grant belongs to the principal it was granted to; the owner context
// string's principal component must match the grant's principalId or the
// creating reviewer sees an empty list while durable authority exists.
{
  const grantStore = createSqliteGrantStore(database);
  const grantedEngine = createPolicyEngine(
    { defaultMode: "ask", toolRules: { bash: "ask" }, pathRules: [] },
    grantStore,
    approvalRequests,
  );
  const ownerContext = "v2:principal:principal-a|ctx:rc-grant-a";
  const ownerServer = fakeServer();
  registerPolicyTools(ownerServer as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    eventStore,
    policyEngine: grantedEngine,
    approvalRequests,
    principalRole: "reviewer",
    principalId: "principal-a",
    connectionContext: {
      conversationId: "conv-a",
      mcpSessionId: "sess-grant-owner",
      authenticatedPrincipalId: "principal-a",
      reviewerContextId: "rc-grant-a",
      trustedOwnerContextId: ownerContext,
    } as any,
  });
  grantedEngine.addPending({
    ...pendingPolicyApproval("approval-center-grant", workspaceOne.id, SERVER_OPTIONS, ownerContext),
    principalId: ownerContext,
  });
  const decidedGrant = await ownerServer.handlers.get("provide_policy_approval")!({
    approvalId: "approval-center-grant", decision: "approve_workspace",
  });
  assert.notEqual(decidedGrant?.isError, true, JSON.stringify(decidedGrant));

  const grants = await ownerServer.handlers.get("list_policy_grants")!({ workspaceId: workspaceOne.id });
  const workspaceGrants = (grants.structuredContent?.grants ?? []).filter((grant: any) => grant.scope === "workspace");
  assert.equal(workspaceGrants.length, 1,
    `the durable workspace grant is visible to the scoped context it was granted to: ${JSON.stringify(grants.structuredContent)}`);
  assert.equal(workspaceGrants[0].principalId, ownerContext, "the grant records its scoped owner identity");

  const grantId = workspaceGrants[0].id;
  const revoked = await ownerServer.handlers.get("revoke_policy_grant")!({ grantId });
  assert.notEqual(revoked?.isError, true, JSON.stringify(revoked));
  const afterRevoke = await ownerServer.handlers.get("list_policy_grants")!({ workspaceId: workspaceOne.id });
  assert.equal((afterRevoke.structuredContent?.grants ?? []).length, 0, "revocation removes exactly that grant");

  // A different authenticated principal — or the same principal in a different
  // scoped context — must not see or revoke this context's grants.
  grantedEngine.addPending({
    ...pendingPolicyApproval("approval-center-grant-other", workspaceOne.id, SERVER_OPTIONS, ownerContext),
    principalId: ownerContext,
  });
  await ownerServer.handlers.get("provide_policy_approval")!({
    approvalId: "approval-center-grant-other", decision: "approve_workspace",
  });
  const otherPrincipalServer = fakeServer();
  registerPolicyTools(otherPrincipalServer as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    eventStore,
    policyEngine: grantedEngine,
    approvalRequests,
    principalRole: "reviewer",
    principalId: "principal-b",
    connectionContext: {
      conversationId: "conv-b",
      mcpSessionId: "sess-grant-other",
      authenticatedPrincipalId: "principal-b",
      reviewerContextId: "rc-grant-b",
      trustedOwnerContextId: "v2:principal:principal-b|ctx:rc-grant-b",
    } as any,
  });
  const otherGrants = await otherPrincipalServer.handlers.get("list_policy_grants")!({ workspaceId: workspaceOne.id });
  assert.equal((otherGrants.structuredContent?.grants ?? []).length, 0,
    "another principal's durable grants stay invisible");
}

// Stateless modern-transport reviewer: no mcpSessionId. A server-issued
// trustedOwnerContextId is required; a bare conversationId header must fail closed.
{
  const statelessNoContext = fakeServer();
  registerPolicyTools(statelessNoContext as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    eventStore,
    policyEngine,
    approvalRequests,
    principalRole: "reviewer",
    principalId: "test-reviewer",
    connectionContext: { authenticatedPrincipalId: "test-reviewer", conversationId: "conv-a" } as any,
  });
  const deniedNoContext = await statelessNoContext.handlers.get("open_approval_center")!({});
  assert.equal(deniedNoContext?.isError, true, "conversationId alone must fail closed on stateless transport");

  const statelessOwner = "v2:principal:test-reviewer|ctx:rc-stateless";
  const stateless = fakeServer();
  registerPolicyTools(stateless as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    eventStore,
    policyEngine,
    approvalRequests,
    principalRole: "reviewer",
    principalId: "test-reviewer",
    connectionContext: {
      authenticatedPrincipalId: "test-reviewer",
      reviewerContextId: "rc-stateless",
      trustedOwnerContextId: statelessOwner,
      conversationId: "conv-a",
    } as any,
  });
  policyEngine.addPending(pendingPolicyApproval("approval-center-stateless", workspaceOne.id, SERVER_OPTIONS, statelessOwner));
  const opened = await stateless.handlers.get("open_approval_center")!({});
  assert.notEqual(opened?.isError, true, JSON.stringify(opened));
  const listed = await stateless.handlers.get("list_pending_approvals")!({});
  assert.notEqual(listed?.isError, true, JSON.stringify(listed));
  assert.ok((listed.structuredContent?.approvals ?? []).some((a: any) => a.approvalId === "approval-center-stateless"),
    "a stateless reviewer with a conversation scope lists its pending approval");
  const decided = await stateless.handlers.get("provide_policy_approval")!({
    approvalId: "approval-center-stateless", decision: "approve",
  });
  assert.notEqual(decided?.isError, true, JSON.stringify(decided));

  const anonymous = fakeServer();
  registerPolicyTools(anonymous as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    eventStore,
    policyEngine,
    approvalRequests,
    principalRole: "reviewer",
    principalId: "test-reviewer",
    connectionContext: { authenticatedPrincipalId: "principal-a", authSource: "oauth" } as any,
  });
  const denied = await anonymous.handlers.get("open_approval_center")!({});
  assert.equal(denied?.isError, true, "a stateless reviewer with no scope is denied");
  assert.match(denied?.content?.[0]?.text ?? "", /review_context_missing/);
  assert.doesNotMatch(denied?.content?.[0]?.text ?? "", /different role/);
}

// Approval enumeration follows the resolved owner authority. A missing owner
// is never silently treated as global recovery; only that explicit authority
// can list approvals from multiple reviewer contexts.
{
  const ownerA = "v2:context:approval-owner-a";
  const ownerB = "v2:context:approval-owner-b";
  policyEngine.addPending(pendingPolicyApproval("approval-owner-a", workspaceOne.id, SERVER_OPTIONS, ownerA));
  policyEngine.addPending(pendingPolicyApproval("approval-owner-b", workspaceOne.id, SERVER_OPTIONS, ownerB));
  const makeScoped = (owner: string, principal: string, role: "reviewer" | "worker" | "client" = "reviewer", global = false, requirePresentation = false) => {
    const scoped = fakeServer();
    registerPolicyTools(scoped as any, {
      requireApprovalPresentation: requirePresentation, eventStore, policyEngine, approvalRequests,
      principalRole: role, principalId: principal,
      connectionContext: {
        authenticatedPrincipalId: principal,
        trustedOwnerContextId: global ? `v2:principal:${principal}|ctx:global-context` : owner,
        mcpSessionId: `approval-list-${principal}`,
        ...(global ? { globalRecoveryCapability: true, reviewerContextScope: "global_recovery" } : {}),
      } as any,
    });
    return scoped;
  };
  const listedA = await makeScoped(ownerA, "approval-principal-a").handlers.get("list_pending_approvals")!({});
  const listedB = await makeScoped(ownerB, "approval-principal-b").handlers.get("list_pending_approvals")!({});
  const idsA = new Set((listedA.structuredContent?.approvals ?? []).map((approval: any) => approval.approvalId));
  const idsB = new Set((listedB.structuredContent?.approvals ?? []).map((approval: any) => approval.approvalId));
  assert.ok(idsA.has("approval-owner-a") && !idsA.has("approval-owner-b"), "reviewer A sees only owner A approvals");
  assert.ok(idsB.has("approval-owner-b") && !idsB.has("approval-owner-a"), "reviewer B sees only owner B approvals");
  const recovered = await makeScoped("", "global-human", "reviewer", true).handlers.get("list_pending_approvals")!({});
  const recoveredIds = new Set((recovered.structuredContent?.approvals ?? []).map((approval: any) => approval.approvalId));
  assert.ok(recoveredIds.has("approval-owner-a") && recoveredIds.has("approval-owner-b"), `explicit global recovery sees both contexts: ${JSON.stringify([...recoveredIds])}`);
  const globalApprover = makeScoped("", "global-human", "reviewer", true);
  for (const approvalId of ["approval-owner-a", "approval-owner-b"]) {
    const decision = await globalApprover.handlers.get("provide_policy_approval")!({ approvalId, decision: "approve" });
    assert.notEqual(decision?.isError, true, `stateful global recovery can decide ${approvalId}: ${JSON.stringify(decision?.content)}`);
  }
  const presentedId = "approval-owner-a-global-presented";
  const presentationApproval = pendingPolicyApproval(presentedId, workspaceOne.id, SERVER_OPTIONS, ownerA);
  approvalRequests.create({
    approvalId: presentedId,
    kind: "tool",
    workspaceSessionId: workspaceOne.id,
    ownerContextId: ownerA,
    principalId: PRINCIPAL,
    title: "Owner A operation",
    tool: presentationApproval.tool,
    approvalKey: presentationApproval.approvalKey,
    waiterKey: presentationApproval.waiterKey,
    origin: "direct_mcp",
    options: SERVER_OPTIONS,
  });
  policyEngine.addPending(presentationApproval);
  const statefulGlobal = makeScoped("", "stateful-global-human", "reviewer", true, true);
  const statefulGlobalCenter = await statefulGlobal.handlers.get("open_approval_center")!({ workspaceId: workspaceOne.id });
  const presentedCard = statefulGlobalCenter.structuredContent.approvals.find((approval: any) => approval.approvalId === presentedId);
  assert.ok(presentedCard, "stateful global recovery opens the center and sees owner A's direct approval");
  const presentationBase = {
    approvalId: presentedId,
    workspaceId: workspaceOne.id,
    reviewerContextId: presentedCard.presentation.reviewerContextId,
    uiGeneration: "global-ui-generation",
    deliveryCorrelationId: presentedCard.presentation.deliveryCorrelationId,
  };
  const globalPresented = await statefulGlobal.handlers.get("report_approval_presentation")!(presentationBase);
  assert.notEqual(globalPresented.isError, true, `stateful global reviewer reports exact card presentation: ${JSON.stringify(globalPresented)}`);
  const presentationCorrelationId = globalPresented.structuredContent.presentation.presentationCorrelationId;
  const globalAcknowledged = await statefulGlobal.handlers.get("acknowledge_approval_presentation")!({
    ...presentationBase, presentationCorrelationId,
  });
  assert.notEqual(globalAcknowledged.isError, true, "stateful global reviewer acknowledges exact presentation");

  const scopedReuse = await makeScoped(ownerB, "stateful-scoped-human").handlers.get("provide_policy_approval")!({
    approvalId: presentedId,
    decision: "approve",
    workspaceId: workspaceOne.id,
    uiGeneration: "global-ui-generation",
    deliveryCorrelationId: presentedCard.presentation.deliveryCorrelationId,
    presentationCorrelationId,
  });
  assert.equal(scopedReuse.isError, true, "scoped stateful reviewer cannot reuse the global reviewer's acknowledged presentation");
  const globallyApproved = await statefulGlobal.handlers.get("provide_policy_approval")!({
    approvalId: presentedId,
    decision: "approve",
    workspaceId: workspaceOne.id,
    uiGeneration: "global-ui-generation",
    deliveryCorrelationId: presentedCard.presentation.deliveryCorrelationId,
    presentationCorrelationId,
  });
  assert.notEqual(globallyApproved.isError, true, `stateful global reviewer decides the acknowledged owner-A approval: ${JSON.stringify(globallyApproved.content)}`);
  assert.equal((await makeScoped(ownerA, "worker-a", "worker", true).handlers.get("list_pending_approvals")!({})).isError, true,
    "worker still cannot list approvals even when a context object carries a recovery flag");
  assert.equal((await makeScoped(ownerA, "client-a", "client", true).handlers.get("list_pending_approvals")!({})).isError, true,
    "client still cannot list approvals even when a context object carries a recovery flag");
}

// P2: the effective-policy inspector explains WHY an operation is allowed,
// denied, or needs approval — without approving, denying, or mutating.
{
  const inspectorServer = fakeServer();
  registerPolicyTools(inspectorServer as any, {
    // Presentation gating has its own suite (policy-approval-presentation.test.ts).
    requireApprovalPresentation: false,
    eventStore,
    policyEngine,
    approvalRequests,
    principalRole: "reviewer",
    principalId: "test-reviewer",
    connectionContext: {
      authenticatedPrincipalId: "test-reviewer",
      trustedOwnerContextId: OWNER,
      conversationId: "conv-a",
      mcpSessionId: "sess-center",
    } as any,
  });
  const describePolicy = (args: Record<string, unknown>) =>
    inspectorServer.handlers.get("describe_effective_policy")!(args) as Promise<{
      isError?: boolean;
      structuredContent: Record<string, any>;
    }>;
  const bashDecision = await describePolicy({ workspaceId: "ws-center-one", tool: "bash", command: "npm run ci" });
  assert.equal(bashDecision.isError, undefined);
  assert.equal(bashDecision.structuredContent.decision, "approval_required");
  assert.equal(bashDecision.structuredContent.matchedRule.approvalKey, "tool:bash");
  assert.equal(bashDecision.structuredContent.grant, null);
  // K-001: no evidence of a UI surface (no live attention target, no surface
  // observation, connection lacks io.kontrol.* capability) — the projection
  // must NOT claim availability.
  assert.equal(bashDecision.structuredContent.approvalInterface.available, false);
  assert.equal(bashDecision.structuredContent.approvalInterface.state, "registered_unverified");

  const readDecision = await describePolicy({ workspaceId: "ws-center-one", tool: "read", path: "src/a.ts" });
  // This engine's default mode is "ask", so an unconfigured read falls to the
  // default rule and still needs an approval — the inspector says exactly why.
  assert.equal(readDecision.structuredContent.decision, "approval_required");
  assert.equal(readDecision.structuredContent.matchedRule.source, "default");
  assert.equal(readDecision.structuredContent.matchedRule.approvalKey, "default:read");
}

// ── Effective-policy work-session scoping ──────────────────────────────────
// describe_effective_policy must bind a work_session grant to the exact work
// session, validate that the session belongs to the supplied workspace, and
// still let a workspace grant cover a request that names a session.
{
  const effectiveGrantStore = createSqliteGrantStore(database);
  const effectiveEngine = createPolicyEngine(
    { defaultMode: "ask", toolRules: { bash: "ask" }, pathRules: [] },
    effectiveGrantStore,
    approvalRequests,
  );
  const effectiveSessions = createWorkSessionManager(database);
  const sessionOne = effectiveSessions.create({ workspaceSessionId: workspaceOne.id, submittedBy: "reviewer" });
  const sessionTwo = effectiveSessions.create({ workspaceSessionId: workspaceOne.id, submittedBy: "reviewer" });
  const foreignSession = effectiveSessions.create({ workspaceSessionId: workspaceTwo.id, submittedBy: "reviewer" });

  const grant = (id: string, scope: "workspace" | "work_session", scopeId: string, principalId = OWNER) =>
    effectiveGrantStore.insert({
      id,
      principalId,
      scope,
      scopeId,
      approvalKey: "tool:bash",
      createdAt: new Date().toISOString(),
      reviewerId: "test-reviewer",
    });
  const describe = (args: Record<string, unknown>) =>
    server.handlers.get("describe_effective_policy")!(args) as Promise<{
      isError?: boolean;
      content?: Array<{ text: string }>;
      structuredContent: Record<string, any>;
    }>;
  const effectiveServer = fakeServer();
  registerPolicyTools(effectiveServer as any, {
    requireApprovalPresentation: false,
    eventStore,
    policyEngine: effectiveEngine,
    approvalRequests,
    workSessions: effectiveSessions,
    principalRole: "reviewer",
    principalId: "test-reviewer",
    connectionContext: {
      authenticatedPrincipalId: "test-reviewer",
      trustedOwnerContextId: OWNER,
      conversationId: "conv-a",
      mcpSessionId: "sess-effective",
    } as any,
  });
  const describeEffective = (args: Record<string, unknown>) =>
    effectiveServer.handlers.get("describe_effective_policy")!(args) as Promise<{
      isError?: boolean;
      content?: Array<{ text: string }>;
      structuredContent: Record<string, any>;
    }>;

  const noGrant = await describeEffective({ workspaceId: workspaceOne.id, tool: "bash" });
  assert.equal(noGrant.structuredContent.decision, "approval_required");
  assert.equal(noGrant.structuredContent.grant, null);

  // Isolate the work-session grant BEFORE a workspace grant exists, so the
  // covering-grant lookup cannot pick the broader one first.
  grant("grant-session-one", "work_session", sessionOne.id);
  const sessionMatch = await describeEffective({
    workspaceId: workspaceOne.id, workSessionId: sessionOne.id, tool: "bash",
  });
  assert.equal(sessionMatch.structuredContent.decision, "allowed");
  assert.equal(sessionMatch.structuredContent.grant?.scope, "work_session");
  assert.equal(sessionMatch.structuredContent.grant?.scopeId, sessionOne.id);

  // A session grant for a DIFFERENT session must not authorize this one.
  const otherSession = await describeEffective({
    workspaceId: workspaceOne.id, workSessionId: sessionTwo.id, tool: "bash",
  });
  assert.equal(otherSession.structuredContent.decision, "approval_required");
  assert.equal(otherSession.structuredContent.grant, null);

  grant("grant-workspace-one", "workspace", workspaceOne.id);
  const workspaceMatch = await describeEffective({ workspaceId: workspaceOne.id, tool: "bash" });
  assert.equal(workspaceMatch.structuredContent.decision, "allowed");
  assert.equal(workspaceMatch.structuredContent.grant?.scope, "workspace");

  // A workspace grant still applies when a valid workSessionId is supplied.
  const workspaceStillApplies = await describeEffective({
    workspaceId: workspaceOne.id, workSessionId: sessionTwo.id, tool: "bash",
  });
  assert.equal(workspaceStillApplies.structuredContent.grant?.id, "grant-workspace-one");

  const foreign = await describeEffective({
    workspaceId: workspaceOne.id, workSessionId: foreignSession.id, tool: "bash",
  });
  assert.equal(foreign.isError, true, "a work session from another workspace must be refused");
  assert.match(foreign.content?.[0]?.text ?? "", /does not belong to workspace/);

  const missing = await describeEffective({
    workspaceId: workspaceOne.id, workSessionId: "ws-session-missing", tool: "bash",
  });
  assert.equal(missing.isError, true, "a nonexistent work session must be refused");
  assert.match(missing.content?.[0]?.text ?? "", /not found/);

  //The inspector in the parent block has no workSessions binding; even a
  // valid session id is ignored there rather than partially validated.
  const inspector = await describe({ workspaceId: workspaceOne.id, workSessionId: sessionOne.id, tool: "bash" });
  assert.equal(inspector.structuredContent.workSessionId, sessionOne.id);

  // Principal isolation: Principal A's workspace grant must NEVER make
  // describe_effective_policy tell Principal B that the operation is allowed.
  const otherOwner = "v2:context:conv-b";
  const otherServer = fakeServer();
  registerPolicyTools(otherServer as any, {
    requireApprovalPresentation: false,
    eventStore,
    policyEngine: effectiveEngine,
    approvalRequests,
    workSessions: effectiveSessions,
    principalRole: "reviewer",
    principalId: "other-reviewer",
    connectionContext: {
      authenticatedPrincipalId: "other-reviewer",
      trustedOwnerContextId: otherOwner,
      conversationId: "conv-b",
      mcpSessionId: "sess-effective-b",
    } as any,
  });
  const otherDescribe = (args: Record<string, unknown>) =>
    otherServer.handlers.get("describe_effective_policy")!(args) as Promise<{
      isError?: boolean;
      structuredContent: Record<string, any>;
    }>;
  const otherDecision = await otherDescribe({ workspaceId: workspaceOne.id, tool: "bash" });
  assert.equal(otherDecision.structuredContent.decision, "approval_required", "Principal A's workspace grant must not cover Principal B");
  assert.equal(otherDecision.structuredContent.grant, null);
}

approvalRequests.close();
workspaceStore.close();
database.close();
try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
console.log("policy-approval-center.test.ts: all assertions passed");
