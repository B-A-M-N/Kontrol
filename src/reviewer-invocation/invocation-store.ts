/**
 * Durable ReviewerInvocation store & atomic 6-stage lifecycle (K-WAKE-003..005).
 *
 * Stages:
 *   pending -> dispatched -> accepted -> picked_up -> inspecting -> settled
 *
 * Scheduled pull transitions directly from pending -> picked_up without
 * fabricating dispatched/accepted timestamps. HTTP 200 acceptance never sets
 * picked_up_at; packet read never sets settled_at.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewerInvocations, type ReviewerInvocationRow } from "../db/schema.js";
import {
  WATCHDOG_DEFAULTS,
  type ExternalReviewerEnrollment,
  type ReviewerContextPolicy,
  type ReviewerInvocation,
  type ReviewerInvocationDeliveryReceipt,
  type ReviewerInvocationMode,
  type ReviewerInvocationProtocol,
  type ReviewerInvocationPurpose,
  type ReviewerInvocationState,
  type ReviewerTransport,
} from "./types.js";

const CLAIMABLE_STATES: readonly ReviewerInvocationState[] = [
  "pending",
  "dispatched",
  "accepted",
] as const;

const ACTIVE_CLAIMED_STATES: readonly ReviewerInvocationState[] = [
  "picked_up",
  "inspecting",
] as const;

const TERMINAL_STATES: readonly ReviewerInvocationState[] = [
  "settled",
  "expired",
  "superseded",
  "cancelled",
] as const;

function rowToInvocation(row: ReviewerInvocationRow): ReviewerInvocation {
  let deliveryReceipt: ReviewerInvocationDeliveryReceipt | undefined;
  if (row.deliveryReceiptJson) {
    try {
      deliveryReceipt = JSON.parse(row.deliveryReceiptJson) as ReviewerInvocationDeliveryReceipt;
    } catch { /* ignore malformed */ }
  }
  return {
    id: row.id,
    routeId: row.routeId,
    routeEpoch: row.routeEpoch,
    ...(row.handoffId ? { handoffId: row.handoffId } : {}),
    workSessionId: row.workSessionId,
    workspaceSessionId: row.workspaceSessionId,
    ...(row.submissionId ? { submissionId: row.submissionId } : {}),
    ...(row.reviewEpoch !== null && row.reviewEpoch !== undefined ? { reviewEpoch: row.reviewEpoch } : {}),
    ...(row.packetSha256 ? { packetSha256: row.packetSha256 } : {}),
    protocol: row.protocol as ReviewerInvocationProtocol,
    purpose: row.purpose as ReviewerInvocationPurpose,
    ...(row.enrollmentId ? { enrollmentId: row.enrollmentId } : {}),
    invocationMode: row.invocationMode as ReviewerInvocationMode,
    transport: row.transport as ReviewerTransport,
    contextPolicy: row.contextPolicy as ReviewerContextPolicy,
    state: row.state as ReviewerInvocationState,
    revision: row.revision,
    ...(row.claimedByPrincipalId ? { claimedByPrincipalId: row.claimedByPrincipalId } : {}),
    ...(row.claimedByEnrollmentId ? { claimedByEnrollmentId: row.claimedByEnrollmentId } : {}),
    ...(row.claimLeaseExpiresAt ? { claimLeaseExpiresAt: row.claimLeaseExpiresAt } : {}),
    ...(row.claimFencingToken ? { claimFencingToken: row.claimFencingToken } : {}),
    ...(row.externalExecutionId ? { externalExecutionId: row.externalExecutionId } : {}),
    ...(row.externalSessionUrl ? { externalSessionUrl: row.externalSessionUrl } : {}),
    ...(deliveryReceipt ? { deliveryReceipt } : {}),
    ...(row.blockerCode ? { blockerCode: row.blockerCode } : {}),
    ...(row.blockerReason ? { blockerReason: row.blockerReason } : {}),
    ...(row.dispatchedAt ? { dispatchedAt: row.dispatchedAt } : {}),
    ...(row.acceptedAt ? { acceptedAt: row.acceptedAt } : {}),
    ...(row.pickedUpAt ? { pickedUpAt: row.pickedUpAt } : {}),
    ...(row.inspectingAt ? { inspectingAt: row.inspectingAt } : {}),
    ...(row.settledAt ? { settledAt: row.settledAt } : {}),
    ...(row.pickupDeadlineAt ? { pickupDeadlineAt: row.pickupDeadlineAt } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export interface CreateInvocationInput {
  id?: string;
  routeId: string;
  routeEpoch: number;
  handoffId?: string;
  workSessionId: string;
  workspaceSessionId: string;
  submissionId?: string;
  reviewEpoch?: number;
  packetSha256?: string;
  protocol?: ReviewerInvocationProtocol;
  purpose?: ReviewerInvocationPurpose;
  enrollmentId?: string;
  invocationMode: ReviewerInvocationMode;
  transport: ReviewerTransport;
  contextPolicy: ReviewerContextPolicy;
  pickupDeadlineAt?: string;
}

export class ReviewerInvocationStore {
  constructor(private readonly db: DatabaseHandle) {}

  /**
   * Idempotently create or return the existing active invocation for a given
   * `(handoffId, routeEpoch)`. Guarantees duplicate triggers never produce two
   * logical reviews for one handoff.
   */
  createOrGet(input: CreateInvocationInput, now = new Date()): { invocation: ReviewerInvocation; created: boolean } {
    return this.db.sqlite.transaction(() => {
      if (input.handoffId) {
        const existing = this.db.sqlite.prepare(`
          select * from reviewer_invocations
           where handoff_id = ? and route_epoch = ?
             and state not in ('superseded', 'cancelled', 'expired')
           limit 1
        `).get(input.handoffId, input.routeEpoch) as Record<string, unknown> | undefined;
        if (existing) {
          const loaded = this.get(String(existing.id));
          if (loaded) return { invocation: loaded, created: false };
        }
      }
      const id = input.id?.trim() || `inv_${randomUUID()}`;
      const nowIso = now.toISOString();
      const defaultDeadlineMs = input.invocationMode === "scheduled_pull"
        ? WATCHDOG_DEFAULTS.scheduledPickupDeadlineMs
        : WATCHDOG_DEFAULTS.eventPickupDeadlineMs;
      const pickupDeadlineAt = input.pickupDeadlineAt ?? new Date(now.getTime() + defaultDeadlineMs).toISOString();

      this.db.db.insert(reviewerInvocations).values({
        id,
        routeId: input.routeId,
        routeEpoch: input.routeEpoch,
        handoffId: input.handoffId ?? null,
        workSessionId: input.workSessionId,
        workspaceSessionId: input.workspaceSessionId,
        submissionId: input.submissionId ?? null,
        reviewEpoch: input.reviewEpoch ?? null,
        packetSha256: input.packetSha256 ?? null,
        protocol: input.protocol ?? "kontrol.review-browser-prompt.v1",
        purpose: input.purpose ?? "review_loop",
        enrollmentId: input.enrollmentId ?? null,
        invocationMode: input.invocationMode,
        transport: input.transport,
        contextPolicy: input.contextPolicy,
        state: "pending",
        revision: 1,
        pickupDeadlineAt,
        createdAt: nowIso,
        updatedAt: nowIso,
      }).run();

      return { invocation: this.get(id)!, created: true };
    })();
  }

  get(id: string): ReviewerInvocation | undefined {
    const row = this.db.db.select().from(reviewerInvocations)
      .where(eq(reviewerInvocations.id, id))
      .get();
    return row ? rowToInvocation(row) : undefined;
  }

  listByWorkSession(workSessionId: string): ReviewerInvocation[] {
    return this.db.db.select().from(reviewerInvocations)
      .where(eq(reviewerInvocations.workSessionId, workSessionId))
      .all()
      .map(rowToInvocation);
  }

  markDispatched(
    id: string,
    receipt: ReviewerInvocationDeliveryReceipt,
    now = new Date(),
  ): ReviewerInvocation | undefined {
    const existing = this.get(id);
    if (!existing || existing.state !== "pending") return undefined;
    const nowIso = now.toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_invocations
         set state = 'dispatched',
             dispatched_at = ?,
             delivery_receipt_json = ?,
             revision = revision + 1,
             updated_at = ?
       where id = ? and revision = ? and state = 'pending'
    `).run(nowIso, JSON.stringify(receipt), nowIso, id, existing.revision);
    return res.changes > 0 ? this.get(id) : undefined;
  }

  markAccepted(
    id: string,
    receipt: ReviewerInvocationDeliveryReceipt,
    now = new Date(),
  ): ReviewerInvocation | undefined {
    const existing = this.get(id);
    if (!existing || (existing.state !== "pending" && existing.state !== "dispatched")) return undefined;
    const nowIso = now.toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_invocations
         set state = 'accepted',
             dispatched_at = coalesce(dispatched_at, ?),
             accepted_at = ?,
             external_execution_id = coalesce(?, external_execution_id),
             external_session_url = coalesce(?, external_session_url),
             delivery_receipt_json = ?,
             revision = revision + 1,
             updated_at = ?
       where id = ? and revision = ? and state in ('pending', 'dispatched')
    `).run(
      nowIso,
      nowIso,
      receipt.externalExecutionId ?? null,
      receipt.externalSessionUrl ?? null,
      JSON.stringify(receipt),
      nowIso,
      id,
      existing.revision,
    );
    return res.changes > 0 ? this.get(id) : undefined;
  }

  markBlocked(
    id: string,
    state: "blocked_auth" | "blocked_confirmation" | "blocked_quota" | "uncertain",
    blockerCode: string,
    blockerReason: string,
    receipt?: ReviewerInvocationDeliveryReceipt,
    now = new Date(),
  ): ReviewerInvocation | undefined {
    const existing = this.get(id);
    if (!existing || TERMINAL_STATES.includes(existing.state)) return undefined;
    const nowIso = now.toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_invocations
         set state = ?,
             blocker_code = ?,
             blocker_reason = ?,
             delivery_receipt_json = coalesce(?, delivery_receipt_json),
             revision = revision + 1,
             updated_at = ?
       where id = ? and revision = ?
    `).run(
      state,
      blockerCode,
      blockerReason,
      receipt ? JSON.stringify(receipt) : null,
      nowIso,
      id,
      existing.revision,
    );
    return res.changes > 0 ? this.get(id) : undefined;
  }

  /**
   * Atomically claim either a specific invocation (`invocationId`) or the oldest
   * eligible pending/dispatched/accepted invocation authorized for `enrollment`.
   * Guarantees concurrent scheduled + event pickup yields at most ONE active claim.
   */
  claimAtomic(input: {
    enrollment: ExternalReviewerEnrollment;
    principalId: string;
    invocationId?: string;
    leaseMs?: number;
    now?: Date;
  }): { claimed: true; invocation: ReviewerInvocation; fencingToken: string } | { claimed: false; reason: "no_pending_review" | "not_found" | "already_claimed" | "scope_forbidden" | "terminal" } {
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    const leaseExpiresAt = new Date(now.getTime() + (input.leaseMs ?? WATCHDOG_DEFAULTS.claimLeaseMs)).toISOString();

    return this.db.sqlite.transaction(() => {
      let target: ReviewerInvocation | undefined;
      if (input.invocationId) {
        target = this.get(input.invocationId);
        if (!target) return { claimed: false as const, reason: "not_found" as const };
        if (!input.enrollment.allowedWorkspaceIds.includes(target.workspaceSessionId)) {
          return { claimed: false as const, reason: "scope_forbidden" as const };
        }
        if (input.enrollment.allowedRouteIds && !input.enrollment.allowedRouteIds.includes(target.routeId)) {
          return { claimed: false as const, reason: "scope_forbidden" as const };
        }
        if (target.enrollmentId && target.enrollmentId !== input.enrollment.id) {
          return { claimed: false as const, reason: "scope_forbidden" as const };
        }
        if (TERMINAL_STATES.includes(target.state)) {
          return { claimed: false as const, reason: "terminal" as const };
        }
        const isClaimable = CLAIMABLE_STATES.includes(target.state)
          || (ACTIVE_CLAIMED_STATES.includes(target.state)
            && Boolean(target.claimLeaseExpiresAt)
            && Date.parse(target.claimLeaseExpiresAt!) <= now.getTime());
        if (!isClaimable) {
          return { claimed: false as const, reason: "already_claimed" as const };
        }
      } else {
        const candidates = this.db.db.select().from(reviewerInvocations)
          .where(inArray(reviewerInvocations.workspaceSessionId, input.enrollment.allowedWorkspaceIds))
          .all()
          .map(rowToInvocation)
          .filter((inv) => {
            if (input.enrollment.allowedRouteIds && !input.enrollment.allowedRouteIds.includes(inv.routeId)) return false;
            if (inv.enrollmentId && inv.enrollmentId !== input.enrollment.id) return false;
            if (CLAIMABLE_STATES.includes(inv.state)) return true;
            if (ACTIVE_CLAIMED_STATES.includes(inv.state) && inv.claimLeaseExpiresAt && Date.parse(inv.claimLeaseExpiresAt) <= now.getTime()) {
              return true;
            }
            return false;
          })
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        target = candidates[0];
        if (!target) return { claimed: false as const, reason: "no_pending_review" as const };
      }

      const fencingToken = `fence_${randomUUID()}`;
      const res = this.db.sqlite.prepare(`
        update reviewer_invocations
           set state = 'picked_up',
               picked_up_at = ?,
               claimed_by_principal_id = ?,
               claimed_by_enrollment_id = ?,
               claim_lease_expires_at = ?,
               claim_fencing_token = ?,
               revision = revision + 1,
               updated_at = ?
         where id = ? and revision = ?
      `).run(
        nowIso,
        input.principalId,
        input.enrollment.id,
        leaseExpiresAt,
        fencingToken,
        nowIso,
        target.id,
        target.revision,
      );
      if (res.changes === 0) {
        return { claimed: false as const, reason: "already_claimed" as const };
      }
      return { claimed: true as const, invocation: this.get(target.id)!, fencingToken };
    })();
  }

  markInspecting(id: string, fencingToken: string, now = new Date()): ReviewerInvocation | undefined {
    const existing = this.get(id);
    if (!existing || existing.claimFencingToken !== fencingToken) return undefined;
    if (!ACTIVE_CLAIMED_STATES.includes(existing.state)) return undefined;
    if (existing.claimLeaseExpiresAt && Date.parse(existing.claimLeaseExpiresAt) <= now.getTime()) return undefined;
    const nowIso = now.toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_invocations
         set state = 'inspecting',
             inspecting_at = coalesce(inspecting_at, ?),
             revision = revision + 1,
             updated_at = ?
       where id = ? and revision = ? and claim_fencing_token = ?
    `).run(nowIso, nowIso, id, existing.revision, fencingToken);
    return res.changes > 0 ? this.get(id) : undefined;
  }

  renewClaim(id: string, fencingToken: string, leaseMs = WATCHDOG_DEFAULTS.claimLeaseMs, now = new Date()): ReviewerInvocation | undefined {
    const existing = this.get(id);
    if (!existing || existing.claimFencingToken !== fencingToken) return undefined;
    if (!ACTIVE_CLAIMED_STATES.includes(existing.state)) return undefined;
    if (existing.claimLeaseExpiresAt && Date.parse(existing.claimLeaseExpiresAt) <= now.getTime()) return undefined;
    const nowIso = now.toISOString();
    const nextExpiry = new Date(now.getTime() + leaseMs).toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_invocations
         set claim_lease_expires_at = ?,
             revision = revision + 1,
             updated_at = ?
       where id = ? and revision = ? and claim_fencing_token = ?
    `).run(nextExpiry, nowIso, id, existing.revision, fencingToken);
    return res.changes > 0 ? this.get(id) : undefined;
  }

  releaseClaim(id: string, fencingToken: string, now = new Date()): ReviewerInvocation | undefined {
    const existing = this.get(id);
    if (!existing || existing.claimFencingToken !== fencingToken) return undefined;
    if (!ACTIVE_CLAIMED_STATES.includes(existing.state)) return undefined;
    const nowIso = now.toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_invocations
         set state = 'pending',
             claimed_by_principal_id = null,
             claimed_by_enrollment_id = null,
             claim_lease_expires_at = null,
             claim_fencing_token = null,
             revision = revision + 1,
             updated_at = ?
       where id = ? and revision = ? and claim_fencing_token = ?
    `).run(nowIso, id, existing.revision, fencingToken);
    return res.changes > 0 ? this.get(id) : undefined;
  }

  markSettled(id: string, fencingToken: string, now = new Date()): ReviewerInvocation | undefined {
    const existing = this.get(id);
    if (!existing || existing.claimFencingToken !== fencingToken) return undefined;
    if (!ACTIVE_CLAIMED_STATES.includes(existing.state)) return undefined;
    if (existing.claimLeaseExpiresAt && Date.parse(existing.claimLeaseExpiresAt) <= now.getTime()) return undefined;
    const nowIso = now.toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_invocations
         set state = 'settled',
             settled_at = ?,
             revision = revision + 1,
             updated_at = ?
       where id = ? and revision = ? and claim_fencing_token = ?
    `).run(nowIso, nowIso, id, existing.revision, fencingToken);
    return res.changes > 0 ? this.get(id) : undefined;
  }

  supersedeForHandoff(handoffId: string, now = new Date()): number {
    const nowIso = now.toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_invocations
         set state = 'superseded',
             revision = revision + 1,
             updated_at = ?
       where handoff_id = ? and state not in ('settled', 'superseded', 'cancelled')
    `).run(nowIso, handoffId);
    return res.changes;
  }

  fenceForRouteEpoch(routeId: string, currentRouteEpoch: number, now = new Date()): number {
    const nowIso = now.toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_invocations
         set state = 'superseded',
             revision = revision + 1,
             updated_at = ?
       where route_id = ? and route_epoch < ? and state not in ('settled', 'superseded', 'cancelled')
    `).run(nowIso, routeId, currentRouteEpoch);
    return res.changes;
  }

  cancelForWorkSession(workSessionId: string, now = new Date()): number {
    const nowIso = now.toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_invocations
         set state = 'cancelled',
             revision = revision + 1,
             updated_at = ?
       where work_session_id = ? and state not in ('settled', 'superseded', 'cancelled')
    `).run(nowIso, workSessionId);
    return res.changes;
  }

  /**
   * Watchdog sweep: expire unclaimed invocations past pickupDeadlineAt, and
   * expire claimed invocations whose lease elapsed without settlement.
   */
  sweepExpiredWatchdogs(now = new Date()): { expiredIds: string[] } {
    const nowIso = now.toISOString();
    const rows = this.db.sqlite.prepare(`
      select id from reviewer_invocations
       where (state in ('pending', 'dispatched', 'accepted') and pickup_deadline_at is not null and pickup_deadline_at <= ?)
          or (state in ('picked_up', 'inspecting') and claim_lease_expires_at is not null and claim_lease_expires_at <= ?)
    `).all(nowIso, nowIso) as Array<{ id: string }>;
    const expiredIds: string[] = [];
    for (const row of rows) {
      const res = this.db.sqlite.prepare(`
        update reviewer_invocations
           set state = 'expired',
               revision = revision + 1,
               updated_at = ?
         where id = ? and state not in ('settled', 'superseded', 'cancelled', 'expired')
      `).run(nowIso, row.id);
      if (res.changes > 0) expiredIds.push(row.id);
    }
    return { expiredIds };
  }
}
