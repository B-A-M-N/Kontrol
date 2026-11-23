import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db/client.js";
import { createApprovalRequestManager } from "./approval-requests.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { createEventStore } from "./event-log.js";
import { createDispatchOutbox } from "./dispatch-outbox.js";
import { createApprovalAttentionDispatcher, APPROVAL_ATTENTION_EVENT } from "./approval-attention/dispatcher.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-approval-pages-"));
const database = openDatabase(root);
const workspaceStore = new SqliteWorkspaceStore(database);
const workspace = workspaceStore.createSession({ id: "ws-approval-pages", root: "/tmp/approval-pages" });
const approvals = createApprovalRequestManager(database);

try {
  const created = Array.from({ length: 3 }, (_, index) => approvals.create({
    kind: "tool",
    workspaceSessionId: workspace.id,
    principalId: "principal-pages",
    title: `approval-${index}`,
  }));

  const seen: string[] = [];
  let cursor: { createdAt: string; id: string } | undefined;
  let page;
  do {
    page = approvals.listPendingPage(workspace.id, 1, cursor);
    seen.push(...page.requests.map((approval) => approval.approvalId));
    cursor = page.nextBefore;
  } while (page.hasMore);
  assert.deepEqual(new Set(seen), new Set(created.map((approval) => approval.approvalId)), "bounded approval pages must cover each pending row exactly once");
  assert.equal(seen.length, created.length);

  const expired = approvals.create({
    kind: "tool",
    workspaceSessionId: workspace.id,
    principalId: "principal-pages",
    title: "expired",
    expiresAt: new Date(Date.now() - 1_000).toISOString(),
  });
  const firstExpiry = approvals.expirePending(new Date().toISOString(), 1);
  assert.equal(firstExpiry.length, 1, "expiry must honor its page limit");
  assert.equal(firstExpiry[0]?.approvalId, expired.approvalId);
} finally {
  approvals.close();
  workspaceStore.close();
  database.close();
  rmSync(root, { recursive: true, force: true });
}

// P1 — direct approvals are pending human decisions, not orphans. A direct
// (non-blocking) approval parks no live waiter, so it is born
// pending_human_approval with no orphan metadata and stays decidable for its
// full human TTL — only expiry (or a reviewer decision) resolves it. A
// liveness touch from a retry refreshes the reattachment diagnostic without
// turning the row into an orphan, and a detached caller's window governs
// reattachment classification, never automatic cancellation.
{
  const root = mkdtempSync(join(tmpdir(), "kontrol-approval-lifecycle-"));
  const database = openDatabase(root);
  const workspaceStore = new SqliteWorkspaceStore(database);
  const workspace = workspaceStore.createSession({ id: "ws-approval-lifecycle", root: "/tmp/approval-lifecycle" });
  // The reattachment grace must be comfortably inside the human TTL so gate
  // load cannot collapse the ordering the assertions depend on: the window is
  // a diagnostic (survivable), the TTL is the real cancellation path.
  const SHORT_TTL_MS = 5_000;
  const GRACE_MS = 40;
  const approvals = createApprovalRequestManager(database, {
    directToolApprovalTtlMs: SHORT_TTL_MS,
    directReattachGraceMs: GRACE_MS,
  });

  try {
    const direct = approvals.create({
      kind: "tool",
      workspaceSessionId: workspace.id,
      principalId: "principal-lifecycle",
      title: "direct bash",
      origin: "direct_mcp",
    });
    assert.equal(direct.orphanedAt ?? null, null,
      "a fresh direct approval must not be marked orphaned at creation");
    assert.equal(direct.reattachDeadline ?? null, null,
      "a fresh direct approval must not carry a reattachment deadline");
    assert.ok(direct.expiresAt, "a direct tool approval must carry its human TTL");

    // A retry (liveness touch) refreshes the reattachment diagnostic but does
    // not manufacture an orphan timestamp.
    approvals.touchDirectApproval(direct.approvalId);
    const touched = approvals.get(direct.approvalId);
    assert.ok(touched, "touched approval must still exist");
    assert.equal(touched.orphanedAt ?? null, null,
      "a liveness touch must not mark the row orphaned");
    assert.ok(touched.reattachDeadline, "a liveness touch refreshes the reattachment diagnostic");

    // Well past the reattachment grace but within the human TTL the row
    // remains pending — the reattachment window is a diagnostic, not a
    // cancellation trigger.
    await new Promise((resolve) => setTimeout(resolve, GRACE_MS + 30));
    const survived = approvals.get(direct.approvalId);
    assert.ok(survived, "the row must survive past its reattachment window");
    assert.equal(survived.status, "pending",
      "the reattachment window must never cancel a pending human decision");

    // The human TTL is what ends an undecided direct approval.
    await new Promise((resolve) => setTimeout(resolve, SHORT_TTL_MS + 100));
    const expiredList = approvals.expirePending();
    assert.ok(expiredList.some((approval) => approval.approvalId === direct.approvalId),
      "the human TTL (expirePending) must be the automatic cancellation path");
    assert.equal(approvals.get(direct.approvalId)?.status, "expired");

    // A detached live waiter records an orphan timestamp at detach time, and
    // that row is classified as an abandoned operation past its window — but
    // resolution still belongs to expiry or a reviewer, never to a timer.
    const detached = approvals.create({
      kind: "tool",
      workspaceSessionId: workspace.id,
      principalId: "principal-lifecycle",
      title: "detached direct bash",
      origin: "direct_mcp",
      liveWaiterId: "waiter-1",
      // Isolate reattach-window semantics from TTL expiry in this block.
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.equal(detached.orphanedAt ?? null, null,
      "an approval with an attached live waiter is not orphaned");
    approvals.detachLiveWaiter(detached.approvalId, "waiter-1");
    const afterDetach = approvals.get(detached.approvalId);
    assert.ok(afterDetach?.orphanedAt, "detaching the live waiter records the orphan timestamp");
    assert.ok(afterDetach.reattachDeadline, "detaching opens a bounded reattachment window");
    await new Promise((resolve) => setTimeout(resolve, GRACE_MS + 60));
    const detachedSurvivor = approvals.get(detached.approvalId);
    assert.equal(detachedSurvivor?.status, "pending",
      "an elapsed reattachment window must not cancel the row either");
    assert.ok((detachedSurvivor?.reattachDeadline ?? "") <= new Date().toISOString(),
      "the detached row is classifiable as an abandoned operation");
  } finally {
    approvals.close();
    workspaceStore.close();
    database.close();
    rmSync(root, { recursive: true, force: true });
  }
}

// Workspace-level direct-MCP attention is durable, idempotent, and carries no
// decision authority. The workspace event is committed even when no reviewer
// is listening; event commitment is distinct from UI presentation/acknowledgment.
{
  const root = mkdtempSync(join(tmpdir(), "kontrol-approval-attention-"));
  const database = openDatabase(root);
  const workspaceStore = new SqliteWorkspaceStore(database);
  const workspace = workspaceStore.createSession({ id: "ws-approval-attention", root: "/tmp/approval-attention" });
  const approvals = createApprovalRequestManager(database);
  const events = createEventStore(database);
  const outbox = createDispatchOutbox(database);
  let dispatcher = createApprovalAttentionDispatcher({ outbox, approvals, events });
  try {
    const request = approvals.create({
      kind: "tool", workspaceSessionId: workspace.id, origin: "direct_mcp",
      title: "Run bash", tool: "bash", ownerContextId: "requester-context",
    });
    dispatcher.enqueue(request);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(outbox.listPending(10, [APPROVAL_ATTENTION_EVENT]).length, 0,
      "outbox commits workspace attention without requiring an active listener");
    assert.equal(outbox.listByAggregate(request.approvalId).at(-1)?.status, "suspended",
      "the outbox records committed attention separately from approval resolution");
    const committedOffline = events.getWorkspaceEventsAfter(workspace.id, 0).filter((event) => event.type === APPROVAL_ATTENTION_EVENT);
    assert.equal(committedOffline.length, 1, "the durable workspace event exists while no UI listener is mounted");
    assert.equal(committedOffline[0]!.payload.attentionState, "attention_event_committed",
      "event commitment is explicit and does not claim UI presentation");

    dispatcher.stop();
    dispatcher = createApprovalAttentionDispatcher({ outbox, approvals, events });
    dispatcher.reconcile();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(events.getWorkspaceEventsAfter(workspace.id, 0).filter((event) => event.type === APPROVAL_ATTENTION_EVENT).length, 1,
      "startup reconciliation preserves one committed event across dispatcher restart");

    dispatcher.setTargetAvailable(workspace.id, true);
    dispatcher.setTargetAvailable(workspace.id, true);
    dispatcher.setTargetAvailable(workspace.id, false);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const delivered = events.getWorkspaceEventsAfter(workspace.id, 0).filter((event) => event.type === APPROVAL_ATTENTION_EVENT);
    assert.equal(delivered.length, 1, "listener arrival does not duplicate the committed workspace event");
    assert.deepEqual(Object.keys(delivered[0]!.payload).sort(), ["approvalId", "attentionState", "createdAt", "expiresAt", "origin", "title", "tool", "workspaceSessionId"].sort(),
      "attention contains only safe presentation identifiers and labels");
    assert.equal(delivered[0]!.workspaceSessionId, workspace.id);
    assert.equal(delivered[0]!.payload.origin, "direct_mcp");
    assert.equal(Object.hasOwn(delivered[0]!.payload, "decision"), false, "attention has no approval decision");
    assert.equal(Object.hasOwn(delivered[0]!.payload, "grant"), false, "attention has no policy grant");
    dispatcher.enqueue(request);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(events.getWorkspaceEventsAfter(workspace.id, 0).filter((event) => event.type === APPROVAL_ATTENTION_EVENT).length, 1,
      "duplicate event delivery does not duplicate the attention event");

    approvals.resolve(request.approvalId, { status: "denied", reason: "reviewed", reviewerId: "human-reviewer" });
    dispatcher.settle(request.approvalId);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(outbox.listByAggregate(request.approvalId).at(-1)?.status, "completed",
      "approval resolution terminalizes the durable attention record");

    const resolvedWhileOffline = approvals.create({
      kind: "tool", workspaceSessionId: workspace.id, origin: "direct_mcp",
      title: "Resolved while offline", tool: "bash", ownerContextId: "requester-context",
    });
    dispatcher.enqueue(resolvedWhileOffline);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(outbox.listByAggregate(resolvedWhileOffline.approvalId).at(-1)?.status, "suspended");
    dispatcher.stop();
    approvals.resolve(resolvedWhileOffline.approvalId, { status: "denied", reason: "reviewed offline", reviewerId: "human-reviewer" });
    dispatcher = createApprovalAttentionDispatcher({ outbox, approvals, events });
    dispatcher.reconcile();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(outbox.listByAggregate(resolvedWhileOffline.approvalId).at(-1)?.status, "completed",
      "startup reconciliation completes attention when the approval resolved while the dispatcher was offline");

    const expiredRequest = approvals.create({
      kind: "tool", workspaceSessionId: workspace.id, origin: "direct_mcp",
      title: "Expired approval", tool: "bash", ownerContextId: "requester-context",
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
    dispatcher.enqueue(expiredRequest);
    await new Promise((resolve) => setTimeout(resolve, 10));
    approvals.expirePending();
    dispatcher.settle(expiredRequest.approvalId);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(outbox.listByAggregate(expiredRequest.approvalId).at(-1)?.status, "completed",
      "approval expiry terminalizes the durable attention record");
  } finally {
    dispatcher.stop();
    outbox.close();
    events.close();
    approvals.close();
    workspaceStore.close();
    database.close();
    rmSync(root, { recursive: true, force: true });
  }
}

console.log("approval-requests.test.ts: bounded pending pages and expiry passed");
