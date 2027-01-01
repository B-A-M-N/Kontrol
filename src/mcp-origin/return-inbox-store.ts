/**
 * Durable per-origin return inbox store (P0-3, P0-4, P0-5, P1, Corrective Review B/F/G).
 *
 * State machine:
 *   available -> claimed (claimGeneration++) -> acknowledged -> resolved
 *   (or transferred / superseded / cancelled / quarantined)
 *
 * Critical invariants (Corrective Review B):
 * - The inbox is the SOLE authoritative MCP editing clock; generic 60s
 *   dispatcher reaps exclude `mcp_origin`.
 * - Renewal (`renewDeliveryClaim`) is strictly discriminated from acquisition
 *   and NEVER falls through to fresh claim/generation advance on expiry or mismatch.
 * - Time (`nowMs`) is read AFTER acquiring the SQLite IMMEDIATE write lock.
 * - Acquire, renew, ACK, resolve, and reap validate live `work_sessions`,
 *   `mcp_client_origins`, and `continuations` inside ONE immediate transaction,
 *   and throw on any partial write failure to guarantee full rollback.
 * - Stale `available` items whose underlying continuation was superseded or
 *   completed are rejected AND reconciled so executable work is NEVER returned.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, lt } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  continuations,
  mcpClientOrigins,
  originReturnInbox,
  workSessions,
  type OriginReturnInboxRow,
} from "../db/schema.js";
import type {
  OriginReturnDelivery,
  OriginReturnDeliveryKind,
  OriginReturnDeliveryStatus,
  ReturnInboxMetrics,
} from "./types.js";
import { isMigrationConflictBlocked } from "./migration-conflicts.js";
import { evaluateAdmissionExecutionEligibility } from "./admission-reservations.js";

/** Default editing lease duration (separate from 60s dispatcher claim). */
export const DEFAULT_ORIGIN_EDITING_LEASE_MS = 15 * 60_000;
export const MAX_ORIGIN_EDITING_LEASE_MS = 60 * 60_000;

const NON_ACTIONABLE_SESSION_STATUSES = new Set([
  "completed",
  "approved",
  "rejected",
  "cancelled",
  "failed",
  "failed_protocol",
  "cancelling",
]);

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function buildOriginClaimOwner(originId: string, originGeneration: number, claimGeneration: number): string {
  return `origin:${originId}:g${originGeneration}:c${claimGeneration}`;
}

function rowToDelivery(row: OriginReturnInboxRow): OriginReturnDelivery {
  return {
    id: row.id,
    kind: row.kind as OriginReturnDeliveryKind,
    workSessionId: row.workSessionId,
    workspaceSessionId: row.workspaceSessionId,
    continuationId: row.continuationId ?? undefined,
    feedbackId: row.feedbackId ?? undefined,
    sourceSubmissionId: row.sourceSubmissionId ?? undefined,
    reviewEpoch: row.reviewEpoch,
    verdict: row.verdict,
    destinationOriginId: row.destinationOriginId,
    destinationGeneration: row.destinationGeneration,
    transferId: row.transferId ?? undefined,
    status: row.status as OriginReturnDeliveryStatus,
    claimGeneration: row.claimGeneration,
    claimedByOriginId: row.claimedByOriginId ?? undefined,
    claimedAt: row.claimedAt ?? undefined,
    claimExpiresAt: row.claimExpiresAt ?? undefined,
    acknowledgedAt: row.acknowledgedAt ?? undefined,
    resolvedAt: row.resolvedAt ?? undefined,
    resultingSubmissionId: row.resultingSubmissionId ?? undefined,
    allowedNextActions: parseStringArray(row.allowedNextActionsJson),
    requiredActions: parseStringArray(row.requiredActionsJson),
    promptRef: row.promptRef ?? undefined,
    snapshotKind: row.snapshotKind ?? undefined,
    snapshotRef: row.snapshotRef ?? undefined,
    reviewedDiffHash: row.reviewedDiffHash ?? undefined,
    summaryText: row.summaryText ?? undefined,
    wakeAttempts: row.wakeAttempts,
    wakeFailures: row.wakeFailures,
    lastWakeError: row.lastWakeError ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

class AtomicLeaseRollbackError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AtomicLeaseRollbackError";
  }
}

export interface EnqueueContinuationDeliveryInput {
  workSessionId: string;
  workspaceSessionId: string;
  continuationId: string;
  feedbackId: string;
  sourceSubmissionId?: string;
  reviewEpoch: number;
  verdict: string;
  destinationOriginId: string;
  destinationGeneration: number;
  transferId?: string;
  allowedNextActions?: string[];
  requiredActions?: string[];
  promptRef?: string;
  snapshotKind?: string;
  snapshotRef?: string;
  reviewedDiffHash?: string;
  summaryText?: string;
  initialClaimGeneration?: number;
}

export interface EnqueueTerminalNoticeInput {
  workSessionId: string;
  workspaceSessionId: string;
  feedbackId?: string;
  sourceSubmissionId?: string;
  reviewEpoch: number;
  verdict: "approve" | "reject" | "cancelled";
  destinationOriginId: string;
  destinationGeneration: number;
  snapshotKind?: string;
  snapshotRef?: string;
  reviewedDiffHash?: string;
  summaryText?: string;
}

export type ClaimDeliveryResult =
  | { ok: true; delivery: OriginReturnDelivery; replayed: boolean }
  | {
      ok: false;
      code:
        | "not_found"
        | "origin_mismatch"
        | "origin_inactive"
        | "session_not_actionable"
        | "continuation_not_actionable"
        | "migration_conflict_quarantined"
        | "transferred"
        | "cancelled"
        | "already_resolved"
        | "claim_conflict"
        | "claim_expired"
        | "generation_mismatch"
        | "renewal_requires_expected_generation"
        | "terminal_notice_not_claimable";
      message: string;
    };

export function createOriginReturnInboxStore(db: DatabaseHandle) {
  function get(deliveryId: string): OriginReturnDelivery | undefined {
    const row = db.db.select().from(originReturnInbox).where(eq(originReturnInbox.id, deliveryId)).get();
    return row ? rowToDelivery(row) : undefined;
  }

  function getByContinuationAndDestination(
    continuationId: string,
    destinationOriginId: string,
    destinationGeneration: number,
  ): OriginReturnDelivery | undefined {
    const row = db.db.select().from(originReturnInbox)
      .where(and(
        eq(originReturnInbox.continuationId, continuationId),
        eq(originReturnInbox.destinationOriginId, destinationOriginId),
        eq(originReturnInbox.destinationGeneration, destinationGeneration),
      ))
      .get();
    return row ? rowToDelivery(row) : undefined;
  }

  function getActiveForContinuation(continuationId: string): OriginReturnDelivery | undefined {
    const row = db.db.select().from(originReturnInbox)
      .where(and(
        eq(originReturnInbox.continuationId, continuationId),
        inArray(originReturnInbox.status, ["available", "claimed", "acknowledged"]),
      ))
      .orderBy(asc(originReturnInbox.reviewEpoch), asc(originReturnInbox.id))
      .limit(1)
      .get();
    return row ? rowToDelivery(row) : undefined;
  }

  function listForSession(workSessionId: string): OriginReturnDelivery[] {
    return db.db.select().from(originReturnInbox)
      .where(eq(originReturnInbox.workSessionId, workSessionId))
      .orderBy(asc(originReturnInbox.reviewEpoch), asc(originReturnInbox.id))
      .all()
      .map(rowToDelivery);
  }

  function listRecoverableForOrigin(originId: string, destinationGeneration: number): OriginReturnDelivery[] {
    return db.db.select().from(originReturnInbox)
      .where(and(
        eq(originReturnInbox.destinationOriginId, originId),
        eq(originReturnInbox.destinationGeneration, destinationGeneration),
        inArray(originReturnInbox.status, ["available", "claimed", "acknowledged"]),
      ))
      .orderBy(asc(originReturnInbox.reviewEpoch), asc(originReturnInbox.id))
      .all()
      .map(rowToDelivery);
  }

  function hasUnresolvedMigrationConflict(workSessionId: string): boolean {
    return isMigrationConflictBlocked(db, { sessionId: workSessionId });
  }

  function enqueueContinuationDelivery(input: EnqueueContinuationDeliveryInput): OriginReturnDelivery {
    const existing = getByContinuationAndDestination(
      input.continuationId,
      input.destinationOriginId,
      input.destinationGeneration,
    );
    if (existing) return existing;

    const now = new Date().toISOString();
    const id = `odlv_${randomUUID()}`;
    // Preserve monotonic claim generation across repair so a recreated inbox
    // row NEVER reuses an older claim generation number (Corrective Review B).
    let initGen = input.initialClaimGeneration ?? 0;
    const contRow = db.db.select({ claimGeneration: continuations.claimGeneration })
      .from(continuations)
      .where(eq(continuations.id, input.continuationId))
      .get();
    if (contRow && contRow.claimGeneration > initGen) {
      initGen = contRow.claimGeneration;
    }

    db.db.insert(originReturnInbox).values({
      id,
      kind: "continuation",
      workSessionId: input.workSessionId,
      workspaceSessionId: input.workspaceSessionId,
      continuationId: input.continuationId,
      feedbackId: input.feedbackId,
      sourceSubmissionId: input.sourceSubmissionId ?? null,
      reviewEpoch: input.reviewEpoch,
      verdict: input.verdict,
      destinationOriginId: input.destinationOriginId,
      destinationGeneration: input.destinationGeneration,
      transferId: input.transferId ?? null,
      status: "available",
      claimGeneration: initGen,
      claimedByOriginId: null,
      claimedAt: null,
      claimExpiresAt: null,
      acknowledgedAt: null,
      resolvedAt: null,
      resultingSubmissionId: null,
      allowedNextActionsJson: JSON.stringify(input.allowedNextActions ?? []),
      requiredActionsJson: JSON.stringify(input.requiredActions ?? []),
      promptRef: input.promptRef ?? input.continuationId,
      snapshotKind: input.snapshotKind ?? null,
      snapshotRef: input.snapshotRef ?? null,
      reviewedDiffHash: input.reviewedDiffHash ?? null,
      summaryText: input.summaryText ?? null,
      wakeAttempts: 0,
      wakeFailures: 0,
      lastWakeError: null,
      createdAt: now,
      updatedAt: now,
    }).run();
    return get(id)!;
  }

  function enqueueTerminalNotice(input: EnqueueTerminalNoticeInput): OriginReturnDelivery {
    const existing = db.sqlite.prepare(`
      select * from origin_return_inbox
       where kind = 'terminal_notice'
         and work_session_id = ?
         and coalesce(feedback_id, verdict) = ?
         and destination_origin_id = ?
         and destination_generation = ?
       limit 1
    `).get(
      input.workSessionId,
      input.feedbackId ?? input.verdict,
      input.destinationOriginId,
      input.destinationGeneration,
    ) as Record<string, unknown> | undefined;
    if (existing?.id) return get(String(existing.id))!;

    const now = new Date().toISOString();
    const id = `odlv_${randomUUID()}`;
    db.db.insert(originReturnInbox).values({
      id,
      kind: "terminal_notice",
      workSessionId: input.workSessionId,
      workspaceSessionId: input.workspaceSessionId,
      continuationId: null,
      feedbackId: input.feedbackId ?? null,
      sourceSubmissionId: input.sourceSubmissionId ?? null,
      reviewEpoch: input.reviewEpoch,
      verdict: input.verdict,
      destinationOriginId: input.destinationOriginId,
      destinationGeneration: input.destinationGeneration,
      transferId: null,
      status: "available",
      claimGeneration: 0,
      claimedByOriginId: null,
      claimedAt: null,
      claimExpiresAt: null,
      acknowledgedAt: null,
      resolvedAt: null,
      resultingSubmissionId: null,
      allowedNextActionsJson: "[]",
      requiredActionsJson: "[]",
      promptRef: null,
      snapshotKind: input.snapshotKind ?? null,
      snapshotRef: input.snapshotRef ?? null,
      reviewedDiffHash: input.reviewedDiffHash ?? null,
      summaryText: input.summaryText ?? null,
      wakeAttempts: 0,
      wakeFailures: 0,
      lastWakeError: null,
      createdAt: now,
      updatedAt: now,
    }).run();
    return get(id)!;
  }

  /**
   * Shared live-state verification inside an active immediate SQLite transaction.
   * Reconciles stale inbox rows when the underlying continuation or session is
   * no longer actionable so executable work is NEVER returned from a stale row.
   */
  function validateLiveActionableContextTx(
    row: OriginReturnInboxRow,
    originId: string,
    originGeneration: number,
    nowIso: string,
  ): { ok: true; continuation: typeof continuations.$inferSelect } | Extract<ClaimDeliveryResult, { ok: false }> {
    if (row.kind !== "continuation" || !row.continuationId) {
      return {
        ok: false,
        code: "terminal_notice_not_claimable",
        message: `Delivery ${row.id} is a terminal_notice; acknowledge it via acknowledge_review_work instead of claiming.`,
      };
    }
    if (hasUnresolvedMigrationConflict(row.workSessionId)) {
      return {
        ok: false,
        code: "migration_conflict_quarantined",
        message: `Session ${row.workSessionId} has unresolved duplicate-continuation migration conflicts; owner reconciliation required.`,
      };
    }
    const admissionEligibility = evaluateAdmissionExecutionEligibility(db, row.workSessionId);
    if (!admissionEligibility.allowed) {
      return {
        ok: false,
        code: "session_not_actionable",
        message: `admission_quarantined (${admissionEligibility.reason}): ${admissionEligibility.detail}`,
      };
    }
    const sess = db.db.select().from(workSessions).where(eq(workSessions.id, row.workSessionId)).get();
    if (!sess || NON_ACTIONABLE_SESSION_STATUSES.has(sess.status)) {
      db.db.update(originReturnInbox)
        .set({ status: "cancelled", claimedByOriginId: null, claimExpiresAt: null, updatedAt: nowIso })
        .where(eq(originReturnInbox.id, row.id))
        .run();
      return {
        ok: false,
        code: "session_not_actionable",
        message: `Work session ${row.workSessionId} is ${sess?.status ?? "missing"} and no longer actionable.`,
      };
    }
    if (sess.workspaceSessionId !== row.workspaceSessionId) {
      return {
        ok: false,
        code: "session_not_actionable",
        message: `Delivery ${row.id} workspace mismatch with work session ${row.workSessionId}.`,
      };
    }
    const expectedActiveOrigin = sess.activeOriginId ?? sess.authorOriginId;
    if (expectedActiveOrigin !== originId || (sess.activeOriginGeneration !== null && sess.activeOriginGeneration !== originGeneration)) {
      return {
        ok: false,
        code: "origin_mismatch",
        message: `Origin ${originId} (gen ${originGeneration}) is not the active assignee of work session ${row.workSessionId}.`,
      };
    }
    const originRow = db.db.select().from(mcpClientOrigins).where(eq(mcpClientOrigins.id, originId)).get();
    if (
      !originRow
      || originRow.status !== "active"
      || originRow.bindingGeneration !== originGeneration
      || originRow.workSessionId !== row.workSessionId
      || originRow.workspaceSessionId !== row.workspaceSessionId
    ) {
      return {
        ok: false,
        code: originRow?.status === "transferred" ? "transferred" : "origin_inactive",
        message: `Origin ${originId} (gen ${originGeneration}) is ${originRow?.status ?? "missing"} or mismatched.`,
      };
    }
    const cont = db.db.select().from(continuations).where(eq(continuations.id, row.continuationId)).get();
    if (!cont) {
      db.db.update(originReturnInbox)
        .set({ status: "superseded", claimedByOriginId: null, claimExpiresAt: null, updatedAt: nowIso })
        .where(eq(originReturnInbox.id, row.id))
        .run();
      return {
        ok: false,
        code: "continuation_not_actionable",
        message: `Underlying continuation ${row.continuationId} no longer exists; stale delivery reconciled.`,
      };
    }
    if (cont.migrationConflictGroup) {
      return {
        ok: false,
        code: "migration_conflict_quarantined",
        message: `Continuation ${cont.id} is quarantined pending migration conflict reconciliation.`,
      };
    }
    if (cont.status === "superseded" || cont.status === "completed" || cont.status === "reconciliation_required" || cont.verdict !== "changes_requested") {
      const reconciledStatus: OriginReturnDeliveryStatus = cont.status === "completed" ? "resolved" : "superseded";
      db.db.update(originReturnInbox)
        .set({
          status: reconciledStatus,
          claimedByOriginId: null,
          claimExpiresAt: null,
          resultingSubmissionId: cont.resultingSubmissionId ?? row.resultingSubmissionId,
          updatedAt: nowIso,
        })
        .where(eq(originReturnInbox.id, row.id))
        .run();
      return {
        ok: false,
        code: "continuation_not_actionable",
        message: `Continuation ${cont.id} is ${cont.status}; stale inbox delivery reconciled to ${reconciledStatus}.`,
      };
    }
    if (
      cont.sessionId !== row.workSessionId
      || (row.feedbackId && cont.reviewId !== row.feedbackId)
      || cont.targetKind !== "mcp_origin"
      || cont.targetOriginId !== originId
      || cont.targetOriginGeneration !== originGeneration
    ) {
      return {
        ok: false,
        code: "origin_mismatch",
        message: `Continuation ${cont.id} target binding does not match origin ${originId} (gen ${originGeneration}).`,
      };
    }
    return { ok: true, continuation: cont };
  }

  /**
   * Dedicated editing-lease renewal (Corrective Review B):
   * - Requires explicit `expectedClaimGeneration`.
   * - Reads clock AFTER acquiring IMMEDIATE write lock.
   * - NEVER falls through to fresh claim / generation advance on expiry or mismatch.
   * - Atomically updates BOTH `origin_return_inbox` AND `continuations` in one
   *   transaction, throwing to roll back if either row fails exact CAS.
   */
  function renewDeliveryClaim(input: {
    deliveryId: string;
    originId: string;
    originGeneration: number;
    expectedClaimGeneration?: number;
    leaseMs?: number;
    nowMs?: () => number;
  }): ClaimDeliveryResult {
    if (input.expectedClaimGeneration === undefined || !Number.isSafeInteger(input.expectedClaimGeneration) || input.expectedClaimGeneration < 1) {
      return {
        ok: false,
        code: "renewal_requires_expected_generation",
        message: "Lease renewal requires an explicit expectedClaimGeneration >= 1.",
      };
    }
    const leaseMs = Math.min(Math.max(input.leaseMs ?? DEFAULT_ORIGIN_EDITING_LEASE_MS, 5_000), MAX_ORIGIN_EDITING_LEASE_MS);
    try {
      return db.sqlite.transaction((): ClaimDeliveryResult => {
        const nowMs = input.nowMs ? input.nowMs() : Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const expiresIso = new Date(nowMs + leaseMs).toISOString();

        const row = db.db.select().from(originReturnInbox).where(eq(originReturnInbox.id, input.deliveryId)).get();
        if (!row) return { ok: false, code: "not_found", message: `Delivery ${input.deliveryId} not found.` };
        if (row.status === "transferred") return { ok: false, code: "transferred", message: `Delivery ${input.deliveryId} was transferred.` };
        if (row.status === "cancelled" || row.status === "superseded") return { ok: false, code: "cancelled", message: `Delivery ${input.deliveryId} is ${row.status}.` };
        if (row.status === "resolved") return { ok: false, code: "already_resolved", message: `Delivery ${input.deliveryId} is already resolved.` };
        if (row.destinationOriginId !== input.originId || row.destinationGeneration !== input.originGeneration) {
          return { ok: false, code: "origin_mismatch", message: `Delivery ${input.deliveryId} belongs to another origin or generation.` };
        }
        if (row.status !== "claimed" && row.status !== "acknowledged") {
          return { ok: false, code: "claim_conflict", message: `Cannot renew delivery ${input.deliveryId} in status ${row.status}; acquire a claim first.` };
        }
        if (row.claimedByOriginId !== input.originId) {
          return { ok: false, code: "claim_conflict", message: `Delivery ${input.deliveryId} is claimed by another origin.` };
        }
        if (row.claimGeneration !== input.expectedClaimGeneration) {
          return {
            ok: false,
            code: "generation_mismatch",
            message: `Renewal generation mismatch (expected ${input.expectedClaimGeneration}, current ${row.claimGeneration}).`,
          };
        }
        if (!row.claimExpiresAt || Date.parse(row.claimExpiresAt) <= nowMs) {
          return {
            ok: false,
            code: "claim_expired",
            message: `Claim generation ${row.claimGeneration} on delivery ${input.deliveryId} has already expired; acquire a fresh claim explicitly.`,
          };
        }

        const live = validateLiveActionableContextTx(row, input.originId, input.originGeneration, nowIso);
        if (!live.ok) return live;
        const expectedOwner = buildOriginClaimOwner(input.originId, input.originGeneration, row.claimGeneration);
        if (
          live.continuation.status !== "claimed"
          || live.continuation.claimGeneration !== row.claimGeneration
          || live.continuation.claimOwner !== expectedOwner
        ) {
          return {
            ok: false,
            code: "claim_conflict",
            message: `Underlying continuation ${live.continuation.id} claim state diverged (status=${live.continuation.status}, gen=${live.continuation.claimGeneration}).`,
          };
        }

        const updatedInbox = db.db.update(originReturnInbox)
          .set({ claimExpiresAt: expiresIso, updatedAt: nowIso })
          .where(and(
            eq(originReturnInbox.id, row.id),
            eq(originReturnInbox.status, row.status),
            eq(originReturnInbox.claimGeneration, row.claimGeneration),
            eq(originReturnInbox.claimedByOriginId, input.originId),
            eq(originReturnInbox.claimExpiresAt, row.claimExpiresAt),
          ))
          .run();
        if (updatedInbox.changes !== 1) {
          throw new AtomicLeaseRollbackError("claim_conflict", "Inbox row changed concurrently during lease renewal.");
        }

        const updatedCont = db.db.update(continuations)
          .set({ claimExpiresAt: expiresIso })
          .where(and(
            eq(continuations.id, live.continuation.id),
            eq(continuations.status, "claimed"),
            eq(continuations.claimGeneration, row.claimGeneration),
            eq(continuations.claimOwner, expectedOwner),
          ))
          .run();
        if (updatedCont.changes !== 1) {
          throw new AtomicLeaseRollbackError("claim_conflict", "Continuation row changed concurrently during lease renewal; rolled back inbox update.");
        }

        return { ok: true, delivery: get(row.id)!, replayed: false };
      }).immediate();
    } catch (err) {
      if (err instanceof AtomicLeaseRollbackError) {
        return { ok: false, code: "claim_conflict", message: err.message };
      }
      throw err;
    }
  }

  /**
   * Compare-and-swap claim on one eligible continuation delivery.
   * - Branches strictly to `renewDeliveryClaim` when `renew === true` BEFORE
   *   any freshness/reclaim logic (never falling through on expiry/mismatch!).
   * - Validates live session, origin, and continuation inside ONE immediate tx.
   * - Updates BOTH `origin_return_inbox` and `continuations` atomically,
   *   throwing to roll back if either CAS fails.
   */
  function claimDelivery(input: {
    deliveryId: string;
    originId: string;
    originGeneration: number;
    leaseMs?: number;
    renew?: boolean;
    expectedClaimGeneration?: number;
    nowMs?: () => number;
  }): ClaimDeliveryResult {
    if (input.renew) {
      return renewDeliveryClaim(input);
    }
    const leaseMs = Math.min(Math.max(input.leaseMs ?? DEFAULT_ORIGIN_EDITING_LEASE_MS, 5_000), MAX_ORIGIN_EDITING_LEASE_MS);

    try {
      return db.sqlite.transaction((): ClaimDeliveryResult => {
        const nowMs = input.nowMs ? input.nowMs() : Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const expiresIso = new Date(nowMs + leaseMs).toISOString();

        const row = db.db.select().from(originReturnInbox).where(eq(originReturnInbox.id, input.deliveryId)).get();
        if (!row) return { ok: false, code: "not_found", message: `Delivery ${input.deliveryId} not found.` };
        if (row.status === "transferred") {
          return { ok: false, code: "transferred", message: `Delivery ${input.deliveryId} was transferred.` };
        }
        if (row.status === "cancelled" || row.status === "superseded") {
          return { ok: false, code: "cancelled", message: `Delivery ${input.deliveryId} is ${row.status}.` };
        }
        if (row.status === "resolved") {
          return { ok: false, code: "already_resolved", message: `Delivery ${input.deliveryId} is already resolved.` };
        }
        if (row.destinationOriginId !== input.originId || row.destinationGeneration !== input.originGeneration) {
          return {
            ok: false,
            code: "origin_mismatch",
            message: `Delivery ${input.deliveryId} is addressed to a different origin or generation.`,
          };
        }

        const live = validateLiveActionableContextTx(row, input.originId, input.originGeneration, nowIso);
        if (!live.ok) return live;

        const claimExpired = Boolean(
          (row.status === "claimed" || row.status === "acknowledged")
          && row.claimExpiresAt
          && Date.parse(row.claimExpiresAt) <= nowMs,
        );

        // Idempotent replay for the exact active owner while unexpired.
        if (!claimExpired && (row.status === "claimed" || row.status === "acknowledged")) {
          if (row.claimedByOriginId !== input.originId) {
            return { ok: false, code: "claim_conflict", message: `Delivery ${input.deliveryId} is already claimed.` };
          }
          if (input.expectedClaimGeneration !== undefined && row.claimGeneration !== input.expectedClaimGeneration) {
            return {
              ok: false,
              code: "generation_mismatch",
              message: `Claim generation mismatch (expected ${input.expectedClaimGeneration}, current ${row.claimGeneration}).`,
            };
          }
          return { ok: true, delivery: rowToDelivery(row), replayed: true };
        }

        if (row.status !== "available" && !claimExpired) {
          return { ok: false, code: "claim_conflict", message: `Delivery ${input.deliveryId} is in status ${row.status}.` };
        }

        // Monotonic next generation across both inbox and continuation.
        const nextClaimGen = Math.max(row.claimGeneration, live.continuation.claimGeneration ?? 0) + 1;
        const nextOwner = buildOriginClaimOwner(input.originId, input.originGeneration, nextClaimGen);

        const updatedInbox = db.db.update(originReturnInbox)
          .set({
            status: "claimed",
            claimGeneration: nextClaimGen,
            claimedByOriginId: input.originId,
            claimedAt: nowIso,
            claimExpiresAt: expiresIso,
            acknowledgedAt: null,
            updatedAt: nowIso,
          })
          .where(and(
            eq(originReturnInbox.id, row.id),
            eq(originReturnInbox.status, row.status),
            eq(originReturnInbox.claimGeneration, row.claimGeneration),
            eq(originReturnInbox.destinationOriginId, input.originId),
            eq(originReturnInbox.destinationGeneration, input.originGeneration),
          ))
          .run();
        if (updatedInbox.changes !== 1) {
          throw new AtomicLeaseRollbackError("claim_conflict", `Concurrent claim won delivery ${input.deliveryId}.`);
        }

        const updatedCont = db.db.update(continuations)
          .set({
            status: "claimed",
            claimOwner: nextOwner,
            claimedAt: nowIso,
            claimGeneration: nextClaimGen,
            claimExpiresAt: expiresIso,
          })
          .where(and(
            eq(continuations.id, live.continuation.id),
            eq(continuations.status, live.continuation.status),
            eq(continuations.claimGeneration, live.continuation.claimGeneration ?? 0),
          ))
          .run();
        if (updatedCont.changes !== 1) {
          throw new AtomicLeaseRollbackError("claim_conflict", `Continuation ${live.continuation.id} changed concurrently during claim; rolled back inbox update.`);
        }

        return { ok: true, delivery: get(row.id)!, replayed: false };
      }).immediate();
    } catch (err) {
      if (err instanceof AtomicLeaseRollbackError) {
        return { ok: false, code: "claim_conflict", message: err.message };
      }
      throw err;
    }
  }

  /**
   * Acknowledge receipt of a claimed delivery (or a terminal notice).
   * Acknowledgement NEVER resolves a corrective continuation; only a committed
   * replacement submission resolves it.
   */
  function acknowledgeDelivery(input: {
    deliveryId: string;
    originId: string;
    originGeneration: number;
    claimGeneration?: number;
    nowMs?: () => number;
  }):
    | { ok: true; delivery: OriginReturnDelivery; alreadyAcknowledged: boolean }
    | { ok: false; code: "not_found" | "origin_mismatch" | "origin_inactive" | "session_not_actionable" | "continuation_not_actionable" | "migration_conflict_quarantined" | "transferred" | "cancelled" | "invalid_status" | "claim_expired" | "generation_mismatch"; message: string } {
    return db.sqlite.transaction(() => {
      const nowMs = input.nowMs ? input.nowMs() : Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const row = db.db.select().from(originReturnInbox).where(eq(originReturnInbox.id, input.deliveryId)).get();
      if (!row) return { ok: false as const, code: "not_found" as const, message: `Delivery ${input.deliveryId} not found.` };
      if (row.status === "transferred") {
        return { ok: false as const, code: "transferred" as const, message: `Delivery ${input.deliveryId} was transferred; acknowledgement rejected.` };
      }
      if (row.status === "cancelled" || row.status === "superseded") {
        return { ok: false as const, code: "cancelled" as const, message: `Delivery ${input.deliveryId} is ${row.status}.` };
      }
      if (row.destinationOriginId !== input.originId || row.destinationGeneration !== input.originGeneration) {
        return { ok: false as const, code: "origin_mismatch" as const, message: `Delivery ${input.deliveryId} belongs to a different origin or generation.` };
      }

      // Terminal notices stay on their distinct acknowledgement path (available -> resolved).
      if (row.kind === "terminal_notice") {
        if (row.status === "resolved" || row.status === "acknowledged") {
          return { ok: true as const, delivery: rowToDelivery(row), alreadyAcknowledged: true };
        }
        const updated = db.db.update(originReturnInbox)
          .set({
            status: "resolved",
            acknowledgedAt: nowIso,
            resolvedAt: nowIso,
            updatedAt: nowIso,
          })
          .where(and(
            eq(originReturnInbox.id, row.id),
            eq(originReturnInbox.status, row.status),
            eq(originReturnInbox.destinationOriginId, input.originId),
            eq(originReturnInbox.destinationGeneration, input.originGeneration),
          ))
          .run();
        if (updated.changes !== 1) {
          return { ok: false as const, code: "invalid_status" as const, message: "Terminal notice changed concurrently." };
        }
        return { ok: true as const, delivery: get(row.id)!, alreadyAcknowledged: false };
      }

      const live = validateLiveActionableContextTx(row, input.originId, input.originGeneration, nowIso);
      if (!live.ok) {
        return { ok: false as const, code: live.code as "origin_mismatch" | "origin_inactive" | "session_not_actionable" | "continuation_not_actionable" | "migration_conflict_quarantined" | "transferred", message: live.message };
      }

      if (row.status === "acknowledged") {
        if (row.claimedByOriginId !== input.originId) {
          return { ok: false as const, code: "origin_mismatch" as const, message: "Acknowledged by another origin." };
        }
        if (input.claimGeneration !== undefined && row.claimGeneration !== input.claimGeneration) {
          return {
            ok: false as const,
            code: "generation_mismatch" as const,
            message: `Claim generation mismatch (expected ${input.claimGeneration}, current ${row.claimGeneration}).`,
          };
        }
        return { ok: true as const, delivery: rowToDelivery(row), alreadyAcknowledged: true };
      }

      if (row.status !== "claimed") {
        return {
          ok: false as const,
          code: "invalid_status" as const,
          message: `Delivery ${input.deliveryId} is ${row.status}; claim it before acknowledging.`,
        };
      }
      if (row.claimedByOriginId !== input.originId) {
        return { ok: false as const, code: "origin_mismatch" as const, message: `Delivery ${input.deliveryId} is claimed by another origin.` };
      }
      if (input.claimGeneration === undefined || row.claimGeneration !== input.claimGeneration) {
        return {
          ok: false as const,
          code: "generation_mismatch" as const,
          message: `Acknowledgement requires exact active claimGeneration ${row.claimGeneration} (got ${input.claimGeneration ?? "none"}).`,
        };
      }
      if (!row.claimExpiresAt || Date.parse(row.claimExpiresAt) <= nowMs) {
        return {
          ok: false as const,
          code: "claim_expired" as const,
          message: `Claim generation ${row.claimGeneration} on delivery ${input.deliveryId} has expired; reclaim before acknowledging.`,
        };
      }
      const expectedOwner = buildOriginClaimOwner(input.originId, input.originGeneration, row.claimGeneration);
      if (live.continuation.status !== "claimed" || live.continuation.claimGeneration !== row.claimGeneration || live.continuation.claimOwner !== expectedOwner) {
        return {
          ok: false as const,
          code: "invalid_status" as const,
          message: `Underlying continuation ${live.continuation.id} claim state diverged.`,
        };
      }

      const updated = db.db.update(originReturnInbox)
        .set({
          status: "acknowledged",
          acknowledgedAt: nowIso,
          updatedAt: nowIso,
        })
        .where(and(
          eq(originReturnInbox.id, row.id),
          eq(originReturnInbox.status, "claimed"),
          eq(originReturnInbox.claimGeneration, input.claimGeneration),
          eq(originReturnInbox.claimedByOriginId, input.originId),
          eq(originReturnInbox.claimExpiresAt, row.claimExpiresAt),
        ))
        .run();
      if (updated.changes !== 1) {
        return { ok: false as const, code: "invalid_status" as const, message: "Delivery changed concurrently during acknowledgement." };
      }
      return { ok: true as const, delivery: get(row.id)!, alreadyAcknowledged: false };
    }).immediate();
  }

  /**
   * Resolve a claimed/acknowledged continuation delivery atomically inside the
   * replacement submission transaction.
   */
  function resolveForSubmission(input: {
    continuationId: string;
    originId: string;
    originGeneration: number;
    claimGeneration: number;
    resultingSubmissionId: string;
    nowMs?: () => number;
  }): { ok: true; delivery: OriginReturnDelivery } | { ok: false; code: string; message: string } {
    const nowMs = input.nowMs ? input.nowMs() : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const row = db.db.select().from(originReturnInbox)
      .where(and(
        eq(originReturnInbox.continuationId, input.continuationId),
        eq(originReturnInbox.destinationOriginId, input.originId),
        eq(originReturnInbox.destinationGeneration, input.originGeneration),
      ))
      .get();
    if (!row) {
      return {
        ok: false,
        code: "delivery_not_found",
        message: `No return delivery found for continuation ${input.continuationId} and origin ${input.originId} (gen ${input.originGeneration}).`,
      };
    }
    if (row.status === "resolved") {
      if (row.resultingSubmissionId === input.resultingSubmissionId) {
        return { ok: true, delivery: rowToDelivery(row) };
      }
      return { ok: false, code: "already_resolved", message: `Delivery ${row.id} is already resolved by submission ${row.resultingSubmissionId}.` };
    }
    if (row.status === "transferred") {
      return { ok: false, code: "transferred", message: `Delivery ${row.id} was transferred to another origin.` };
    }
    if (row.status === "cancelled" || row.status === "superseded") {
      return { ok: false, code: "cancelled", message: `Delivery ${row.id} is ${row.status}.` };
    }
    if (row.status !== "claimed" && row.status !== "acknowledged") {
      return { ok: false, code: "not_claimed", message: `Delivery ${row.id} is ${row.status}; claim it before submitting a revision.` };
    }
    if (row.claimedByOriginId !== input.originId || row.claimGeneration !== input.claimGeneration) {
      return {
        ok: false,
        code: "claim_generation_mismatch",
        message: `Delivery ${row.id} claim mismatch (expected origin ${row.claimedByOriginId ?? "none"} gen ${row.claimGeneration}).`,
      };
    }
    if (!row.claimExpiresAt || Date.parse(row.claimExpiresAt) <= nowMs) {
      return {
        ok: false,
        code: "claim_expired",
        message: `Editing lease for delivery ${row.id} (claim generation ${row.claimGeneration}) has expired; reclaim before submitting.`,
      };
    }
    const updated = db.db.update(originReturnInbox)
      .set({
        status: "resolved",
        resolvedAt: nowIso,
        resultingSubmissionId: input.resultingSubmissionId,
        updatedAt: nowIso,
      })
      .where(and(
        eq(originReturnInbox.id, row.id),
        eq(originReturnInbox.status, row.status),
        eq(originReturnInbox.claimGeneration, input.claimGeneration),
        eq(originReturnInbox.claimedByOriginId, input.originId),
        eq(originReturnInbox.claimExpiresAt, row.claimExpiresAt),
      ))
      .run();
    if (updated.changes !== 1) {
      return { ok: false, code: "concurrent_conflict", message: `Delivery ${row.id} changed concurrently.` };
    }
    return { ok: true, delivery: get(row.id)! };
  }

  /**
   * Atomic dual-row fenced expiry scan (Corrective Review B):
   * Each expired row is reaped in its own IMMEDIATE transaction with exact
   * (status, claimGeneration, claimedByOriginId, claimExpiresAt) predicates on
   * BOTH `origin_return_inbox` and `continuations`, rolling back if either side
   * fails exact CAS. Monotonic `claim_generation` is preserved (never reset to 0).
   */
  function reapExpiredClaims(
    nowMsInput?: number,
    hooks?: { onBeforeUpdate?: (delivery: OriginReturnDelivery) => void },
  ): number {
    const scanNowMs = nowMsInput ?? Date.now();
    const scanNowIso = new Date(scanNowMs).toISOString();
    const candidates = db.db.select().from(originReturnInbox)
      .where(and(
        inArray(originReturnInbox.status, ["claimed", "acknowledged"]),
        lt(originReturnInbox.claimExpiresAt, scanNowIso),
      ))
      .all();
    let reaped = 0;
    for (const candidate of candidates) {
      if (!candidate.claimExpiresAt || Date.parse(candidate.claimExpiresAt) > scanNowMs) continue;
      hooks?.onBeforeUpdate?.(rowToDelivery(candidate));
      try {
        const didReap = db.sqlite.transaction((): boolean => {
          const liveNowMs = nowMsInput ?? Date.now();
          const liveNowIso = new Date(liveNowMs).toISOString();
          const current = db.db.select().from(originReturnInbox).where(eq(originReturnInbox.id, candidate.id)).get();
          if (
            !current
            || (current.status !== "claimed" && current.status !== "acknowledged")
            || current.claimGeneration !== candidate.claimGeneration
            || current.claimedByOriginId !== candidate.claimedByOriginId
            || current.claimExpiresAt !== candidate.claimExpiresAt
            || !current.claimExpiresAt
            || Date.parse(current.claimExpiresAt) > liveNowMs
          ) {
            return false;
          }

          const updatedInbox = db.db.update(originReturnInbox)
            .set({
              status: "available",
              claimedByOriginId: null,
              claimedAt: null,
              claimExpiresAt: null,
              acknowledgedAt: null,
              updatedAt: liveNowIso,
            })
            .where(and(
              eq(originReturnInbox.id, current.id),
              eq(originReturnInbox.status, current.status),
              eq(originReturnInbox.claimGeneration, current.claimGeneration),
              eq(originReturnInbox.claimExpiresAt, current.claimExpiresAt),
            ))
            .run();
          if (updatedInbox.changes !== 1) return false;

          if (current.continuationId) {
            const expectedOwner = current.claimedByOriginId
              ? buildOriginClaimOwner(current.claimedByOriginId, current.destinationGeneration, current.claimGeneration)
              : undefined;
            const contPredicates = [
              eq(continuations.id, current.continuationId),
              eq(continuations.status, "claimed"),
              eq(continuations.claimGeneration, current.claimGeneration),
            ];
            if (expectedOwner) contPredicates.push(eq(continuations.claimOwner, expectedOwner));
            const updatedCont = db.db.update(continuations)
              .set({ status: "pending", claimOwner: null, claimedAt: null, claimExpiresAt: null })
              .where(and(...contPredicates))
              .run();
            if (updatedCont.changes !== 1) {
              throw new AtomicLeaseRollbackError("reap_cas_mismatch", "Continuation changed concurrently during expiry reap.");
            }
          }
          return true;
        }).immediate();
        if (didReap) reaped += 1;
      } catch (err) {
        if (err instanceof AtomicLeaseRollbackError) continue;
        throw err;
      }
    }
    return reaped;
  }

  function transferOpenDeliveries(input: {
    workSessionId: string;
    fromOriginId: string;
    toOriginId: string;
    toOriginGeneration: number;
    transferId: string;
  }): number {
    const nowIso = new Date().toISOString();
    const runInner = (): number => {
      const openRows = db.db.select().from(originReturnInbox)
        .where(and(
          eq(originReturnInbox.workSessionId, input.workSessionId),
          eq(originReturnInbox.destinationOriginId, input.fromOriginId),
          eq(originReturnInbox.kind, "continuation"),
          inArray(originReturnInbox.status, ["available", "claimed", "acknowledged"]),
        ))
        .all();
      let moved = 0;
      for (const row of openRows) {
        const fenced = db.db.update(originReturnInbox)
          .set({
            status: "transferred",
            transferId: input.transferId,
            claimedByOriginId: null,
            claimExpiresAt: null,
            updatedAt: nowIso,
          })
          .where(and(
            eq(originReturnInbox.id, row.id),
            eq(originReturnInbox.status, row.status),
            eq(originReturnInbox.claimGeneration, row.claimGeneration),
          ))
          .run();
        if (fenced.changes !== 1) continue;
        if (row.continuationId && row.feedbackId) {
          enqueueContinuationDelivery({
            workSessionId: row.workSessionId,
            workspaceSessionId: row.workspaceSessionId,
            continuationId: row.continuationId,
            feedbackId: row.feedbackId,
            sourceSubmissionId: row.sourceSubmissionId ?? undefined,
            reviewEpoch: row.reviewEpoch,
            verdict: row.verdict,
            destinationOriginId: input.toOriginId,
            destinationGeneration: input.toOriginGeneration,
            transferId: input.transferId,
            allowedNextActions: parseStringArray(row.allowedNextActionsJson),
            requiredActions: parseStringArray(row.requiredActionsJson),
            promptRef: row.promptRef ?? undefined,
            snapshotKind: row.snapshotKind ?? undefined,
            snapshotRef: row.snapshotRef ?? undefined,
            reviewedDiffHash: row.reviewedDiffHash ?? undefined,
            summaryText: row.summaryText ?? undefined,
            initialClaimGeneration: row.claimGeneration,
          });
          db.db.update(continuations)
            .set({
              status: "pending",
              claimOwner: null,
              claimedAt: null,
              claimExpiresAt: null,
              targetKind: "mcp_origin",
              targetOriginId: input.toOriginId,
              targetOriginGeneration: input.toOriginGeneration,
              transferId: input.transferId,
            })
            .where(and(
              eq(continuations.id, row.continuationId),
              inArray(continuations.status, ["pending", "claimed"]),
            ))
            .run();
        }
        moved += 1;
      }
      return moved;
    };
    return db.sqlite.inTransaction ? runInner() : db.sqlite.transaction(runInner).immediate();
  }

  /**
   * Corrective Review F: Fence active inbox claims IMMEDIATELY on entering
   * `cancelling`, WITHOUT emitting a terminal `cancelled` notice until
   * `finalizeCancellation` actually commits terminal `cancelled` status!
   */
  function fenceForCancelling(workSessionId: string): number {
    const nowIso = new Date().toISOString();
    const runInner = (): number => {
      const updated = db.db.update(originReturnInbox)
        .set({
          status: "cancelled",
          claimedByOriginId: null,
          claimExpiresAt: null,
          updatedAt: nowIso,
        })
        .where(and(
          eq(originReturnInbox.workSessionId, workSessionId),
          eq(originReturnInbox.kind, "continuation"),
          inArray(originReturnInbox.status, ["available", "claimed", "acknowledged"]),
        ))
        .run();
      return updated.changes;
    };
    return db.sqlite.inTransaction ? runInner() : db.sqlite.transaction(runInner).immediate();
  }

  /**
   * Corrective Review F: Emit ONE replayable `cancelled` terminal notice ONLY
   * when the session actually reaches terminal `cancelled` status inside
   * `finalizeCancellation()`.
   */
  function enqueueCancelledTerminalNotice(workSessionId: string, reason?: string): OriginReturnDelivery | undefined {
    const runInner = (): OriginReturnDelivery | undefined => {
      fenceForCancelling(workSessionId);
      const sess = db.db.select({
        workspaceSessionId: workSessions.workspaceSessionId,
        reviewEpoch: workSessions.reviewEpoch,
        activeOriginId: workSessions.activeOriginId,
        authorOriginId: workSessions.authorOriginId,
        activeOriginGeneration: workSessions.activeOriginGeneration,
      }).from(workSessions).where(eq(workSessions.id, workSessionId)).get();
      const targetOriginId = sess?.activeOriginId ?? sess?.authorOriginId;
      if (!sess || !targetOriginId) return undefined;
      return enqueueTerminalNotice({
        workSessionId,
        workspaceSessionId: sess.workspaceSessionId,
        reviewEpoch: sess.reviewEpoch ?? 0,
        verdict: "cancelled",
        destinationOriginId: targetOriginId,
        destinationGeneration: sess.activeOriginGeneration ?? 1,
        summaryText: reason ?? "Work session cancelled.",
      });
    };
    return db.sqlite.inTransaction ? runInner() : db.sqlite.transaction(runInner).immediate();
  }

  /** Legacy helper combining fencing + terminal notice for immediate-cancel tests. */
  function cancelForSession(workSessionId: string, reason?: string): number {
    const fenced = fenceForCancelling(workSessionId);
    enqueueCancelledTerminalNotice(workSessionId, reason);
    return fenced;
  }

  function recordWakeAttempt(deliveryId: string, ok: boolean, error?: string): void {
    const nowIso = new Date().toISOString();
    if (ok) {
      db.sqlite.prepare(`
        update origin_return_inbox
           set wake_attempts = wake_attempts + 1,
               updated_at = ?
         where id = ?
      `).run(nowIso, deliveryId);
    } else {
      db.sqlite.prepare(`
        update origin_return_inbox
           set wake_attempts = wake_attempts + 1,
               wake_failures = wake_failures + 1,
               last_wake_error = ?,
               updated_at = ?
         where id = ?
      `).run((error ?? "wake_failed").slice(0, 500), nowIso, deliveryId);
    }
  }

  /**
   * Startup/disconnect/expiry reconciliation (P0-3 #3 & Corrective Review B/D):
   * Optionally scoped to one `workSessionId` so operator redrive counts stay
   * strictly scoped. Never called inside read-only `resume_review_work`.
   */
  function reconcileActionableContinuations(opts?: { workSessionId?: string; nowMs?: number }): {
    repaired: number;
    quarantined: number;
    expiredClaimsReaped: number;
  } {
    const expiredClaimsReaped = reapExpiredClaims(opts?.nowMs);
    let repaired = 0;
    let quarantined = 0;
    const sessionFilter = opts?.workSessionId ? "and c.session_id = ?" : "";
    const params = opts?.workSessionId ? [opts.workSessionId] : [];
    const rows = db.sqlite.prepare(`
      select c.id as contId,
             c.session_id as sessionId,
             c.review_id as feedbackId,
             c.review_epoch as reviewEpoch,
             c.verdict as verdict,
             c.status as contStatus,
             c.claim_generation as contClaimGeneration,
             c.migration_conflict_group as migrationConflictGroup,
             c.target_kind as targetKind,
             c.target_origin_id as targetOriginId,
             c.target_origin_generation as targetOriginGeneration,
             c.source_submission_id as sourceSubmissionId,
             c.transfer_id as transferId,
             c.required_actions_json as requiredActionsJson,
             c.allowed_next_actions_json as allowedNextActionsJson,
             c.reviewed_diff_hash as reviewedDiffHash,
             c.feedback_summary as feedbackSummary,
             ws.workspace_session_id as workspaceSessionId,
             ws.status as sessionStatus,
             ws.active_origin_id as activeOriginId,
             ws.active_origin_generation as activeOriginGeneration
        from continuations c
        join work_sessions ws on ws.id = c.session_id
       where c.verdict = 'changes_requested'
         and c.status in ('pending', 'claimed')
         and ws.status not in ('completed', 'approved', 'rejected', 'cancelled', 'failed', 'failed_protocol', 'cancelling')
         ${sessionFilter}
    `).all(...params) as Array<Record<string, unknown>>;

    for (const row of rows) {
      const contId = String(row.contId);
      if (row.migrationConflictGroup) {
        quarantined += 1;
        continue;
      }
      const targetKind = String(row.targetKind ?? "legacy_unknown");
      if (targetKind === "mcp_origin") {
        const destOriginId = (row.targetOriginId ?? row.activeOriginId) as string | null;
        const destGen = Number(row.targetOriginGeneration ?? row.activeOriginGeneration ?? 1);
        if (!destOriginId) {
          quarantined += 1;
          continue;
        }
        const existing = getByContinuationAndDestination(contId, destOriginId, destGen);
        if (!existing) {
          db.sqlite.transaction(() => {
            // Re-read inside immediate transaction to serialize repair against
            // concurrent transfer, cancel, and resubmission.
            const liveCont = db.db.select().from(continuations).where(eq(continuations.id, contId)).get();
            if (!liveCont || (liveCont.status !== "pending" && liveCont.status !== "claimed")) return;
            if (liveCont.targetOriginId && (liveCont.targetOriginId !== destOriginId || liveCont.targetOriginGeneration !== destGen)) return;
            enqueueContinuationDelivery({
              workSessionId: String(row.sessionId),
              workspaceSessionId: String(row.workspaceSessionId),
              continuationId: contId,
              feedbackId: String(row.feedbackId),
              sourceSubmissionId: row.sourceSubmissionId ? String(row.sourceSubmissionId) : undefined,
              reviewEpoch: Number(row.reviewEpoch ?? 1),
              verdict: String(row.verdict),
              destinationOriginId: destOriginId,
              destinationGeneration: destGen,
              transferId: row.transferId ? String(row.transferId) : undefined,
              requiredActions: parseStringArray(row.requiredActionsJson as string | undefined),
              allowedNextActions: parseStringArray(row.allowedNextActionsJson as string | undefined),
              promptRef: contId,
              reviewedDiffHash: row.reviewedDiffHash ? String(row.reviewedDiffHash) : undefined,
              summaryText: row.feedbackSummary ? String(row.feedbackSummary) : undefined,
              initialClaimGeneration: Number(liveCont.claimGeneration ?? row.contClaimGeneration ?? 0),
            });
            repaired += 1;
          }).immediate();
        }
      } else if (targetKind === "legacy_unknown") {
        const existing = db.db.select().from(originReturnInbox)
          .where(eq(originReturnInbox.continuationId, contId))
          .get();
        if (!existing) {
          const nowIso = new Date().toISOString();
          db.db.insert(originReturnInbox).values({
            id: `odlv_${randomUUID()}`,
            kind: "continuation",
            workSessionId: String(row.sessionId),
            workspaceSessionId: String(row.workspaceSessionId),
            continuationId: contId,
            feedbackId: String(row.feedbackId),
            sourceSubmissionId: row.sourceSubmissionId ? String(row.sourceSubmissionId) : null,
            reviewEpoch: Number(row.reviewEpoch ?? 1),
            verdict: String(row.verdict),
            destinationOriginId: "quarantined:legacy_unknown",
            destinationGeneration: 0,
            transferId: null,
            status: "quarantined",
            claimGeneration: Number(row.contClaimGeneration ?? 0),
            claimedByOriginId: null,
            claimedAt: null,
            claimExpiresAt: null,
            acknowledgedAt: null,
            resolvedAt: null,
            resultingSubmissionId: null,
            allowedNextActionsJson: String(row.allowedNextActionsJson ?? "[]"),
            requiredActionsJson: String(row.requiredActionsJson ?? "[]"),
            promptRef: contId,
            snapshotKind: null,
            snapshotRef: null,
            reviewedDiffHash: row.reviewedDiffHash ? String(row.reviewedDiffHash) : null,
            summaryText: "Pre-migration continuation has no verified return target; owner reconciliation required.",
            wakeAttempts: 0,
            wakeFailures: 0,
            lastWakeError: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          }).run();
          quarantined += 1;
        }
      }
    }
    return { repaired, quarantined, expiredClaimsReaped };
  }

  /**
   * Scoped return-inbox metrics (Corrective Review G #3):
   * Joins pendingWithoutDelivery on exact (destination_origin_id, destination_generation)
   * and scopes every query to `workspaceSessionIds` when provided.
   */
  function getMetrics(opts?: { nowMs?: number; workspaceSessionIds?: readonly string[] }): ReturnInboxMetrics {
    const nowMs = opts?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const wsIds = opts?.workspaceSessionIds;
    if (wsIds && wsIds.length === 0) {
      return {
        oldestUnclaimedCorrectionAgeMs: null,
        unclaimedCorrectionCount: 0,
        expiredClaimCount: 0,
        unavailableOriginCount: 0,
        deliveryRetryCount: 0,
        unexpectedAcpFallbackCount: 0,
        terminalWithLiveObligationCount: 0,
        pendingWithoutDeliveryCount: 0,
        quarantinedCount: 0,
      };
    }
    const wsInClause = (col: string) => wsIds ? `and ${col} in (${wsIds.map(() => "?").join(",")})` : "";
    const wsParams = wsIds ? [...wsIds] : [];

    const unclaimed = db.sqlite.prepare(`
      select count(*) as cnt, min(created_at) as oldest
        from origin_return_inbox
       where kind = 'continuation' and status = 'available' ${wsInClause("workspace_session_id")}
    `).get(...wsParams) as { cnt: number; oldest: string | null };
    const expired = db.sqlite.prepare(`
      select count(*) as cnt
        from origin_return_inbox
       where status in ('claimed', 'acknowledged') and claim_expires_at is not null and claim_expires_at <= ? ${wsInClause("workspace_session_id")}
    `).get(nowIso, ...wsParams) as { cnt: number };
    const unavailableOrigins = db.sqlite.prepare(`
      select count(*) as cnt
        from mcp_client_origins
       where status in ('reconnect_requires_rebind', 'revoked') ${wsInClause("workspace_session_id")}
    `).get(...wsParams) as { cnt: number };
    const retries = db.sqlite.prepare(`
      select coalesce(sum(wake_failures), 0) as cnt from origin_return_inbox
       where 1=1 ${wsInClause("workspace_session_id")}
    `).get(...wsParams) as { cnt: number };
    const unexpectedAcpFallbacks = db.sqlite.prepare(`
      select count(*) as cnt
        from event_log el
        left join work_sessions ws on ws.id = el.session_id
       where el.type = 'continuation.dispatch_failed'
         and (
           json_extract(el.payload, '$.reason') = 'Original ACP run not found'
           or json_extract(el.payload, '$.unexpectedTargetFallback') = 1
         )
         ${wsInClause("coalesce(el.workspace_session_id, ws.workspace_session_id)")}
    `).get(...wsParams) as { cnt: number };
    const terminalWithLive = db.sqlite.prepare(`
      select count(*) as cnt
        from continuations c
        join work_sessions ws on ws.id = c.session_id
       where ws.status in ('completed', 'approved', 'rejected', 'cancelled', 'failed', 'failed_protocol')
         and c.status in ('pending', 'claimed', 'dispatched')
         ${wsInClause("ws.workspace_session_id")}
    `).get(...wsParams) as { cnt: number };
    const pendingWithoutDelivery = db.sqlite.prepare(`
      select count(*) as cnt
        from continuations c
        join work_sessions ws on ws.id = c.session_id
       where c.verdict = 'changes_requested'
         and c.status in ('pending', 'claimed')
         and c.target_kind = 'mcp_origin'
         and c.migration_conflict_group is null
         and ws.status not in ('completed', 'approved', 'rejected', 'cancelled', 'failed', 'failed_protocol', 'cancelling')
         ${wsInClause("ws.workspace_session_id")}
         and not exists (
           select 1 from origin_return_inbox i
            where i.continuation_id = c.id
              and i.destination_origin_id = coalesce(c.target_origin_id, ws.active_origin_id)
              and i.destination_generation = coalesce(c.target_origin_generation, ws.active_origin_generation, 1)
              and i.status in ('available', 'claimed', 'acknowledged')
         )
    `).get(...wsParams) as { cnt: number };
    const quarantined = db.sqlite.prepare(`
      select count(*) as cnt from origin_return_inbox
       where status = 'quarantined' ${wsInClause("workspace_session_id")}
    `).get(...wsParams) as { cnt: number };

    const oldestMs = unclaimed.oldest ? Math.max(0, nowMs - Date.parse(unclaimed.oldest)) : null;
    return {
      oldestUnclaimedCorrectionAgeMs: Number.isFinite(oldestMs ?? NaN) ? oldestMs : null,
      unclaimedCorrectionCount: Number(unclaimed.cnt ?? 0),
      expiredClaimCount: Number(expired.cnt ?? 0),
      unavailableOriginCount: Number(unavailableOrigins.cnt ?? 0),
      deliveryRetryCount: Number(retries.cnt ?? 0),
      unexpectedAcpFallbackCount: Number(unexpectedAcpFallbacks.cnt ?? 0),
      terminalWithLiveObligationCount: Number(terminalWithLive.cnt ?? 0),
      pendingWithoutDeliveryCount: Number(pendingWithoutDelivery.cnt ?? 0),
      quarantinedCount: Number(quarantined.cnt ?? 0),
    };
  }

  return {
    get,
    getByContinuationAndDestination,
    getActiveForContinuation,
    listForSession,
    listRecoverableForOrigin,
    hasUnresolvedMigrationConflict,
    enqueueContinuationDelivery,
    enqueueTerminalNotice,
    claimDelivery,
    renewDeliveryClaim,
    acknowledgeDelivery,
    resolveForSubmission,
    reapExpiredClaims,
    transferOpenDeliveries,
    fenceForCancelling,
    enqueueCancelledTerminalNotice,
    cancelForSession,
    recordWakeAttempt,
    reconcileActionableContinuations,
    getMetrics,
  };
}

export type OriginReturnInboxStore = ReturnType<typeof createOriginReturnInboxStore>;
