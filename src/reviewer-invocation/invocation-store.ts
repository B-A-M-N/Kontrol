/**
 * Durable ReviewerInvocation store, atomic lifecycle, settlement receipts,
 * and pre-transmission dispatch attempt log (K-WAKE-003..005, K-WAKE-R2-007/008/009/014/015).
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import {
  reviewerDispatchAttempts,
  reviewerInvocations,
  reviewerInvocationSettlements,
  type ReviewerDispatchAttemptRow,
  type ReviewerInvocationRow,
  type ReviewerInvocationSettlementRow,
} from "../db/schema.js";
import { enrollmentAllowsWorkspace } from "./enrollment-store.js";
import { enqueueExternalWorkflowEvent } from "./external-events.js";
import {
  WATCHDOG_DEFAULTS,
  type ExternalReviewerEnrollment,
  type InvocationResourceKind,
  type InvocationSettlementReceipt,
  type ReviewerContextPolicy,
  type ReviewerDispatchAttempt,
  type ReviewerDispatchAttemptState,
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
    resourceKind: (row.resourceKind || "review") as InvocationResourceKind,
    ...(row.resourceId ? { resourceId: row.resourceId } : {}),
    resourceRevision: row.resourceRevision ?? 1,
    workSessionId: row.workSessionId,
    workspaceSessionId: row.workspaceSessionId,
    ...(row.submissionId ? { submissionId: row.submissionId } : {}),
    ...(row.reviewEpoch !== null && row.reviewEpoch !== undefined ? { reviewEpoch: row.reviewEpoch } : {}),
    ...(row.packetSha256 ? { packetSha256: row.packetSha256 } : {}),
    ...(row.inspectionManifestJson ? { inspectionManifestJson: row.inspectionManifestJson } : {}),
    ...(row.inspectionManifestSha256 ? { inspectionManifestSha256: row.inspectionManifestSha256 } : {}),
    ...(row.requiresImmutableInspectionManifest ? { requiresImmutableInspectionManifest: true } : {}),
    protocol: row.protocol as ReviewerInvocationProtocol,
    purpose: row.purpose as ReviewerInvocationPurpose,
    ...(row.enrollmentId ? { enrollmentId: row.enrollmentId } : {}),
    invocationMode: row.invocationMode as ReviewerInvocationMode,
    transport: row.transport as ReviewerTransport,
    contextPolicy: row.contextPolicy as ReviewerContextPolicy,
    state: row.state as ReviewerInvocationState,
    revision: row.revision,
    claimGeneration: row.claimGeneration ?? 0,
    ...(row.claimedByPrincipalId ? { claimedByPrincipalId: row.claimedByPrincipalId } : {}),
    ...(row.claimedByEnrollmentId ? { claimedByEnrollmentId: row.claimedByEnrollmentId } : {}),
    ...(row.claimedEnrollmentGeneration !== null && row.claimedEnrollmentGeneration !== undefined
      ? { claimedEnrollmentGeneration: row.claimedEnrollmentGeneration }
      : {}),
    ...(row.claimLeaseExpiresAt ? { claimLeaseExpiresAt: row.claimLeaseExpiresAt } : {}),
    ...(row.claimFencingToken ? { claimFencingToken: row.claimFencingToken } : {}),
    ...(row.maxLifetimeAt ? { maxLifetimeAt: row.maxLifetimeAt } : {}),
    recoveryAttempts: row.recoveryAttempts ?? 0,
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

function rowToSettlement(row: ReviewerInvocationSettlementRow): InvocationSettlementReceipt {
  return {
    invocationId: row.invocationId,
    enrollmentId: row.enrollmentId,
    enrollmentGeneration: row.enrollmentGeneration,
    protocol: row.protocol as ReviewerInvocationProtocol,
    resourceKind: row.resourceKind as InvocationResourceKind,
    resourceId: row.resourceId,
    ...(row.submissionId ? { submissionId: row.submissionId } : {}),
    ...(row.reviewEpoch !== null && row.reviewEpoch !== undefined ? { reviewEpoch: row.reviewEpoch } : {}),
    routeEpoch: row.routeEpoch,
    ...(row.feedbackId ? { feedbackId: row.feedbackId } : {}),
    verdict: row.verdict,
    requestFingerprint: row.requestFingerprint,
    actorKind: row.actorKind,
    committedAt: row.committedAt,
  };
}

function rowToAttempt(row: ReviewerDispatchAttemptRow): ReviewerDispatchAttempt {
  return {
    id: row.id,
    invocationId: row.invocationId,
    attemptNumber: row.attemptNumber,
    dispatchIdempotencyKey: row.dispatchIdempotencyKey,
    transport: row.transport as ReviewerTransport,
    state: row.state as ReviewerDispatchAttemptState,
    ...(row.claimToken ? { claimToken: row.claimToken } : {}),
    ...(row.enrollmentGeneration !== null && row.enrollmentGeneration !== undefined
      ? { enrollmentGeneration: row.enrollmentGeneration }
      : {}),
    ...(row.routeEpoch !== null && row.routeEpoch !== undefined ? { routeEpoch: row.routeEpoch } : {}),
    ...(row.transportConfigId ? { transportConfigId: row.transportConfigId } : {}),
    ...(row.transportConfigRevision ? { transportConfigRevision: row.transportConfigRevision } : {}),
    ...(row.credentialRefId ? { credentialRefId: row.credentialRefId } : {}),
    ...(row.credentialGeneration !== null && row.credentialGeneration !== undefined
      ? { credentialGeneration: row.credentialGeneration }
      : {}),
    ...(row.authoritySnapshotJson ? { authoritySnapshotJson: row.authoritySnapshotJson } : {}),
    ...(row.authoritySnapshotSha256 ? { authoritySnapshotSha256: row.authoritySnapshotSha256 } : {}),
    ...(row.reconciledAt ? { reconciledAt: row.reconciledAt } : {}),
    ...(row.reconciledBy ? { reconciledBy: row.reconciledBy } : {}),
    ...(row.reconciliationAction ? { reconciliationAction: row.reconciliationAction } : {}),
    ...(row.reconciliationNote ? { reconciliationNote: row.reconciliationNote } : {}),
    ...(row.externalExecutionId ? { externalExecutionId: row.externalExecutionId } : {}),
    ...(row.externalSessionUrl ? { externalSessionUrl: row.externalSessionUrl } : {}),
    ...(row.httpStatus !== null && row.httpStatus !== undefined ? { httpStatus: row.httpStatus } : {}),
    ...(row.errorCode ? { errorCode: row.errorCode } : {}),
    ...(row.errorReason ? { errorReason: row.errorReason } : {}),
    startedAt: row.startedAt,
    updatedAt: row.updatedAt,
  };
}

export function deriveResourceKindFromProtocol(protocol: ReviewerInvocationProtocol): InvocationResourceKind {
  switch (protocol) {
    case "kontrol.review-browser-prompt.v1":
      return "review";
    case "kontrol.webui-agent-message.v1":
      return "consultation";
    case "kontrol.webui-supervisor-decision.v1":
      return "supervisor_decision";
    case "kontrol.human-approval-notice.v1":
      return "approval_notice";
  }
}

export function computeClampedLeaseExpiry(input: {
  now: Date;
  requestedLeaseMs?: number;
  enrollmentExpiresAt?: string;
  invocationMaxLifetimeAt?: string;
  pickedUpAt?: string;
  workSessionDeadlineAt?: string;
}): string {
  const nowMs = input.now.getTime();
  const requestedMs = Math.max(10_000, Math.min(input.requestedLeaseMs ?? WATCHDOG_DEFAULTS.claimLeaseMs, 60 * 60_000));
  const candidates: number[] = [nowMs + requestedMs];
  if (input.enrollmentExpiresAt && Number.isFinite(Date.parse(input.enrollmentExpiresAt))) {
    candidates.push(Date.parse(input.enrollmentExpiresAt));
  }
  if (input.invocationMaxLifetimeAt && Number.isFinite(Date.parse(input.invocationMaxLifetimeAt))) {
    candidates.push(Date.parse(input.invocationMaxLifetimeAt));
  }
  if (input.pickedUpAt && Number.isFinite(Date.parse(input.pickedUpAt))) {
    candidates.push(Date.parse(input.pickedUpAt) + WATCHDOG_DEFAULTS.maxCumulativeClaimMs);
  }
  if (input.workSessionDeadlineAt && Number.isFinite(Date.parse(input.workSessionDeadlineAt))) {
    candidates.push(Date.parse(input.workSessionDeadlineAt));
  }
  return new Date(Math.min(...candidates)).toISOString();
}

/**
 * K-WAKE-R8-014: Opaque, installation-bound continuation token for bounded
 * pickup scans so >500 older ineligible invocations never starve an eligible
 * invocation.
 */
export function encodePickupContinuationToken(
  enrollmentId: string,
  cursorCreatedAt: string,
  cursorId: string,
): string {
  return Buffer.from(
    JSON.stringify({ v: 1, enrollmentId, cursorCreatedAt, cursorId }),
    "utf8",
  ).toString("base64url");
}

export function decodePickupContinuationToken(
  token: string,
  expectedEnrollmentId: string,
): { cursorCreatedAt: string; cursorId: string } | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as {
      v?: unknown;
      enrollmentId?: unknown;
      cursorCreatedAt?: unknown;
      cursorId?: unknown;
    };
    if (
      parsed.v !== 1
      || parsed.enrollmentId !== expectedEnrollmentId
      || typeof parsed.cursorCreatedAt !== "string"
      || typeof parsed.cursorId !== "string"
      || !parsed.cursorCreatedAt
      || !parsed.cursorId
    ) {
      return undefined;
    }
    return { cursorCreatedAt: parsed.cursorCreatedAt, cursorId: parsed.cursorId };
  } catch {
    return undefined;
  }
}

/**
 * K-WAKE-R8-015: Single shared canonical lease-bound resolver used by BOTH
 * initial claim acquisition AND claim renewal so `work_sessions.root_deadline_at`,
 * `enrollment.expiresAt`, and `invocation.maxLifetimeAt` are always enforced
 * identically.
 */
export function resolveCanonicalInvocationLeaseBounds(input: {
  db: DatabaseHandle;
  workSessionId: string;
  enrollmentExpiresAt?: string;
  invocationMaxLifetimeAt?: string;
  workSessionDeadlineAt?: string;
}): {
  enrollmentExpiresAt?: string;
  invocationMaxLifetimeAt?: string;
  workSessionDeadlineAt?: string;
} {
  let workSessionDeadlineAt = input.workSessionDeadlineAt;
  if (!workSessionDeadlineAt) {
    try {
      const wsRow = input.db.sqlite.prepare(
        "select root_deadline_at as rootDeadlineAt from work_sessions where id = ? limit 1",
      ).get(input.workSessionId) as { rootDeadlineAt?: string | null } | undefined;
      if (wsRow?.rootDeadlineAt) {
        workSessionDeadlineAt = wsRow.rootDeadlineAt;
      }
    } catch {
      // minimal fixture without work_sessions.root_deadline_at
    }
  }
  return {
    ...(input.enrollmentExpiresAt ? { enrollmentExpiresAt: input.enrollmentExpiresAt } : {}),
    ...(input.invocationMaxLifetimeAt ? { invocationMaxLifetimeAt: input.invocationMaxLifetimeAt } : {}),
    ...(workSessionDeadlineAt ? { workSessionDeadlineAt } : {}),
  };
}

export interface CreateInvocationInput {
  id?: string;
  routeId: string;
  routeEpoch: number;
  handoffId?: string;
  resourceKind?: InvocationResourceKind;
  resourceId?: string;
  resourceRevision?: number;
  workSessionId: string;
  workspaceSessionId: string;
  submissionId?: string;
  reviewEpoch?: number;
  packetSha256?: string;
  inspectionManifestJson?: string;
  inspectionManifestSha256?: string;
  requiresImmutableInspectionManifest?: boolean;
  protocol?: ReviewerInvocationProtocol;
  purpose?: ReviewerInvocationPurpose;
  enrollmentId?: string;
  invocationMode: ReviewerInvocationMode;
  transport: ReviewerTransport;
  contextPolicy: ReviewerContextPolicy;
  pickupDeadlineAt?: string;
  maxLifetimeAt?: string;
}

export class ReviewerInvocationStore {
  constructor(private readonly db: DatabaseHandle) {}

  /**
   * Idempotently create or return the existing active invocation for a given
   * `(handoffId, routeEpoch)` OR `(protocol, resourceId, resourceRevision, routeEpoch)`.
   * Supports all four reviewer protocols without relying on nullable handoff IDs (K-WAKE-R2-014).
   */
  createOrGet(input: CreateInvocationInput, now = new Date()): { invocation: ReviewerInvocation; created: boolean } {
    return this.db.sqlite.transaction(() => {
      const protocol: ReviewerInvocationProtocol = input.protocol ?? "kontrol.review-browser-prompt.v1";
      const resourceKind: InvocationResourceKind = input.resourceKind ?? deriveResourceKindFromProtocol(protocol);
      const resourceId = input.resourceId?.trim() || input.handoffId?.trim() || undefined;
      const resourceRevision = input.resourceRevision ?? 1;

      if (input.handoffId) {
        const existing = this.db.sqlite.prepare(`
          select id from reviewer_invocations
           where handoff_id = ? and route_epoch = ?
             and state not in ('superseded', 'cancelled', 'expired')
           limit 1
        `).get(input.handoffId, input.routeEpoch) as { id?: string } | undefined;
        if (existing?.id) {
          const loaded = this.get(existing.id);
          if (loaded) return { invocation: loaded, created: false };
        }
      }
      if (resourceId) {
        const existing = this.db.sqlite.prepare(`
          select id from reviewer_invocations
           where protocol = ? and resource_id = ? and resource_revision = ? and route_epoch = ?
             and state not in ('superseded', 'cancelled', 'expired')
           limit 1
        `).get(protocol, resourceId, resourceRevision, input.routeEpoch) as { id?: string } | undefined;
        if (existing?.id) {
          const loaded = this.get(existing.id);
          if (loaded) return { invocation: loaded, created: false };
        }
      }

      const id = input.id?.trim() || `inv_${randomUUID()}`;
      const nowIso = now.toISOString();
      const defaultDeadlineMs = input.invocationMode === "scheduled_pull"
        ? WATCHDOG_DEFAULTS.scheduledPickupDeadlineMs
        : WATCHDOG_DEFAULTS.eventPickupDeadlineMs;
      const pickupDeadlineAt = input.pickupDeadlineAt ?? new Date(now.getTime() + defaultDeadlineMs).toISOString();
      const maxLifetimeAt = input.maxLifetimeAt
        ?? new Date(now.getTime() + WATCHDOG_DEFAULTS.maxInvocationLifetimeMs).toISOString();

      this.db.db.insert(reviewerInvocations).values({
        id,
        routeId: input.routeId,
        routeEpoch: input.routeEpoch,
        handoffId: input.handoffId ?? null,
        resourceKind,
        resourceId: resourceId ?? null,
        resourceRevision,
        workSessionId: input.workSessionId,
        workspaceSessionId: input.workspaceSessionId,
        submissionId: input.submissionId ?? null,
        reviewEpoch: input.reviewEpoch ?? null,
        packetSha256: input.packetSha256 ?? null,
        inspectionManifestJson: input.inspectionManifestJson ?? null,
        inspectionManifestSha256: input.inspectionManifestSha256 ?? null,
        requiresImmutableInspectionManifest:
          (input.requiresImmutableInspectionManifest ?? Boolean(input.inspectionManifestJson)) ? 1 : 0,
        protocol,
        purpose: input.purpose ?? "review_loop",
        enrollmentId: input.enrollmentId ?? null,
        invocationMode: input.invocationMode,
        transport: input.transport,
        contextPolicy: input.contextPolicy,
        state: "pending",
        revision: 1,
        claimGeneration: 0,
        maxLifetimeAt,
        recoveryAttempts: 0,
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

  listRecent(limit = 50): ReviewerInvocation[] {
    const rows = this.db.sqlite.prepare(`
      select id from reviewer_invocations order by created_at desc limit ?
    `).all(Math.max(1, Math.min(limit, 200))) as Array<{ id: string }>;
    return rows.map((r) => this.get(r.id)).filter((v): v is ReviewerInvocation => Boolean(v));
  }

  /**
   * K-WAKE-R2-009: Transport dispatch NEVER overwrites a newer `picked_up`,
   * `inspecting`, or `settled` state if a reviewer claimed the invocation while
   * the outbound adapter request was in flight.
   */
  markDispatched(
    id: string,
    receipt: ReviewerInvocationDeliveryReceipt,
    now = new Date(),
  ): ReviewerInvocation | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;
    const nowIso = now.toISOString();
    if (existing.state === "picked_up" || existing.state === "inspecting" || existing.state === "settled") {
      // Record delivery receipt metadata without regressing lifecycle state.
      this.db.sqlite.prepare(`
        update reviewer_invocations
           set dispatched_at = coalesce(dispatched_at, ?),
               delivery_receipt_json = coalesce(delivery_receipt_json, ?),
               updated_at = ?
         where id = ?
      `).run(nowIso, JSON.stringify(receipt), nowIso, id);
      return this.get(id);
    }
    if (existing.state !== "pending") return undefined;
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
    if (!existing) return undefined;
    const nowIso = now.toISOString();
    if (existing.state === "picked_up" || existing.state === "inspecting" || existing.state === "settled") {
      // Never regress pickup/inspection/settlement state!
      this.db.sqlite.prepare(`
        update reviewer_invocations
           set dispatched_at = coalesce(dispatched_at, ?),
               accepted_at = coalesce(accepted_at, ?),
               external_execution_id = coalesce(?, external_execution_id),
               external_session_url = coalesce(?, external_session_url),
               delivery_receipt_json = coalesce(delivery_receipt_json, ?),
               updated_at = ?
         where id = ?
      `).run(
        nowIso,
        nowIso,
        receipt.externalExecutionId ?? null,
        receipt.externalSessionUrl ?? null,
        JSON.stringify(receipt),
        nowIso,
        id,
      );
      return this.get(id);
    }
    if (existing.state !== "pending" && existing.state !== "dispatched") return undefined;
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
    options?: { expectedFencingToken?: string },
  ): ReviewerInvocation | undefined {
    const existing = this.get(id);
    if (!existing || TERMINAL_STATES.includes(existing.state)) return undefined;
    if (options?.expectedFencingToken !== undefined && existing.claimFencingToken !== options.expectedFencingToken) {
      return undefined;
    }
    const nowIso = now.toISOString();
    const shouldEmitBlockedEvent = existing.state !== state || existing.blockerCode !== blockerCode;
    const updated = this.db.sqlite.transaction((): ReviewerInvocation | undefined => {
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
      if (res.changes <= 0) return undefined;
      const next = this.get(id);
      if (next && shouldEmitBlockedEvent) {
        enqueueExternalWorkflowEvent(this.db.sqlite, {
          eventId: `inv_blocked_${next.id}_r${next.revision}`,
          eventType: "reviewer.invocation.blocked",
          classification: "exception",
          workSessionId: next.workSessionId,
          workspaceSessionId: next.workspaceSessionId,
          aggregateId: next.id,
          aggregateRevision: next.revision,
          occurredAt: nowIso,
          invocationId: next.id,
          routeId: next.routeId,
          routeEpoch: next.routeEpoch,
          ...(next.enrollmentId ? { enrollmentId: next.enrollmentId } : {}),
          protocol: next.protocol,
          payload: {
            blockerCode,
            state: next.state,
            previousState: existing.state,
          },
        });
      }
      return next;
    })();
    return updated;
  }

  /**
   * K18-001: canonical blocked-invocation recovery. Restores a blocked
   * invocation to `pending` in ONE compare-and-swap transaction so the
   * invocation and its outbox obligation agree on dispatch eligibility.
   *
   * - `blocked_quota` recovery is TIME-driven: the dispatcher's due sweep
   *   calls this once the provider-instructed deadline elapsed (K18-003).
   * - `blocked_auth` recovery is CORRECTION-driven: only an explicit
   *   re-drive (a fresh outbox obligation enqueued after verified
   *   credential/configuration correction) may call this — never the timed
   *   sweep (K18-002).
   * - `uncertain` is NEVER recoverable here; operator reconciliation only.
   */
  recoverFromBlocker(
    id: string,
    expectedState: "blocked_quota" | "blocked_auth",
    expectedBlockerCode: string | undefined,
    now = new Date(),
  ): ReviewerInvocation | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;
    if (existing.state !== expectedState) return undefined;
    if (
      expectedBlockerCode !== undefined
      && existing.blockerCode !== expectedBlockerCode
    ) {
      return undefined;
    }
    const nowIso = now.toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_invocations
         set state = 'pending',
             blocker_code = null,
             blocker_reason = null,
             revision = revision + 1,
             updated_at = ?
       where id = ? and revision = ? and state = ?
    `).run(nowIso, id, existing.revision, existing.state);
    return res.changes > 0 ? this.get(id) : undefined;
  }

  /**
   * K19-001: atomic exact-aggregate quota recovery. The invocation CAS and
   * the EXACT outbox row's resume run in ONE SQLite transaction — either both
   * commit or neither does. Never resumes "the next eligible row": the
   * outboxId is bound by the caller from dueQuotaBlockedRows so recovering
   * invocation B can never resume invocation A's obligation.
   * Validates: exact blocker state, elapsed cooldown (outbox available_at),
   * remaining invocation lifetime, and the invocation's current revision.
   */
  recoverDueQuotaDispatch(input: {
    invocationId: string;
    outboxId: string;
    now?: Date;
  }): { recovered: boolean; reason?: string } {
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    return this.db.sqlite.transaction((): { recovered: boolean; reason?: string } => {
      const invocation = this.get(input.invocationId);
      if (!invocation) return { recovered: false, reason: "missing" };
      if (invocation.state !== "blocked_quota") {
        return { recovered: false, reason: `state_${invocation.state}` };
      }
      const row = this.db.sqlite.prepare(`
        select id, aggregate_id as aggregateId, status, available_at as availableAt, last_error as lastError
          from dispatch_outbox
         where id = ? and event_type = 'reviewer.invocation.ready'
      `).get(input.outboxId) as { id: string; aggregateId: string; status: string; availableAt: string | null; lastError: string | null } | undefined;
      if (!row) return { recovered: false, reason: "outbox_missing" };
      if (row.aggregateId !== input.invocationId) return { recovered: false, reason: "aggregate_mismatch" };
      if (row.status !== "suspended" || !row.lastError?.startsWith("blocked_quota:")) {
        return { recovered: false, reason: `outbox_${row.status}` };
      }
      const cooldownMs = row.availableAt ? Date.parse(row.availableAt) : Number.NaN;
      if (!Number.isFinite(cooldownMs) || cooldownMs > now.getTime()) {
        return { recovered: false, reason: "cooldown_not_elapsed" };
      }
      // Remaining lifetime: the EARLIEST applicable limit.
      const deadlines = [invocation.pickupDeadlineAt, invocation.maxLifetimeAt]
        .filter((v): v is string => typeof v === "string" && Number.isFinite(Date.parse(v)))
        .map((v) => Date.parse(v));
      if (deadlines.length > 0 && now.getTime() >= Math.min(...deadlines)) {
        return { recovered: false, reason: "lifetime_exhausted" };
      }
      // 1) invocation CAS
      const invRes = this.db.sqlite.prepare(`
        update reviewer_invocations
           set state = 'pending',
               blocker_code = null,
               blocker_reason = null,
               revision = revision + 1,
               updated_at = ?
         where id = ? and revision = ? and state = 'blocked_quota'
      `).run(nowIso, input.invocationId, invocation.revision);
      if (invRes.changes === 0) return { recovered: false, reason: "invocation_cas_lost" };
      // 2) exact outbox row resume
      const resumed = this.db.sqlite.prepare(`
        update dispatch_outbox
           set status = 'pending',
               claimed_by = null,
               claim_expires_at = null,
               claim_token = null
         where id = ? and event_type = 'reviewer.invocation.ready'
           and status = 'suspended'
           and substr(coalesce(last_error, ''), 1, 14) = 'blocked_quota:'
      `).run(input.outboxId);
      if (resumed.changes === 0) {
        // Roll back BOTH sides: the transaction throws so the invocation
        // update is undone too.
        throw new Error(`K19-001: outbox row ${input.outboxId} resume failed; rolling back invocation recovery for ${input.invocationId}`);
      }
      return { recovered: true };
    })();
  }

  /**
   * P-001: cheap availability probe for scheduled-pull pickup. A scheduled
   * external agent can check whether actionable work exists WITHOUT claiming
   * and without scanning an entire project. Same eligibility predicate as
   * claimAtomic's scan (enrollment-assigned, active route/epoch, isolated
   * invocation, pending or expired-lease claimable), as a bounded EXISTS.
   */
  hasPickupCandidate(input: {
    enrollment: ExternalReviewerEnrollment;
    now?: Date;
  }): boolean {
    const nowIso = (input.now ?? new Date()).toISOString();
    const row = this.db.sqlite.prepare(`
      select exists (
        select 1
          from reviewer_invocations i
          inner join review_routes r on r.id = i.route_id
         where i.enrollment_id = ?
           and (
             i.state in ('pending', 'dispatched', 'accepted')
             or (i.state in ('picked_up', 'inspecting') and i.claim_lease_expires_at is not null and i.claim_lease_expires_at <= ?)
           )
           and r.status = 'active'
           and r.route_epoch = i.route_epoch
           and r.enrollment_id = ?
           and r.context_policy = 'isolated_invocation'
         limit 1
      ) as available
    `).get(input.enrollment.id, nowIso, input.enrollment.id) as { available: number } | undefined;
    return row?.available === 1;
  }

  claimAtomic(input: {
    enrollment: ExternalReviewerEnrollment;
    principalId: string;
    invocationId?: string;
    leaseMs?: number;
    continuationToken?: string;
    workSessionDeadlineAt?: string;
    projectKeysByWorkspace?: (workspaceId: string) => string[];
    now?: Date;
  }):
    | { claimed: true; invocation: ReviewerInvocation; fencingToken: string }
    | {
        claimed: false;
        reason:
          | "no_pending_review"
          | "pickup_scan_incomplete"
          | "invalid_continuation_token"
          | "not_found"
          | "already_claimed"
          | "delivery_unavailable"
          | "execution_uncertain"
          | "invocation_blocked"
          | "scope_forbidden"
          | "route_superseded"
          | "enrollment_revoked"
          | "terminal"
          | "lifetime_exceeded";
        continuationAvailable?: boolean;
        continuationToken?: string;
      } {
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();

    return this.db.sqlite.transaction(() => {
      if (input.enrollment.status !== "active") {
        return { claimed: false as const, reason: "enrollment_revoked" as const };
      }

      let target: ReviewerInvocation | undefined;
      if (input.invocationId) {
        target = this.get(input.invocationId);
        if (!target) return { claimed: false as const, reason: "not_found" as const };
        const projectKeys = input.projectKeysByWorkspace?.(target.workspaceSessionId);
        if (!enrollmentAllowsWorkspace(input.enrollment, target.workspaceSessionId, projectKeys)) {
          return { claimed: false as const, reason: "scope_forbidden" as const };
        }
        if (input.enrollment.allowedRouteIds && !input.enrollment.allowedRouteIds.includes(target.routeId)) {
          return { claimed: false as const, reason: "scope_forbidden" as const };
        }
        if (target.enrollmentId && target.enrollmentId !== input.enrollment.id) {
          return { claimed: false as const, reason: "scope_forbidden" as const };
        }
        if (target.state === "superseded") {
          return { claimed: false as const, reason: "route_superseded" as const };
        }
        if (TERMINAL_STATES.includes(target.state)) {
          return { claimed: false as const, reason: "terminal" as const };
        }
        // K20-OBS-2.6: Check live route supersession before classifying claim eligibility.
        const routeRow = this.db.sqlite.prepare(
          "select status, route_epoch as routeEpoch from review_routes where id = ? limit 1",
        ).get(target.routeId) as { status?: string; routeEpoch?: number } | undefined;
        if (routeRow && (routeRow.status !== "active" || routeRow.routeEpoch !== target.routeEpoch)) {
          return { claimed: false as const, reason: "route_superseded" as const };
        }
        const isClaimable = CLAIMABLE_STATES.includes(target.state)
          || (ACTIVE_CLAIMED_STATES.includes(target.state)
            && Boolean(target.claimLeaseExpiresAt)
            && Date.parse(target.claimLeaseExpiresAt!) <= now.getTime());
        if (!isClaimable) {
          if (ACTIVE_CLAIMED_STATES.includes(target.state)) {
            return { claimed: false as const, reason: "already_claimed" as const };
          }
          if (target.state === "uncertain") {
            return { claimed: false as const, reason: "execution_uncertain" as const };
          }
          if (target.state === "blocked_auth") {
            if (target.blockerCode?.includes("enrollment")) {
              return { claimed: false as const, reason: "enrollment_revoked" as const };
            }
            if (target.blockerCode?.includes("route")) {
              return { claimed: false as const, reason: "route_superseded" as const };
            }
            return { claimed: false as const, reason: "invocation_blocked" as const };
          }
          if (target.blockerCode === "delivery_unavailable") {
            return { claimed: false as const, reason: "delivery_unavailable" as const };
          }
          return { claimed: false as const, reason: "invocation_blocked" as const };
        }
      } else {
        // K-WAKE-R3-005 & K-WAKE-R4-009: Bounded cursor-scanned query strictly for
        // invocations explicitly assigned to THIS enrollment, validated against live
        // active `review_routes` for ALL 4 protocols (no non-review bypass!), so 50
        // older ineligible rows cannot starve an eligible newer invocation.
        const protocolCapability = (protocol: ReviewerInvocationProtocol): string => {
          switch (protocol) {
            case "kontrol.review-browser-prompt.v1":
              return "submit_verdict";
            case "kontrol.webui-agent-message.v1":
              return "resolve_consultation";
            case "kontrol.webui-supervisor-decision.v1":
              return "submit_supervisor_decision";
            case "kontrol.human-approval-notice.v1":
              return "acknowledge_approval_notice";
          }
        };

        let cursorCreatedAt = "";
        let cursorId = "";
        if (input.continuationToken) {
          const decoded = decodePickupContinuationToken(input.continuationToken, input.enrollment.id);
          if (!decoded) {
            return { claimed: false as const, reason: "invalid_continuation_token" as const };
          }
          cursorCreatedAt = decoded.cursorCreatedAt;
          cursorId = decoded.cursorId;
        }
        const PAGE_SIZE = 50;
        const MAX_PAGES = 10;
        let scanTruncated = false;
        let lastCursor: { createdAt: string; id: string } | undefined;
        for (let page = 0; page < MAX_PAGES && !target; page++) {
          const rows = this.db.sqlite.prepare(`
            select i.id, i.created_at as createdAt
              from reviewer_invocations i
              inner join review_routes r on r.id = i.route_id
             where i.enrollment_id = ?
               and (
                 i.state in ('pending', 'dispatched', 'accepted')
                 or (i.state in ('picked_up', 'inspecting') and i.claim_lease_expires_at is not null and i.claim_lease_expires_at <= ?)
               )
               and r.status = 'active'
               and r.route_epoch = i.route_epoch
               and r.enrollment_id = ?
               and r.context_policy = 'isolated_invocation'
               and (
                 ? = ''
                 or i.created_at > ?
                 or (i.created_at = ? and i.id > ?)
               )
             order by i.created_at asc, i.id asc
             limit ?
          `).all(
            input.enrollment.id,
            nowIso,
            input.enrollment.id,
            cursorCreatedAt,
            cursorCreatedAt,
            cursorCreatedAt,
            cursorId,
            PAGE_SIZE,
          ) as Array<{ id: string; createdAt: string }>;

          if (rows.length === 0) break;
          for (const r of rows) {
            const inv = this.get(r.id);
            if (!inv) continue;
            const projectKeys = input.projectKeysByWorkspace?.(inv.workspaceSessionId);
            if (!enrollmentAllowsWorkspace(input.enrollment, inv.workspaceSessionId, projectKeys)) continue;
            if (input.enrollment.allowedRouteIds && !input.enrollment.allowedRouteIds.includes(inv.routeId)) continue;
            if (!input.enrollment.capabilities.includes(protocolCapability(inv.protocol) as never)) continue;
            target = inv;
            break;
          }
          if (rows.length < PAGE_SIZE) break;
          const last = rows[rows.length - 1]!;
          lastCursor = { createdAt: last.createdAt, id: last.id };
          if (page === MAX_PAGES - 1 && !target) {
            scanTruncated = true;
            break;
          }
          cursorCreatedAt = last.createdAt;
          cursorId = last.id;
        }
        if (!target) {
          if (scanTruncated && lastCursor) {
            return {
              claimed: false as const,
              reason: "pickup_scan_incomplete" as const,
              continuationAvailable: true,
              continuationToken: encodePickupContinuationToken(
                input.enrollment.id,
                lastCursor.createdAt,
                lastCursor.id,
              ),
            };
          }
          return { claimed: false as const, reason: "no_pending_review" as const };
        }
      }

      // K-WAKE-R7-013 & K-WAKE-R8-015: Resolve canonical lease bounds (including
      // `work_sessions.root_deadline_at`) via the single shared helper!
      const leaseBounds = resolveCanonicalInvocationLeaseBounds({
        db: this.db,
        workSessionId: target.workSessionId,
        enrollmentExpiresAt: input.enrollment.expiresAt,
        invocationMaxLifetimeAt: target.maxLifetimeAt,
        workSessionDeadlineAt: input.workSessionDeadlineAt,
      });

      const leaseExpiresAt = computeClampedLeaseExpiry({
        now,
        requestedLeaseMs: input.leaseMs,
        enrollmentExpiresAt: leaseBounds.enrollmentExpiresAt,
        invocationMaxLifetimeAt: leaseBounds.invocationMaxLifetimeAt,
        workSessionDeadlineAt: leaseBounds.workSessionDeadlineAt,
      });
      if (Date.parse(leaseExpiresAt) <= now.getTime()) {
        return { claimed: false as const, reason: "lifetime_exceeded" as const };
      }

      const fencingToken = `fence_${randomUUID()}`;
      const res = this.db.sqlite.prepare(`
        update reviewer_invocations
           set state = 'picked_up',
               picked_up_at = ?,
               claimed_by_principal_id = ?,
               claimed_by_enrollment_id = ?,
               claimed_enrollment_generation = ?,
               claim_lease_expires_at = ?,
               claim_fencing_token = ?,
               claim_generation = claim_generation + 1,
               revision = revision + 1,
               updated_at = ?
         where id = ? and revision = ?
      `).run(
        nowIso,
        input.principalId,
        input.enrollment.id,
        input.enrollment.generation,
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

  renewClaim(
    id: string,
    fencingToken: string,
    leaseMs = WATCHDOG_DEFAULTS.claimLeaseMs,
    now = new Date(),
    bounds?: { enrollmentExpiresAt?: string; workSessionDeadlineAt?: string },
  ): ReviewerInvocation | undefined {
    const existing = this.get(id);
    if (!existing || existing.claimFencingToken !== fencingToken) return undefined;
    if (!ACTIVE_CLAIMED_STATES.includes(existing.state)) return undefined;
    if (existing.claimLeaseExpiresAt && Date.parse(existing.claimLeaseExpiresAt) <= now.getTime()) return undefined;
    const nowIso = now.toISOString();
    // K-WAKE-R8-015: Resolve canonical lease bounds (including
    // `work_sessions.root_deadline_at`) via the same shared helper as claimAtomic!
    const leaseBounds = resolveCanonicalInvocationLeaseBounds({
      db: this.db,
      workSessionId: existing.workSessionId,
      enrollmentExpiresAt: bounds?.enrollmentExpiresAt,
      invocationMaxLifetimeAt: existing.maxLifetimeAt,
      workSessionDeadlineAt: bounds?.workSessionDeadlineAt,
    });
    const nextExpiry = computeClampedLeaseExpiry({
      now,
      requestedLeaseMs: leaseMs,
      enrollmentExpiresAt: leaseBounds.enrollmentExpiresAt,
      invocationMaxLifetimeAt: leaseBounds.invocationMaxLifetimeAt,
      pickedUpAt: existing.pickedUpAt,
      workSessionDeadlineAt: leaseBounds.workSessionDeadlineAt,
    });
    if (Date.parse(nextExpiry) <= now.getTime()) return undefined;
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
             claimed_enrollment_generation = null,
             claim_lease_expires_at = null,
             claim_fencing_token = null,
             claim_generation = claim_generation + 1,
             revision = revision + 1,
             updated_at = ?
       where id = ? and revision = ? and claim_fencing_token = ?
    `).run(nowIso, id, existing.revision, fencingToken);
    return res.changes > 0 ? this.get(id) : undefined;
  }

  markSettled(
    id: string,
    fencingToken: string,
    now = new Date(),
    expectedEnrollmentGeneration?: number,
  ): ReviewerInvocation | undefined {
    const existing = this.get(id);
    if (!existing || existing.claimFencingToken !== fencingToken) return undefined;
    if (!ACTIVE_CLAIMED_STATES.includes(existing.state)) return undefined;
    if (existing.claimLeaseExpiresAt && Date.parse(existing.claimLeaseExpiresAt) <= now.getTime()) return undefined;
    if (
      expectedEnrollmentGeneration !== undefined
      && existing.claimedEnrollmentGeneration !== undefined
      && existing.claimedEnrollmentGeneration !== expectedEnrollmentGeneration
    ) {
      return undefined;
    }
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

  getSettlementReceipt(invocationId: string): InvocationSettlementReceipt | undefined {
    const row = this.db.db.select().from(reviewerInvocationSettlements)
      .where(eq(reviewerInvocationSettlements.invocationId, invocationId))
      .get();
    return row ? rowToSettlement(row) : undefined;
  }

  recordSettlementReceipt(receipt: InvocationSettlementReceipt): void {
    this.db.db.insert(reviewerInvocationSettlements).values({
      invocationId: receipt.invocationId,
      enrollmentId: receipt.enrollmentId,
      enrollmentGeneration: receipt.enrollmentGeneration,
      protocol: receipt.protocol,
      resourceKind: receipt.resourceKind,
      resourceId: receipt.resourceId,
      submissionId: receipt.submissionId ?? null,
      reviewEpoch: receipt.reviewEpoch ?? null,
      routeEpoch: receipt.routeEpoch,
      feedbackId: receipt.feedbackId ?? null,
      verdict: receipt.verdict,
      requestFingerprint: receipt.requestFingerprint,
      actorKind: receipt.actorKind,
      committedAt: receipt.committedAt,
    }).run();
  }

  // ---- K-WAKE-R2-009: Pre-transmission durable dispatch attempts ----

  getLatestDispatchAttempt(invocationId: string): ReviewerDispatchAttempt | undefined {
    const row = this.db.sqlite.prepare(`
      select * from reviewer_dispatch_attempts
       where invocation_id = ?
       order by attempt_number desc
       limit 1
    `).get(invocationId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const loaded = this.db.db.select().from(reviewerDispatchAttempts)
      .where(eq(reviewerDispatchAttempts.id, String(row.id)))
      .get();
    return loaded ? rowToAttempt(loaded) : undefined;
  }

  reserveDispatchAttempt(input: {
    invocationId: string;
    transport: ReviewerTransport;
    claimToken?: string;
    enrollmentGeneration?: number;
    routeEpoch?: number;
    transportConfigId?: string;
    transportConfigRevision?: string;
    credentialRefId?: string;
    credentialGeneration?: number;
    authoritySnapshotJson?: string;
    authoritySnapshotSha256?: string;
    now?: Date;
  }): ReviewerDispatchAttempt {
    const nowIso = (input.now ?? new Date()).toISOString();
    return this.db.sqlite.transaction(() => {
      const latest = this.getLatestDispatchAttempt(input.invocationId);
      const attemptNumber = (latest?.attemptNumber ?? 0) + 1;
      const id = `disp_${randomUUID()}`;
      // Stable logical delivery key (never derived from mutable invocation revision).
      const dispatchIdempotencyKey = `${input.invocationId}:attempt:${attemptNumber}`;
      this.db.db.insert(reviewerDispatchAttempts).values({
        id,
        invocationId: input.invocationId,
        attemptNumber,
        dispatchIdempotencyKey,
        transport: input.transport,
        state: "reserved",
        claimToken: input.claimToken ?? null,
        enrollmentGeneration: input.enrollmentGeneration ?? null,
        routeEpoch: input.routeEpoch ?? null,
        transportConfigId: input.transportConfigId ?? null,
        transportConfigRevision: input.transportConfigRevision ?? null,
        credentialRefId: input.credentialRefId ?? null,
        credentialGeneration: input.credentialGeneration ?? null,
        authoritySnapshotJson: input.authoritySnapshotJson ?? null,
        authoritySnapshotSha256: input.authoritySnapshotSha256 ?? null,
        startedAt: nowIso,
        updatedAt: nowIso,
      }).run();
      return rowToAttempt(
        this.db.db.select().from(reviewerDispatchAttempts).where(eq(reviewerDispatchAttempts.id, id)).get()!,
      );
    })();
  }

  markDispatchBoundaryCrossed(attemptId: string, now = new Date()): ReviewerDispatchAttempt | undefined {
    const nowIso = now.toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_dispatch_attempts
         set state = 'dispatch_boundary_crossed',
             updated_at = ?
       where id = ? and state = 'reserved'
    `).run(nowIso, attemptId);
    if (res.changes !== 1) return undefined;
    const row = this.db.db.select().from(reviewerDispatchAttempts).where(eq(reviewerDispatchAttempts.id, attemptId)).get();
    return row ? rowToAttempt(row) : undefined;
  }

  completeDispatchAttempt(
    attemptId: string,
    state: "accepted" | "failed" | "uncertain",
    meta?: {
      externalExecutionId?: string;
      externalSessionUrl?: string;
      httpStatus?: number;
      errorCode?: string;
      errorReason?: string;
    },
    now = new Date(),
  ): ReviewerDispatchAttempt | undefined {
    const nowIso = now.toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_dispatch_attempts
         set state = ?,
             external_execution_id = coalesce(?, external_execution_id),
             external_session_url = coalesce(?, external_session_url),
             http_status = coalesce(?, http_status),
             error_code = coalesce(?, error_code),
             error_reason = coalesce(?, error_reason),
             updated_at = ?
       where id = ? and state in ('reserved', 'dispatch_boundary_crossed')
    `).run(
      state,
      meta?.externalExecutionId ?? null,
      meta?.externalSessionUrl ?? null,
      meta?.httpStatus ?? null,
      meta?.errorCode ?? null,
      meta?.errorReason ?? null,
      nowIso,
      attemptId,
    );
    if (res.changes !== 1) return undefined;
    const row = this.db.db.select().from(reviewerDispatchAttempts).where(eq(reviewerDispatchAttempts.id, attemptId)).get();
    return row ? rowToAttempt(row) : undefined;
  }

  /**
   * Startup reconciliation (K-WAKE-R2-009):
   * - `reserved` attempts never crossed the transmission boundary -> mark `failed` (safe to retry).
   * - `dispatch_boundary_crossed` attempts crashed after send -> mark `uncertain` and fence the
   *   invocation as `uncertain` so no duplicate external trigger is sent blindly!
   */
  reconcileInterruptedDispatchAttempts(now = new Date()): { safeToRetry: string[]; fencedUncertain: string[]; restoredAccepted: string[] } {
    const nowIso = now.toISOString();
    const safeToRetry: string[] = [];
    const fencedUncertain: string[] = [];
    const restoredAccepted: string[] = [];
    return this.db.sqlite.transaction(() => {
      const reservedRows = this.db.sqlite.prepare(`
        select id, invocation_id as invocationId from reviewer_dispatch_attempts where state = 'reserved'
      `).all() as Array<{ id: string; invocationId: string }>;
      for (const row of reservedRows) {
        this.db.sqlite.prepare(`
          update reviewer_dispatch_attempts
             set state = 'failed',
                 error_code = 'interrupted_before_send',
                 error_reason = 'Process restarted before network transmission boundary was crossed; safe to retry.',
                 updated_at = ?
           where id = ? and state = 'reserved'
        `).run(nowIso, row.id);
        safeToRetry.push(row.invocationId);
      }

      const crossedRows = this.db.sqlite.prepare(`
        select id, invocation_id as invocationId from reviewer_dispatch_attempts where state = 'dispatch_boundary_crossed'
      `).all() as Array<{ id: string; invocationId: string }>;
      for (const row of crossedRows) {
        this.db.sqlite.prepare(`
          update reviewer_dispatch_attempts
             set state = 'uncertain',
                 error_code = 'interrupted_after_send_boundary',
                 error_reason = 'Process crashed after crossing outbound transmission boundary; operator reconciliation required before retry.',
                 updated_at = ?
           where id = ? and state = 'dispatch_boundary_crossed'
        `).run(nowIso, row.id);
        this.db.sqlite.prepare(`
          update reviewer_invocations
             set state = 'uncertain',
                 blocker_code = 'interrupted_after_send_boundary',
                 blocker_reason = 'Outbound reviewer dispatch was interrupted after crossing the send boundary; reconcile before retrying.',
                 revision = revision + 1,
                 updated_at = ?
           where id = ? and state in ('pending', 'dispatched')
        `).run(nowIso, row.invocationId);
        fencedUncertain.push(row.invocationId);
      }

      // K-WAKE-R3-019: Reconcile accepted attempt + pending invocation (crash between
      // attempt completion and invocation projection) -> restore accepted without resending!
      const acceptedPendingRows = this.db.sqlite.prepare(`
        select a.invocation_id as invocationId, a.external_execution_id as externalExecutionId,
               a.external_session_url as externalSessionUrl, a.http_status as httpStatus, a.transport
          from reviewer_dispatch_attempts a
          join reviewer_invocations i on i.id = a.invocation_id
         where a.state = 'accepted'
           and i.state = 'pending'
           and i.transport not in ('scheduled_pull', 'manual')
      `).all() as Array<{
        invocationId: string;
        externalExecutionId?: string | null;
        externalSessionUrl?: string | null;
        httpStatus?: number | null;
        transport: string;
      }>;
      for (const row of acceptedPendingRows) {
        this.db.sqlite.prepare(`
          update reviewer_invocations
             set state = 'accepted',
                 dispatched_at = coalesce(dispatched_at, ?),
                 accepted_at = coalesce(accepted_at, ?),
                 external_execution_id = coalesce(?, external_execution_id),
                 external_session_url = coalesce(?, external_session_url),
                 revision = revision + 1,
                 updated_at = ?
           where id = ? and state = 'pending'
        `).run(nowIso, nowIso, row.externalExecutionId ?? null, row.externalSessionUrl ?? null, nowIso, row.invocationId);
        restoredAccepted.push(row.invocationId);
      }

      return { safeToRetry, fencedUncertain, restoredAccepted };
    })();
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
             claim_fencing_token = null,
             claim_lease_expires_at = null,
             revision = revision + 1,
             updated_at = ?
       where work_session_id = ? and state not in ('settled', 'superseded', 'cancelled')
    `).run(nowIso, workSessionId);
    return res.changes;
  }

  /** K-WAKE-R4-004: Fence obsolete protocol-scoped invocations (e.g., resolved/expired approval notices). */
  cancelForResource(resourceKind: InvocationResourceKind, resourceId: string, now = new Date()): number {
    const nowIso = now.toISOString();
    const res = this.db.sqlite.prepare(`
      update reviewer_invocations
         set state = 'superseded',
             claim_fencing_token = null,
             claim_lease_expires_at = null,
             revision = revision + 1,
             updated_at = ?
       where resource_kind = ?
         and resource_id = ?
         and state not in ('settled', 'superseded', 'cancelled')
    `).run(nowIso, resourceKind, resourceId);
    return res.changes;
  }

  /**
   * Compute the earliest upcoming watchdog deadline across active invocations
   * so the event-driven dispatcher can schedule ONE next-deadline timer instead
   * of polling on a fixed interval (K-WAKE-R2-016).
   */
  getNextWatchdogDeadlineMs(): number | undefined {
    const row = this.db.sqlite.prepare(`
      select min(deadline) as nextDeadline from (
        select pickup_deadline_at as deadline
          from reviewer_invocations
         where state in ('pending', 'dispatched', 'accepted')
           and pickup_deadline_at is not null
        union all
        select claim_lease_expires_at as deadline
          from reviewer_invocations
         where state in ('picked_up', 'inspecting')
           and claim_lease_expires_at is not null
      )
    `).get() as { nextDeadline?: string | null } | undefined;
    if (!row?.nextDeadline) return undefined;
    const ms = Date.parse(row.nextDeadline);
    return Number.isFinite(ms) ? ms : undefined;
  }

  /**
   * K19-002: expire ONE invocation by its own effective lifetime deadline —
   * never a shared future-clock sweep. The effective deadline is the EARLIEST
   * applicable limit (pickup deadline or max lifetime), not an assumed
   * precedence. A CAS on revision + nonterminal state keeps concurrency safe.
   */
  expireInvocationForQuotaCooldown(input: {
    invocationId: string;
    cooldownEligibleAtMs: number;
    now?: Date;
  }): { expired: boolean; deadlineAt?: string } {
    const invocation = this.get(input.invocationId);
    if (!invocation) return { expired: false };
    if (invocation.state === "blocked_quota" && invocation.blockerCode === "quota_cooldown_exceeds_lifetime") {
      // Already dispositioned for this exact blocker.
      return { expired: false, deadlineAt: invocation.pickupDeadlineAt ?? invocation.maxLifetimeAt };
    }
    const deadlines = [invocation.pickupDeadlineAt, invocation.maxLifetimeAt]
      .filter((v): v is string => typeof v === "string" && Number.isFinite(Date.parse(v)))
      .map((v) => Date.parse(v));
    if (deadlines.length === 0) return { expired: false };
    const effectiveDeadlineMs = Math.min(...deadlines);
    const deadlineAt = new Date(effectiveDeadlineMs).toISOString();
    // The provider cooldown extends beyond this invocation's useful lifetime:
    // leave the invocation blocked with a distinct blocker code; the ordinary
    // watchdog expires it at the REAL current time. No future-clock sweeps.
    if (input.cooldownEligibleAtMs >= effectiveDeadlineMs) {
      this.db.sqlite.prepare(`
        update reviewer_invocations
           set blocker_code = 'quota_cooldown_exceeds_lifetime',
               blocker_reason = ?,
               revision = revision + 1,
               updated_at = ?
         where id = ? and revision = ? and state = 'blocked_quota'
      `).run(
        `Provider cooldown extends beyond the invocation's effective lifetime (${deadlineAt}); awaiting natural expiry.`,
        (input.now ?? new Date()).toISOString(),
        input.invocationId,
        invocation.revision,
      );
      return { expired: false, deadlineAt };
    }
    return { expired: false, deadlineAt };
  }

  /**
   * Legacy helper kept for backward compatibility; delegates to recoverable
   * watchdog handling in `recovery.ts` when called through the broker/dispatcher.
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
      const expiredInv = this.db.sqlite.transaction((): ReviewerInvocation | undefined => {
        const res = this.db.sqlite.prepare(`
          update reviewer_invocations
             set state = 'expired',
                 revision = revision + 1,
                 updated_at = ?
           where id = ? and state not in ('settled', 'superseded', 'cancelled', 'expired')
        `).run(nowIso, row.id);
        if (res.changes <= 0) return undefined;
        const next = this.get(row.id);
        if (next) {
          enqueueExternalWorkflowEvent(this.db.sqlite, {
            eventId: `inv_expired_${next.id}_r${next.revision}`,
            eventType: "reviewer.invocation.expired",
            classification: "exception",
            workSessionId: next.workSessionId,
            workspaceSessionId: next.workspaceSessionId,
            aggregateId: next.id,
            aggregateRevision: next.revision,
            occurredAt: nowIso,
            invocationId: next.id,
            routeId: next.routeId,
            routeEpoch: next.routeEpoch,
            ...(next.enrollmentId ? { enrollmentId: next.enrollmentId } : {}),
            protocol: next.protocol,
            payload: {
              state: "expired",
            },
          });
        }
        return next;
      })();
      if (expiredInv) expiredIds.push(expiredInv.id);
    }
    return { expiredIds };
  }
}
