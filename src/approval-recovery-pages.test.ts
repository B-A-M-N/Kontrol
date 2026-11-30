/**
 * K17-003 regression — recovery maintenance must terminate and make progress
 * even when a FULL page of due presentation records is exhausted (or expired).
 *
 * Acceptance invariant: every maintenance iteration either advances a cursor,
 * changes eligible state, or terminates. Before the fix, exhausted records
 * were skipped WITHOUT leaving the due query, so a full page of exhausted
 * rows was returned by every scan forever.
 *
 * Also covers K17-022 supplement: presentation takeover fencing (an old
 * surface cannot acknowledge or decide after the owner fallback takes over).
 *
 * Run: tsx src/approval-recovery-pages.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db/client.js";
import { createApprovalRequestManager } from "./approval-requests.js";

const root = mkdtempSync(join(tmpdir(), "kontrol-recovery-pages-"));
const database = openDatabase(join(root, "recovery.db"));
const approvalRequests = createApprovalRequestManager(database, {} as never);

const PAGE_SIZE = 100;
const MAX_ATTEMPTS = 2;

try {
  // ── Seed MORE than one full maintenance page of approvals whose
  //    presentations are due for recovery with exhausted attempt budgets. ──
  const total = PAGE_SIZE + 25;
  for (let i = 0; i < total; i++) {
    approvalRequests.create({
      approvalId: `pol_exhausted_${i}`,
      kind: "tool",
      workspaceSessionId: "ws-pages",
      origin: "direct_mcp",
      principalId: "p1",
      ownerContextId: "v2:context:owner-a",
      approvalKey: "edit",
      operationHash: `hash-${i}`,
      commandDigest: `digest-${i}`,
      waiterKey: `operation:${i}`,
      title: `exhausted ${i}`,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    } as never);
    // Drive the record to delivery_pending with a PAST recovery deadline and
    // an exhausted attempt count.
    approvalRequests.markDeliveryPending(`pol_exhausted_${i}`, "ws-pages");
    const store = approvalRequests as unknown as {
      claimAndRecoverPresentation: (input: unknown) => { result: string };
    };
    for (let attempt = 0; attempt <= MAX_ATTEMPTS; attempt++) {
      const presentation = approvalRequests.getPresentation(`pol_exhausted_${i}`);
      assert.ok(presentation);
      // Force the deadline into the past so the record is due immediately.
      database.sqlite
        .prepare("update approval_presentations set recovery_deadline_at = ? where approval_id = ?")
        .run(new Date(Date.now() - 60_000).toISOString(), `pol_exhausted_${i}`);
      // K18-023: the CAS predicate is the caller-observed monotonic integer
      // presentation revision, no longer a parsed timestamp.
      store.claimAndRecoverPresentation({
        approvalId: `pol_exhausted_${i}`,
        expectedRevision: presentation.presentationRevision,
        now: new Date().toISOString(),
        maximumAttempts: MAX_ATTEMPTS,
      });
    }
    const after = approvalRequests.getPresentation(`pol_exhausted_${i}`);
    assert.equal(after?.state, "recovery_exhausted", `record ${i} must be exhausted after ${MAX_ATTEMPTS} attempts`);
    // BUT force it back to due for the regression: a stale scan snapshot must
    // see the record as due; the canonical claim must still refuse it.
    database.sqlite
      .prepare("update approval_presentations set recovery_deadline_at = ? where approval_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), `pol_exhausted_${i}`);
  }

  // ── Simulate the maintenance loop over pages. ────────────────────────────
  // K17-003 regression core: exhausted records NEVER appear in the due scan
  // (they leave the eligible set at exhaustion), so a full page of exhausted
  // rows cannot strand the cursor the way the pre-fix advance-then-redrive
  // loop did.
  const stillDueExhausted = approvalRequests.listRecoveryDue(new Date().toISOString(), PAGE_SIZE * 3);
  assert.equal(
    stillDueExhausted.filter((record) => record.state === "recovery_exhausted").length,
    0,
    "exhausted records must leave the automatic recovery scan entirely",
  );
  assert.ok(stillDueExhausted.length === 0, "all seeded records are exhausted; the due scan must be empty");

  // ── Full-page progress: seed a NEW full page of genuinely DUE records and
  //    verify one scan claims/changes every one of them (progress invariant).┐
  for (let i = 0; i < PAGE_SIZE; i++) {
    const id = `pol_due_${i}`;
    approvalRequests.create({
      approvalId: id,
      kind: "tool",
      workspaceSessionId: "ws-pages",
      origin: "direct_mcp",
      principalId: "p1",
      ownerContextId: "v2:context:owner-a",
      approvalKey: "edit",
      operationHash: `hash-due-${i}`,
      commandDigest: `digest-due-${i}`,
      waiterKey: `operation:due-${i}`,
      title: `due ${i}`,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    } as never);
    approvalRequests.markDeliveryPending(id, "ws-pages");
    database.sqlite
      .prepare("update approval_presentations set recovery_deadline_at = ? where approval_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), id);
  }
  const duePage = approvalRequests.listRecoveryDue(new Date().toISOString(), PAGE_SIZE);
  assert.equal(duePage.length, PAGE_SIZE, "a full page of due records must be returned");
  for (const presentation of duePage) {
    const outcome = approvalRequests.claimAndRecoverPresentation({
      approvalId: presentation.approvalId,
      // K18-023: monotonic integer revision CAS.
      expectedRevision: presentation.presentationRevision,
      now: new Date().toISOString(),
      maximumAttempts: MAX_ATTEMPTS,
    });
    assert.equal(outcome.result, "redriven", `due record ${presentation.approvalId} must be claimed exactly once`);
  }
  // The next scan sees none of them due again: deadlines moved forward.
  const reDue = approvalRequests.listRecoveryDue(new Date().toISOString(), PAGE_SIZE * 2);
  assert.equal(reDue.length, 0, "claimed due records must not stay due for the next scan (progress invariant)");

  // ── Expired approvals: recovery must report approval_expired, not redrive. ─
  approvalRequests.create({
    approvalId: "pol_expired_recovery",
    kind: "tool",
    workspaceSessionId: "ws-pages",
    origin: "direct_mcp",
    principalId: "p1",
    ownerContextId: "v2:context:owner-a",
    approvalKey: "edit",
    operationHash: "hash-exp",
    commandDigest: "digest-exp",
    waiterKey: "operation:exp",
    title: "expired",
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  } as never);
  approvalRequests.markDeliveryPending("pol_expired_recovery", "ws-pages");
  const expiredPresentation = approvalRequests.getPresentation("pol_expired_recovery")!;
  database.sqlite
    .prepare("update approval_presentations set recovery_deadline_at = ? where approval_id = ?")
    .run(new Date(Date.now() - 60_000).toISOString(), "pol_expired_recovery");
  const expiredOutcome = approvalRequests.claimAndRecoverPresentation({
    approvalId: "pol_expired_recovery",
    expectedRevision: expiredPresentation.presentationRevision, // K18-023: integer CAS
    now: new Date().toISOString(),
    maximumAttempts: MAX_ATTEMPTS,
  });
  assert.equal(expiredOutcome.result, "approval_expired",
    "recovery must never re-drive past the approval's own expiry");

  // ── CAS admission: a stale caller revision cannot double-claim. ───────────
  approvalRequests.create({
    approvalId: "pol_cas",
    kind: "tool",
    workspaceSessionId: "ws-pages",
    origin: "direct_mcp",
    principalId: "p1",
    ownerContextId: "v2:context:owner-a",
    approvalKey: "edit",
    operationHash: "hash-cas",
    commandDigest: "digest-cas",
    waiterKey: "operation:cas",
    title: "cas",
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  } as never);
  approvalRequests.markDeliveryPending("pol_cas", "ws-pages");
  database.sqlite
    .prepare("update approval_presentations set recovery_deadline_at = ? where approval_id = ?")
    .run(new Date(Date.now() - 60_000).toISOString(), "pol_cas");
  const casPresentation = approvalRequests.getPresentation("pol_cas")!;
  const firstClaim = approvalRequests.claimAndRecoverPresentation({
    approvalId: "pol_cas",
    expectedRevision: casPresentation.presentationRevision, // K18-023: integer CAS
    now: new Date().toISOString(),
    maximumAttempts: MAX_ATTEMPTS,
  });
  assert.equal(firstClaim.result, "redriven");
  // The same stale revision must NOT claim again: presentation_revision advanced.
  const secondClaim = approvalRequests.claimAndRecoverPresentation({
    approvalId: "pol_cas",
    expectedRevision: casPresentation.presentationRevision, // stale monotonic revision must NOT claim again
    now: new Date().toISOString(),
    maximumAttempts: MAX_ATTEMPTS,
  });
  assert.notEqual(secondClaim.result, "redriven",
    "a stale revision must never re-drive the same due record (K17-003 CAS)");

  // ── K17-022 supplement: takeover fences the previous presentation. ───────
  approvalRequests.create({
    approvalId: "pol_takeover",
    kind: "tool",
    workspaceSessionId: "ws-pages",
    origin: "direct_mcp",
    principalId: "p1",
    ownerContextId: "v2:context:owner-a",
    approvalKey: "edit",
    operationHash: "hash-takeover",
    commandDigest: "digest-takeover",
    waiterKey: "operation:takeover",
    title: "takeover",
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  } as never);
  approvalRequests.markDeliveryPending("pol_takeover", "ws-pages");
  const takeoverPreDelivery = approvalRequests.getPresentation("pol_takeover")!.deliveryCorrelationId!;
  const presented = approvalRequests.reportPresentation({
    approvalId: "pol_takeover",
    workspaceSessionId: "ws-pages",
    reviewerContextId: "global-recovery:mcp-app",
    uiGeneration: "mcp-app-gen-1",
    deliveryCorrelationId: takeoverPreDelivery,
  });
  assert.equal(presented.ok, true, "MCP App presents first");
  const takeoverPresentation = approvalRequests.getPresentation("pol_takeover")!;
  const takeoverDelivery = takeoverPresentation.deliveryCorrelationId!;
  const takeover = approvalRequests.takeoverPresentation({
    approvalId: "pol_takeover",
    expectedDeliveryCorrelationId: takeoverDelivery,
    // K18-022: exact caller-observed monotonic revision — required, no default.
    expectedPresentationRevision: takeoverPresentation.presentationRevision,
    targetReviewerContextId: "global-recovery:owner-cli",
    reason: "MCP App became inaccessible",
  });
  assert.ok(takeover.ok, JSON.stringify(takeover));
  // The OLD surface can no longer report or acknowledge: correlation rotated
  // and the reviewer context rebound.
  const staleAck = approvalRequests.acknowledgePresentation({
    approvalId: "pol_takeover",
    workspaceSessionId: "ws-pages",
    reviewerContextId: "global-recovery:mcp-app",
    uiGeneration: "mcp-app-gen-1",
    deliveryCorrelationId: takeoverDelivery,
    presentationCorrelationId: presented.ok ? presented.presentation.presentationCorrelationId! : "x",
  });
  assert.equal(staleAck.ok, false, "the fenced MCP App must not acknowledge after takeover");
  // The NEW surface can present, acknowledge, and decide.
  const newDelivery = approvalRequests.getPresentation("pol_takeover")!.deliveryCorrelationId!;
  const newPresented = approvalRequests.reportPresentation({
    approvalId: "pol_takeover",
    workspaceSessionId: "ws-pages",
    reviewerContextId: "global-recovery:owner-cli",
    uiGeneration: "owner-cli-gen-1",
    deliveryCorrelationId: newDelivery,
  });
  assert.equal(newPresented.ok, true, "owner CLI presents after takeover");
  const acknowledged = approvalRequests.acknowledgePresentation({
    approvalId: "pol_takeover",
    workspaceSessionId: "ws-pages",
    reviewerContextId: "global-recovery:owner-cli",
    uiGeneration: "owner-cli-gen-1",
    deliveryCorrelationId: newDelivery,
    presentationCorrelationId: newPresented.ok ? newPresented.presentation.presentationCorrelationId! : "x",
  });
  assert.equal(acknowledged.ok, true, "owner CLI acknowledges after takeover");
  // Takeover preserves the approval expiry: never extends authorization.
  const afterTakeover = approvalRequests.getPresentation("pol_takeover");
  assert.ok(afterTakeover);
  assert.equal(afterTakeover.decisionCommittedAt, undefined);
  assert.ok(afterTakeover.recoveryDeadlineAt === undefined || Date.parse(afterTakeover.recoveryDeadlineAt) <= Date.parse(new Date(Date.now() + 60 * 60_000).toISOString()),
    "takeover must not extend the authorization window");

  console.log("approval-recovery-pages.test.ts: all assertions passed");
} finally {
  approvalRequests.close();
  database.close();
  rmSync(root, { recursive: true, force: true });
}
