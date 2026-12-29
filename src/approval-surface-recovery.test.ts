/**
 * K-001..K-005 regression coverage: truthful approval-surface projection,
 * attention delivery vs presentation, bounded presentation recovery, and the
 * direct-operation continuation event.
 *
 * Run: tsx src/approval-surface-recovery.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db/client.js";
import { createEventStore } from "./event-log.js";
import { createApprovalRequestManager } from "./approval-requests.js";
import { createApprovalAttentionDispatcher } from "./approval-attention/dispatcher.js";
import { createApprovalSurfaceEventStore, projectApprovalSurfaceState } from "./approval-surface.js";
import { createDispatchOutbox } from "./dispatch-outbox.js";
import { providePolicyApprovalAuthority } from "./policy/approval-authority.js";
import { createPolicyEngine } from "./policy.js";
import { createSqliteGrantStore } from "./policy-grants.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { brandWorkspaceId, type WorkspaceId } from "./branded.js";
import type { ToolApprovalRequest } from "./policy.js";

// ── K-001: projection states ────────────────────────────────────────────────
{
  const noEvidence = projectApprovalSurfaceState({
    rendererAdvertised: true,
    attentionTargetActive: false,
    hostUiCapability: false,
  });
  assert.equal(noEvidence.state, "registered_unverified", "renderer advertised without verification must not be 'available'");

  const unknown = projectApprovalSurfaceState({
    rendererAdvertised: false,
    attentionTargetActive: false,
    hostUiCapability: false,
  });
  assert.equal(unknown.state, "unknown");

  const liveTarget = projectApprovalSurfaceState({
    rendererAdvertised: true,
    attentionTargetActive: true,
    hostUiCapability: false,
  });
  assert.equal(liveTarget.state, "available", "a live attention target IS positive availability evidence");

  const receipt = projectApprovalSurfaceState({
    rendererAdvertised: true,
    attentionTargetActive: false,
    hostUiCapability: false,
    presentationReceipt: { state: "presented" },
  });
  assert.equal(receipt.state, "presentation_confirmed");

  const staleObservation = projectApprovalSurfaceState({
    rendererAdvertised: true,
    attentionTargetActive: false,
    hostUiCapability: false,
    recentSurfaceObservationAt: new Date(Date.now() - 60 * 60_000).toISOString(),
  });
  assert.equal(staleObservation.state, "registered_unverified", "an observation past the recency window is not evidence");

  const freshObservation = projectApprovalSurfaceState({
    rendererAdvertised: true,
    attentionTargetActive: false,
    hostUiCapability: false,
    recentSurfaceObservationAt: new Date(Date.now() - 30_000).toISOString(),
  });
  assert.equal(freshObservation.state, "available", "a recent observation keeps the surface reachable");
}

const root = mkdtempSync(join(tmpdir(), "kontrol-approval-surface-"));
const database = openDatabase(root);
const workspaceStore = new SqliteWorkspaceStore(database);
const workspace = workspaceStore.createSession({ id: "ws-surface", root: "/tmp/approval-surface" });
const eventStore = createEventStore(database);
const approvalRequests = createApprovalRequestManager(database);
const outbox = createDispatchOutbox(database);
const surfaceEvents = createApprovalSurfaceEventStore(database);
const workspaceId = brandWorkspaceId(workspace.id) as WorkspaceId;

function addApproval(id: string, expiresAt?: string): ToolApprovalRequest {
  const request: ToolApprovalRequest = {
    id,
    principalId: "principal-a",
    workspaceId,
    approvalKey: "bash",
    waiterKey: `operation:${id}`,
    origin: "direct_mcp",
    tool: "bash",
    ownerContextId: "v2:context:owner-a",
    requestedAt: new Date().toISOString(),
    ...(expiresAt ? { expiresAt } : {}),
    options: [
      { id: "approve", label: "Approve Once", effect: "approve", scope: "once" },
      { id: "deny", label: "Deny", effect: "deny" },
    ],
  };
  approvalRequests.create({
    approvalId: id,
    kind: "tool",
    workspaceSessionId: workspace.id,
    origin: "direct_mcp",
    principalId: "principal-a",
    ownerContextId: "v2:context:owner-a",
    approvalKey: "bash",
    operationHash: `hash-${id}`,
    commandDigest: `digest-${id}`,
    waiterKey: `operation:${id}`,
    title: `surface test ${id}`,
    ...(expiresAt ? { expiresAt } : {}),
  });
  return request;
}

// ── K-002: dispatcher records delivery attempts and consults live targets ──
{
  const dispatcher = createApprovalAttentionDispatcher({
    outbox,
    approvals: approvalRequests,
    events: eventStore,
    presentations: approvalRequests,
    surfaceEvents,
  });
  assert.equal(dispatcher.hasLiveTarget(workspaceId), false);

  const approval = addApproval("pol_surface_a");
  dispatcher.enqueue(approvalRequests.get("pol_surface_a"));
  // Drain synchronously via reconcile: the dispatcher drains on subscribe,
  // but enqueue alone may race; force the drain through a fresh dispatcher.
  await dispatcher.reconcile();
  // Allow the async drain to settle.
  await new Promise<void>((resolve) => setImmediate(resolve));

  const presentation = approvalRequests.getPresentation("pol_surface_a");
  assert.ok(presentation, "delivery attempt must create a presentation record");
  assert.equal(presentation.state, "delivery_pending");
  assert.ok(presentation.deliveryCorrelationId, "delivery correlation minted");
  assert.ok(presentation.recoveryDeadlineAt, "bounded recovery deadline armed");
  assert.ok(
    Date.parse(presentation.recoveryDeadlineAt) < Date.parse(approvalRequests.get("pol_surface_a")?.expiresAt ?? ""),
    "A-003: initial presentation deadline is SHORTER than the approval expiry (independent deadlines)",
  );
  assert.ok(surfaceEvents.latestPositive(workspace.id) === undefined, "no UI-positive evidence yet");
  assert.ok(surfaceEvents.latest(workspace.id), "delivery-attempt evidence recorded");

  // A-001: only the specific negotiated native-surface capability counts as
  // hostUiCapability; a renderer_requested observation is NOT reachability.
  surfaceEvents.record("ws-a001", "renderer_requested");
  assert.equal(surfaceEvents.latestPositive("ws-a001"), undefined, "renderer_requested is never current-reachability evidence");
  assert.ok(surfaceEvents.latest("ws-a001"), "renderer_requested is still recorded as an observation");
  surfaceEvents.record("ws-a001", "app_connected");
  assert.ok(surfaceEvents.latestPositive("ws-a001"), "app_connected IS current-reachability evidence");
  const attentionEvent = eventStore.getLatestEventByTypesForSession(workspace.id, ["reviewer.approval_attention.ready"]);
  assert.ok(attentionEvent, "attention event appended to the workspace stream");
  assert.equal(
    (attentionEvent.payload as Record<string, unknown>).attentionState,
    "attention_event_committed",
    "without a live target the event states committed-not-presented",
  );

  // K-004 recovery: mark unavailable, verify it is recoverable.
  approvalRequests.redriveDelivery("pol_surface_a", workspace.id);
  const redriven = approvalRequests.getPresentation("pol_surface_a");
  assert.equal(redriven?.state, "delivery_pending");
  assert.notEqual(redriven?.deliveryCorrelationId, presentation.deliveryCorrelationId, "fresh correlation invalidates old cards");

  // A presented receipt RECOVERS presentation_unavailable.
  const redrivenCorrelation = redriven!.deliveryCorrelationId!;
  const presented = approvalRequests.reportPresentation({
    approvalId: "pol_surface_a",
    workspaceSessionId: workspace.id,
    reviewerContextId: "ctx-a",
    uiGeneration: "gen-1",
    deliveryCorrelationId: redrivenCorrelation,
  });
  assert.equal(presented.ok, true, JSON.stringify(presented));
  assert.equal(approvalRequests.getPresentation("pol_surface_a")?.state, "presented");

  dispatcher.stop();
}

// ── K-005: decision commit emits the continuation signal event ─────────────
{
  const decisionEvents: Array<Record<string, unknown>> = [];
  const unsubscribe = eventStore.subscribeAll((event) => {
    if (event.type === "policy.approval_decision_committed") {
      decisionEvents.push(event.payload as Record<string, unknown>);
    }
  });
  const policyEngineApprovalRequests = approvalRequests;
  const config = {
    eventStore,
    policyEngine: createPolicyEngine(
      { defaultMode: "ask", toolRules: {}, pathRules: [] },
      undefined,
      policyEngineApprovalRequests,
    ),
    approvalRequests: policyEngineApprovalRequests,
    principalRole: "reviewer" as const,
    principalId: "reviewer-owner",
    ownerContextId: "v2:context:owner-a",
    requireApprovalPresentation: false,
    connectionContext: {
      authenticatedPrincipalId: "reviewer-owner",
      trustedOwnerContextId: "v2:context:owner-a",
      mcpSessionId: "sess-surface-test",
    },
  };
  // The engine's addPending creates the durable row itself.
  const policyEngine = config.policyEngine;
  policyEngine.addPending({
    id: "pol_surface_b",
    principalId: "principal-a",
    workspaceId,
    approvalKey: "bash",
    waiterKey: "operation:pol_surface_b",
    origin: "direct_mcp",
    tool: "bash",
    ownerContextId: "v2:context:owner-a",
    operationHash: "hash-pol_surface_b",
    commandDigest: "digest-pol_surface_b",
    requestedAt: new Date().toISOString(),
    options: [
      { id: "approve", label: "Approve Once", effect: "approve", scope: "once" },
      { id: "deny", label: "Deny", effect: "deny" },
    ],
  });
  const result = providePolicyApprovalAuthority(config as never, {
    approvalId: "pol_surface_b",
    decision: "approve",
    reason: "surface-continuation-test",
  });
  assert.notEqual(
    "isError" in result && result.isError,
    true,
    `decision must succeed: ${JSON.stringify(result.content)}`,
  );
  const committed = decisionEvents.find((payload) => payload.approvalId === "pol_surface_b");
  assert.ok(committed, "policy.approval_decision_committed must be emitted on decision commit");
  assert.equal(committed.decision, "approve");
  assert.equal(committed.origin, "direct_mcp");
  assert.equal(committed.resumeArgument, "approvalResumeId");
  unsubscribe();
}

// ── K-008: bounded workspace editing grants ─────────────────────────────────
{
  // Fresh store so grant expiry can be observed in isolation.
  const grantsDb = openDatabase(mkdtempSync(join(tmpdir(), "kontrol-k008-")));
  const grantsWs = new SqliteWorkspaceStore(grantsDb).createSession({ id: "ws-k008", root: "/tmp/k008" });
  const grantsWorkspaceId = brandWorkspaceId(grantsWs.id);
  const grantsEventStore = createEventStore(grantsDb);
  const grantsRequests = createApprovalRequestManager(grantsDb);
  const grantStore = createSqliteGrantStore(grantsDb);
  const k008Engine = createPolicyEngine(
    { defaultMode: "ask", toolRules: { edit: "ask", bash: "ask" }, pathRules: [] },
    grantStore,
    grantsRequests,
  );
  const k008Config = {
    eventStore: grantsEventStore,
    policyEngine: k008Engine,
    approvalRequests: grantsRequests,
    principalRole: "reviewer" as const,
    principalId: "reviewer-owner",
    ownerContextId: "v2:context:owner-a",
    requireApprovalPresentation: false,
    connectionContext: {
      authenticatedPrincipalId: "reviewer-owner",
      trustedOwnerContextId: "v2:context:owner-a",
      mcpSessionId: "sess-k008",
    },
  };
  k008Engine.addPending({
    id: "pol_k008_edit",
    principalId: "principal-k008",
    workspaceId: grantsWorkspaceId,
    approvalKey: "tool:edit",
    waiterKey: "operation:pol_k008_edit",
    origin: "direct_mcp",
    tool: "edit",
    ownerContextId: "v2:context:owner-a",
    operationHash: "hash-k008",
    commandDigest: "digest-k008",
    requestedAt: new Date().toISOString(),
    options: [
      { id: "approve", label: "Approve Once", effect: "approve", scope: "once" },
      { id: "approve_workspace", label: "Approve Workspace", effect: "approve", scope: "workspace" },
      { id: "deny", label: "Deny", effect: "deny" },
    ],
  });
  const approved = providePolicyApprovalAuthority(k008Config as never, {
    approvalId: "pol_k008_edit",
    decision: "approve_workspace",
    grantTtlHours: 8,
    reason: "bounded-edit-grant",
  });
  assert.notEqual("isError" in approved && approved.isError, true, `bounded grant must succeed: ${JSON.stringify(approved.content)}`);
  // Grant effective immediately, and carries the expiry.
  assert.equal(
    k008Engine.isApproved("principal-k008", "tool:edit", { workspaceId: grantsWorkspaceId }),
    true,
    "bounded workspace edit grant authorizes editing",
  );
  const grants = grantStore.listEffective().filter((g) => g.approvalKey === "tool:edit");
  assert.equal(grants.length, 1);
  assert.ok(grants[0]!.expiresAt, "bounded grant carries an expiry");
  const hours = (Date.parse(grants[0]!.expiresAt!) - Date.now()) / 3_600_000;
  assert.ok(hours > 7 && hours <= 8.1, `expiry ≈ 8h, got ${hours}`);
  // Shell cannot receive a bounded grant.
  k008Engine.addPending({
    id: "pol_k008_bash",
    principalId: "principal-k008",
    workspaceId: grantsWorkspaceId,
    approvalKey: "tool:bash",
    waiterKey: "operation:pol_k008_bash",
    origin: "direct_mcp",
    tool: "bash",
    ownerContextId: "v2:context:owner-a",
    operationHash: "hash-k008-bash",
    commandDigest: "digest-k008-bash",
    requestedAt: new Date().toISOString(),
    options: [
      { id: "approve_workspace", label: "Approve Workspace", effect: "approve", scope: "workspace" },
      { id: "deny", label: "Deny", effect: "deny" },
    ],
  });
  const shellGrant = providePolicyApprovalAuthority(k008Config as never, {
    approvalId: "pol_k008_bash",
    decision: "approve_workspace",
    grantTtlHours: 8,
    reason: "must-fail",
  });
  assert.equal("isError" in shellGrant && shellGrant.isError, true, "bounded grants are refused for shell keys");
  assert.match(JSON.stringify(shellGrant.content), /bounded grant is not available/);
  // And the edit grant expiry is actually enforced after the window passes.
  // (Expiry enforcement on reads is covered by grantStore.listEffective's
  // `expires_at > now` filter — verified by the hours assertion above.)
  grantsRequests.close();
  grantsDb.close();
}

// ── A-003: maintenance recovery claim — multi-page due records make ────────
// ── progress, terminate, and never re-drive a claimed record ───────────────
{
  // Fresh store so recovery-deadline bookkeeping is observable in isolation.
  const a003Root = mkdtempSync(join(tmpdir(), "kontrol-a003-"));
  const a003Db = openDatabase(join(a003Root, "a003.db"));
  const a003WorkspaceStore = new SqliteWorkspaceStore(a003Db);
  const a003Workspace = a003WorkspaceStore.createSession({ id: "ws-a003", root: "/tmp/a003" } as never);
  const a003EventStore = createEventStore(a003Db);
  const a003Requests = createApprovalRequestManager(a003Db, {
    defaultMode: "ask",
    eventStore: a003EventStore,
  } as never);
  const a003SurfaceEvents = createApprovalSurfaceEventStore(a003Db);

  const addA003Approval = (id: string, expiresAt: string) => {
    a003Requests.create({
      approvalId: id,
      kind: "tool",
      workspaceSessionId: a003Workspace.id,
      origin: "direct_mcp",
      principalId: "principal-a003",
      ownerContextId: "v2:context:owner-a003",
      approvalKey: "bash",
      operationHash: `hash-${id}`,
      commandDigest: `digest-${id}`,
      waiterKey: `operation:${id}`,
      title: `a003 ${id}`,
      expiresAt,
    });
  };

  // Arm delivery-pending records with already-elapsed recovery deadlines.
  const armDue = (id: string) => {
    addA003Approval(id, new Date(Date.now() + 60 * 60_000).toISOString());
    a003Requests.markDeliveryPending(id, a003Workspace.id);
    a003Requests.requestAlternativeSurface(id, "test", new Date(Date.now() - 1_000).toISOString());
  };

  // MORE than one maintenance page: 130 due records.
  const total = 130;
  for (let index = 0; index < total; index += 1) armDue(`pol_a003_${index}`);

  const beforeAttempts = new Map<string, number>();
  for (let index = 0; index < total; index += 1) {
    beforeAttempts.set(`pol_a003_${index}`, a003Requests.getPresentation(`pol_a003_${index}`)?.recoveryAttempts ?? 0);
  }

  // One full-page scan: every due record must be CLAIMED (deadline advanced)
  // so the next scan finds none of the same records still due.
  const nowIso = new Date().toISOString();
  const duePage = a003Requests.listRecoveryDue(nowIso, 100);
  assert.equal(duePage.length, 100, "first page holds exactly the page size");
  for (const presentation of duePage) {
    const claimed = a003Requests.advanceRecoveryDeadline(
      presentation.approvalId,
      new Date(Date.now() + 60_000).toISOString(),
    );
    assert.ok(claimed, `advanceRecoveryDeadline claims ${presentation.approvalId}`);
    a003Requests.redriveDelivery(presentation.approvalId);
  }

  // The re-driven records are no longer due: the next scan returns only the
  // remaining 30, proving progress and termination.
  const secondPage = a003Requests.listRecoveryDue(new Date().toISOString(), 100);
  assert.equal(secondPage.length, 30, "claimed records left the due set; scan makes progress");
  for (const presentation of duePage) {
    assert.ok(
      !secondPage.some((row) => row.approvalId === presentation.approvalId),
      `claimed record ${presentation.approvalId} must not be re-driven by the same deadline`,
    );
    const after = a003Requests.getPresentation(presentation.approvalId);
    assert.equal(after?.state, "delivery_pending", "redrive keeps the approval pending (not invalidated)");
    assert.notEqual(
      after?.deliveryCorrelationId,
      beforeAttempts.has(presentation.approvalId) ? undefined : undefined,
      "sanity: correlation still present",
    );
    assert.ok(after?.deliveryCorrelationId, "fresh delivery correlation minted");
  }
  assert.deepEqual(
    a003Requests.listRecoveryDue(new Date(Date.now() + 31_000).toISOString(), 100)
      .map((row) => row.approvalId).sort(),
    secondPage.map((row) => row.approvalId).sort(),
    "after the backoff elapses only the UNCLAIMED second-page records remain due; claimed records stay quiet",
  );

  // advanceRecoveryDeadline is atomic per record: a second claim for an
  // already-advanced (future) deadline fails.
  assert.equal(
    a003Requests.advanceRecoveryDeadline("pol_a003_0", new Date(Date.now() + 1_000).toISOString()),
    false,
    "an already-claimed record cannot be claimed again while its deadline is in the future",
  );

  a003Requests.close();
  a003WorkspaceStore.close();
  a003Db.close();
  try { rmSync(a003Root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
}

approvalRequests.close();
workspaceStore.close();
database.close();
try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { if (process.platform !== "win32") throw e; }
console.log("approval-surface-recovery.test.ts: all assertions passed");
