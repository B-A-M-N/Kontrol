import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, like, lt, lte, notInArray, or } from "drizzle-orm";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import { dispatchOutbox, type DispatchOutboxRow } from "./db/schema.js";

export type OutboxStatus = "pending" | "claimed" | "suspended" | "completed" | "failed" | "dead_lettered";

export interface DispatchOutboxEvent {
  id: string;
  eventType: string;
  aggregateId: string;
  aggregateRevision: number;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  /** Fencing token minted by the successful claim CAS. Present only while the
   * event is owned by an active claim; required for release/complete/fail. */
  claimToken?: string;
  /** Claim odometer (observability). Bumped on every claim. */
  attemptCount: number;
  /** Genuine dispatch failures. Drives backoff + dead-lettering. */
  failureCount: number;
  availableAt: string;
  claimedBy?: string;
  claimExpiresAt?: string;
  lastError?: string;
  createdAt: string;
  completedAt?: string;
}

/** Fencing identity for a claimed outbox event. */
export interface OutboxClaim {
  eventId: string;
  claimOwner: string;
  claimToken: string;
}

export interface DispatchOutbox {
  enqueue(input: {
    eventType: string;
    aggregateId: string;
    aggregateRevision?: number;
    payload?: Record<string, unknown>;
    availableAt?: string;
  }): DispatchOutboxEvent;

  /** Wake in-process consumers after a durable event is committed. Consumers
   * must still reconcile the database on startup; notifications are hints. */
  subscribe(listener: (event: DispatchOutboxEvent) => void, eventTypes?: string[]): () => void;

  /** Atomically claim the next available event for this worker. CAS on status. */
  claimNext(workerId: string, leaseMs: number, eventTypes?: string[], excludeAggregateIds?: string[]): DispatchOutboxEvent | null;

  /** Reap expired claims back to pending. Returns count requeued. */
  reapExpiredClaims(leaseMs: number): number;

  /**
   * F01 fencing: every claimed-event transition must present the exact
   * `claimToken` minted by the claiming claimNext(). The CAS also requires the
   * row to still be `claimed`, owned by `claimOwner`, and unexpired, so a
   * stale claimant whose lease lapsed and whose event was re-claimed by a
   * different worker cannot release, complete, or dead-letter foreign work.
   * Each returns true only when exactly one row was transitioned.
   */
  release(claim: OutboxClaim, retryDelayMs?: number, note?: string): boolean;

  markCompleted(claim: OutboxClaim): boolean;

  markFailed(claim: OutboxClaim, error: string, retryDelayMs: number): boolean;

  /** Preserve claimed work without retries until an explicit operator-driven resume. */
  markSuspended(claim: OutboxClaim, reason: string): boolean;

  /**
   * K17-014: suspend with a DURABLE eligible-retry time. Unlike
   * markSuspended (operator-resumed only), a quota-suspended row carries its
   * provider-instructed retryAt; the dispatcher's reconciliation sweep moves
   * it back to pending when the deadline elapses, preserving attempt history
   * and revalidating authority at the next dispatch.
   */
  markSuspendedUntil(claim: OutboxClaim, reason: string, eligibleAt: string): boolean;
  /** Move quota-suspended rows whose eligibleAt has elapsed back to pending. */
  resumeSuspendedDue(eventType: string, nowIso: string, limit?: number): number;
  /** K18-001: aggregate (invocation) IDs of due quota-blocked suspended rows. */
  dueQuotaBlockedAggregateIds(eventType: string, nowIso: string, limit?: number): string[];
  /** K19-001: exact due quota-blocked rows (id + aggregateId) for atomic per-row recovery. */
  dueQuotaBlockedRows(eventType: string, nowIso: string, limit?: number): Array<{ id: string; aggregateId: string }>;
  /**
   * K19-001: resume ONE exact outbox row inside the caller's transaction —
   * the caller must invoke this within the same SQLite transaction as the
   * invocation recovery so both sides commit or roll back together.
   * Returns true only when this exact row was still suspended with a
   * quota blocker and is now pending.
   */
  resumeSuspendedRowInTransaction(eventType: string, outboxId: string): boolean;
  /** K19-001: reconcile terminal-aggregate quota rows out of the due set without resuming. */
  reconcileTerminalQuotaRows(eventType: string, nowIso: string, limit?: number): number;
  /** Earliest eligibleAt among suspended rows for a reason prefix (ms). */
  earliestSuspendedEligibleAtMs(eventType: string, reasonPrefix: string): number | undefined;

  /** Resume durable events matching a payload identity and optional suspension reason prefix. */
  resumeSuspended(eventType: string, payloadKey: string, payloadValue: string, reasonPrefix?: string): number;
  /** Resume suspended events matching multiple JSON payload fields; when `provider === "chatgpt"`, also matches legacy payloads with null/omitted provider. */
  resumeSuspendedForProfileProvider?(eventType: string, profileId: string, provider: string, reasonPrefix?: string): number;
  resumeSuspendedByReason(eventType: string, reasonPrefix: string): number;

  get(id: string): DispatchOutboxEvent | undefined;
  listByAggregate(aggregateId: string): DispatchOutboxEvent[];

  listPending(limit?: number, eventTypes?: string[]): DispatchOutboxEvent[];
  /**
   * T-006: earliest `availableAt` among pending events (optionally filtered
   * by event type). The dispatcher schedules its single timer at the
   * earliest authoritative deadline across outbox retries and watchdogs, so
   * a later watchdog can never overwrite an earlier retry.
   */
  earliestPendingAvailableAtMs(eventTypes?: string[]): number | undefined;
  listByStatusPage(input: {
    status: OutboxStatus;
    eventTypes?: string[];
    limit?: number;
    after?: { createdAt: string; id: string };
  }): { events: DispatchOutboxEvent[]; nextAfter?: { createdAt: string; id: string }; hasMore: boolean };

  hasActive(eventType: string, aggregateId: string): boolean;
  hasLogical(eventType: string, aggregateId: string, aggregateRevision?: number): boolean;
  redriveDeadLetter(eventType: string, aggregateId: string, aggregateRevision?: number): DispatchOutboxEvent | null;

  close(): void;
}

export function createDispatchOutbox(
  stateDirOrHandle: string | DatabaseHandle,
): DispatchOutbox {
  const database =
    typeof stateDirOrHandle === "string" ? openDatabase(stateDirOrHandle) : stateDirOrHandle;
  const listeners = new Set<{ listener: (event: DispatchOutboxEvent) => void; eventTypes?: Set<string> }>();

  function notify(event: DispatchOutboxEvent): void {
    for (const entry of listeners) {
      if (entry.eventTypes && !entry.eventTypes.has(event.eventType)) continue;
      try { entry.listener(event); } catch { /* durable enqueue must not depend on an observer */ }
    }
  }

  function subscribe(listener: (event: DispatchOutboxEvent) => void, eventTypes?: string[]): () => void {
    const entry = { listener, eventTypes: eventTypes ? new Set(eventTypes) : undefined };
    listeners.add(entry);
    return () => { listeners.delete(entry); };
  }

  function enqueue(input: {
    eventType: string;
    aggregateId: string;
    aggregateRevision?: number;
    payload?: Record<string, unknown>;
    availableAt?: string;
  }): DispatchOutboxEvent {
    const now = new Date().toISOString();
    const aggregateRevision = input.aggregateRevision ?? payloadRevision(input.payload) ?? 0;
    const existing = getByLogical(input.eventType, input.aggregateId, aggregateRevision);
    if (existing) return existing;

    const id = `out_${randomUUID()}`;

    database.db
      .insert(dispatchOutbox)
      .values({
        id,
        eventType: input.eventType,
        aggregateId: input.aggregateId,
        aggregateRevision,
        payloadJson: JSON.stringify(input.payload ?? {}),
        status: "pending",
        attemptCount: 0,
        availableAt: input.availableAt ?? now,
        createdAt: now,
      })
      .run();

    const event: DispatchOutboxEvent = {
      id,
      eventType: input.eventType,
      aggregateId: input.aggregateId,
      aggregateRevision,
      payload: input.payload ?? {},
      status: "pending",
      attemptCount: 0,
      failureCount: 0,
      availableAt: input.availableAt ?? now,
      createdAt: now,
    };
    queueMicrotask(() => notify(event));
    return event;
  }

  function claimNext(workerId: string, leaseMs: number, eventTypes?: string[], excludeAggregateIds?: string[]): DispatchOutboxEvent | null {
    const now = new Date().toISOString();
    const claimExpiresAt = new Date(Date.now() + leaseMs).toISOString();

    const candidate = database.db
      .select()
      .from(dispatchOutbox)
      .where(and(
        eq(dispatchOutbox.status, "pending"),
        lte(dispatchOutbox.availableAt, now),
        ...(eventTypes?.length ? [inArray(dispatchOutbox.eventType, eventTypes)] : []),
        ...(excludeAggregateIds?.length ? [notInArray(dispatchOutbox.aggregateId, excludeAggregateIds)] : []),
      ))
      .orderBy(asc(dispatchOutbox.availableAt))
      .limit(1)
      .get();

    if (!candidate) return null;

    // Mint a fresh fencing token as part of the claim CAS. The token is the
    // authority for every subsequent transition; reaping clears it so a
    // reclaimed event always carries a token the old holder does not know.
    const claimToken = `clm_${randomUUID()}`;
    const updated = database.db
      .update(dispatchOutbox)
      .set({
        status: "claimed",
        claimedBy: workerId,
        claimExpiresAt,
        claimToken,
        attemptCount: candidate.attemptCount + 1,
      })
      .where(and(eq(dispatchOutbox.id, candidate.id), eq(dispatchOutbox.status, "pending")))
      .run();

    if (updated.changes === 0) return null;

    return rowToEvent(database.db.select().from(dispatchOutbox).where(eq(dispatchOutbox.id, candidate.id)).get()!);
  }

  function reapExpiredClaims(leaseMs: number): number {
    // The CAS uses the still-expired lease observed at selection time. A row
    // reset by another reaper and then freshly claimed has a new owner,
    // token, and lease, so this update intentionally matches zero rows.
    const cutoff = new Date(Date.now() - leaseMs).toISOString();
    const rows = database.db
      .select({
        id: dispatchOutbox.id,
        claimedBy: dispatchOutbox.claimedBy,
        claimToken: dispatchOutbox.claimToken,
        claimExpiresAt: dispatchOutbox.claimExpiresAt,
      })
      .from(dispatchOutbox)
      .where(and(eq(dispatchOutbox.status, "claimed"), lt(dispatchOutbox.claimExpiresAt, cutoff)))
      .all();

    let reaped = 0;
    for (const row of rows) {
      // Clearing the token invalidates the expired holder's fencing identity:
      // it can no longer release/complete/fail the row even if it wakes up.
      const result = database.db
        .update(dispatchOutbox)
        .set({ status: "pending", claimedBy: null, claimExpiresAt: null, claimToken: null })
        .where(and(
          eq(dispatchOutbox.id, row.id),
          eq(dispatchOutbox.status, "claimed"),
          ...(row.claimedBy === null ? [isNull(dispatchOutbox.claimedBy)] : [eq(dispatchOutbox.claimedBy, row.claimedBy)]),
          ...(row.claimToken === null ? [isNull(dispatchOutbox.claimToken)] : [eq(dispatchOutbox.claimToken, row.claimToken)]),
          ...(row.claimExpiresAt === null ? [isNull(dispatchOutbox.claimExpiresAt)] : [eq(dispatchOutbox.claimExpiresAt, row.claimExpiresAt)]),
          lt(dispatchOutbox.claimExpiresAt, cutoff),
        ))
        .run();
      reaped += result.changes;
    }
    return reaped;
  }

  function get(id: string): DispatchOutboxEvent | undefined {
    const value = database.db.select().from(dispatchOutbox).where(eq(dispatchOutbox.id, id)).get();
    return value ? rowToEvent(value) : undefined;
  }

  function listByAggregate(aggregateId: string): DispatchOutboxEvent[] {
    return database.db.select().from(dispatchOutbox).where(eq(dispatchOutbox.aggregateId, aggregateId)).orderBy(asc(dispatchOutbox.createdAt)).all().map(rowToEvent);
  }

  /**
   * Fenced ownership predicate. Requires the live claim identity: the row must
   * still be `claimed`, owned by the presenting `claimOwner`, carry the exact
   * `claimToken`, and have an unexpired lease. A claimant whose lease lapsed
   * and whose event was reaped (token cleared) or re-claimed (token rotated)
   * matches zero rows and therefore cannot mutate the event.
   */
  function fencedClaimWhere(claim: OutboxClaim) {
    return and(
      eq(dispatchOutbox.id, claim.eventId),
      eq(dispatchOutbox.status, "claimed"),
      eq(dispatchOutbox.claimedBy, claim.claimOwner),
      eq(dispatchOutbox.claimToken, claim.claimToken),
      or(isNull(dispatchOutbox.claimExpiresAt), gt(dispatchOutbox.claimExpiresAt, new Date().toISOString())),
    );
  }

  function release(claim: OutboxClaim, retryDelayMs = 0, note?: string): boolean {
    const availableAt = new Date(Date.now() + retryDelayMs).toISOString();
    const result = database.db
      .update(dispatchOutbox)
      .set({
        status: "pending",
        claimedBy: null,
        claimExpiresAt: null,
        claimToken: null,
        availableAt,
        lastError: note ?? null,
      })
      .where(fencedClaimWhere(claim))
      .run();
    return result.changes === 1;
  }

  function markCompleted(claim: OutboxClaim): boolean {
    const result = database.db
      .update(dispatchOutbox)
      .set({ status: "completed", completedAt: new Date().toISOString(), claimToken: null, claimedBy: null, claimExpiresAt: null })
      .where(fencedClaimWhere(claim))
      .run();
    return result.changes === 1;
  }

  function markFailed(claim: OutboxClaim, error: string, retryDelayMs: number): boolean {
    // Read the failure budget only under the fence so a stale holder cannot
    // inflate (or consume) another owner's retry budget.
    const row = database.db.select().from(dispatchOutbox).where(fencedClaimWhere(claim)).get();
    if (!row) return false;

    // Count THIS failure. Dead-lettering and backoff are keyed off genuine
    // failures, not claims — a claim reaped after a dispatcher crash must not
    // consume the failure budget (that was the pre-v21 bug).
    const failures = (row.failureCount ?? 0) + 1;
    if (failures >= 3) {
      const result = database.db
        .update(dispatchOutbox)
        .set({ status: "dead_lettered", failureCount: failures, lastError: error, claimToken: null, claimedBy: null, claimExpiresAt: null })
        .where(fencedClaimWhere(claim))
        .run();
      return result.changes === 1;
    }
    // Backoff exponent is (failures - 1): first retry waits retryDelayMs,
    // second waits 2×, matching the intended geometric schedule.
    const availableAt = new Date(
      Date.now() + retryDelayMs * Math.pow(2, failures - 1),
    ).toISOString();
    const result = database.db
      .update(dispatchOutbox)
      .set({
        status: "pending",
        claimedBy: null,
        claimExpiresAt: null,
        claimToken: null,
        failureCount: failures,
        lastError: error,
        availableAt,
      })
      .where(fencedClaimWhere(claim))
      .run();
    return result.changes === 1;
  }

  function markSuspended(claim: OutboxClaim, reason: string): boolean {
    const result = database.db.update(dispatchOutbox).set({
      status: "suspended", claimedBy: null, claimExpiresAt: null, claimToken: null, lastError: reason,
    }).where(fencedClaimWhere(claim)).run();
    return result.changes === 1;
  }

  // K17-014: durable quota recovery. The eligible time lives in
  // available_at; a due-row sweep restores `pending` without consuming the
  // failure budget (a provider-instructed quota wait is not a failure).
  function markSuspendedUntil(claim: OutboxClaim, reason: string, eligibleAt: string): boolean {
    const result = database.db.update(dispatchOutbox).set({
      status: "suspended", claimedBy: null, claimExpiresAt: null, claimToken: null,
      lastError: reason, availableAt: eligibleAt,
    }).where(fencedClaimWhere(claim)).run();
    return result.changes === 1;
  }

  // K18-001/K18-002: quota recovery is the ONLY time-driven automatic
  // recovery, and it is selected by exact typed blocker prefix IN SQL (never
  // a page-then-filter that unrelated suspended rows can obstruct). The
  // dispatcher pairs this with recoverFromBlocker so the invocation and its
  // outbox obligation transition atomically to dispatch eligibility.
  function resumeSuspendedDue(eventType: string, nowIso: string, limit = 50): number {
    const candidates = database.sqlite.prepare(`
      select id, last_error, aggregate_id from dispatch_outbox
      where event_type = ? and status = 'suspended'
        and available_at is not null and available_at <= ?
        and substr(coalesce(last_error, ''), 1, ?) = ?
      order by available_at asc limit ?
    `).all(eventType, nowIso, "blocked_quota:".length, "blocked_quota:", limit) as Array<{
      id: string;
      last_error: string | null;
      aggregate_id: string;
    }>;
    let resumed = 0;
    for (const row of candidates) {
      const result = database.db.update(dispatchOutbox).set({
        status: "pending", claimedBy: null, claimExpiresAt: null, claimToken: null,
      }).where(and(
        eq(dispatchOutbox.id, row.id),
        eq(dispatchOutbox.status, "suspended"),
        // Blocker prefix re-checked under the fence so a concurrent
        // operator-driven suspension disposition can never be auto-resumed.
        like(dispatchOutbox.lastError, "blocked_quota:%"),
      )).run();
      resumed += result.changes;
    }
    return resumed;
  }

  /** Aggregate IDs of due quota-blocked rows for canonical invocation recovery. */
  function dueQuotaBlockedAggregateIds(eventType: string, nowIso: string, limit = 50): string[] {
    const rows = database.sqlite.prepare(`
      select aggregate_id from dispatch_outbox
      where event_type = ? and status = 'suspended'
        and available_at is not null and available_at <= ?
        and substr(coalesce(last_error, ''), 1, ?) = ?
      order by available_at asc limit ?
    `).all(eventType, nowIso, "blocked_quota:".length, "blocked_quota:", limit) as Array<{ aggregate_id: string }>;
    return rows.map((row) => row.aggregate_id);
  }

  /** K19-001: exact due quota-blocked rows for per-row atomic recovery. */
  function dueQuotaBlockedRows(eventType: string, nowIso: string, limit = 50): Array<{ id: string; aggregateId: string }> {
    const rows = database.sqlite.prepare(`
      select id, aggregate_id as aggregateId from dispatch_outbox
      where event_type = ? and status = 'suspended'
        and available_at is not null and available_at <= ?
        and substr(coalesce(last_error, ''), 1, ?) = ?
      order by available_at asc limit ?
    `).all(eventType, nowIso, "blocked_quota:".length, "blocked_quota:", limit) as Array<{ id: string; aggregateId: string }>;
    return rows;
  }

  /**
   * K19-001: resume ONE exact row, for use INSIDE the caller's transaction.
   * Never selects "the next eligible row" — the caller binds the invocation
   * recovery and THIS row in the same commit/rollback.
   */
  function resumeSuspendedRowInTransaction(eventType: string, outboxId: string): boolean {
    const result = database.db.update(dispatchOutbox).set({
      status: "pending", claimedBy: null, claimExpiresAt: null, claimToken: null,
    }).where(and(
      eq(dispatchOutbox.id, outboxId),
      eq(dispatchOutbox.eventType, eventType),
      eq(dispatchOutbox.status, "suspended"),
      like(dispatchOutbox.lastError, "blocked_quota:%"),
    )).run();
    return result.changes > 0;
  }

  /**
   * K19-001: quota rows whose aggregate invocation is TERMINAL must leave the
   * due set — dead-letter them with a terminal note instead of resuming, so
   * they cannot repeatedly obstruct other recovery. Bounded page.
   */
  function reconcileTerminalQuotaRows(eventType: string, nowIso: string, limit = 50): number {
    const rows = dueQuotaBlockedRows(eventType, nowIso, limit);
    let reconciled = 0;
    for (const row of rows) {
      const aggregate = database.sqlite.prepare(
        "select state from reviewer_invocations where id = ?",
      ).get(row.aggregateId) as { state?: string } | undefined;
      if (!aggregate || !["settled", "superseded", "cancelled", "expired"].includes(aggregate.state ?? "")) {
        continue;
      }
      const result = database.db.update(dispatchOutbox).set({
        status: "dead_lettered",
        lastError: `blocked_quota: aggregate_terminal (${aggregate.state})`,
        claimToken: null,
        claimedBy: null,
        claimExpiresAt: null,
        completedAt: nowIso,
      }).where(and(eq(dispatchOutbox.id, row.id), eq(dispatchOutbox.status, "suspended"))).run();
      if (result.changes > 0) reconciled++;
    }
    return reconciled;
  }

  function earliestSuspendedEligibleAtMs(eventType: string, reasonPrefix: string): number | undefined {
    const rows = database.sqlite.prepare(`
      select available_at from dispatch_outbox
      where event_type = ? and status = 'suspended'
        and substr(coalesce(last_error, ''), 1, ?) = ?
        and available_at is not null
      order by available_at asc limit 1
    `).all(eventType, reasonPrefix.length, reasonPrefix) as Array<{ available_at: string }>;
    const row = rows[0];
    if (!row?.available_at) return undefined;
    const ms = Date.parse(row.available_at);
    return Number.isFinite(ms) ? ms : undefined;
  }

  function resumeSuspended(eventType: string, payloadKey: string, payloadValue: string, reasonPrefix?: string): number {
    if (!/^[A-Za-z0-9_]+$/.test(payloadKey)) throw new Error("Outbox resume payload key is invalid.");
    if (reasonPrefix !== undefined && (reasonPrefix.length === 0 || reasonPrefix.length > 160 || /[\r\n\0]/.test(reasonPrefix))) {
      throw new Error("Outbox resume reason prefix is invalid.");
    }
    const path = `$."${payloadKey}"`;
    const reasonClause = reasonPrefix === undefined ? "" : " and substr(last_error, 1, ?) = ?";
    const parameters = reasonPrefix === undefined
      ? [eventType, path, payloadValue]
      : [eventType, path, payloadValue, reasonPrefix.length, reasonPrefix];
    const candidates = database.sqlite.prepare(`select id from dispatch_outbox
      where event_type = ? and status = 'suspended' and json_extract(payload_json, ?) = ?${reasonClause}`).all(...parameters) as Array<{ id: string }>;
    let resumed = 0;
    const now = new Date().toISOString();
    for (const candidate of candidates) {
      const result = database.sqlite.prepare(`update dispatch_outbox
        set status = 'pending', available_at = ?, last_error = null
        where id = ? and status = 'suspended'`).run(now, candidate.id);
      if (result.changes !== 1) continue;
      const row = database.db.select().from(dispatchOutbox).where(eq(dispatchOutbox.id, candidate.id)).get();
      if (row) queueMicrotask(() => notify(rowToEvent(row)));
      resumed += 1;
    }
    return resumed;
  }

  function resumeSuspendedForProfileProvider(
    eventType: string,
    profileId: string,
    provider: string,
    reasonPrefix?: string,
  ): number {
    if (reasonPrefix !== undefined && (reasonPrefix.length === 0 || reasonPrefix.length > 160 || /[\r\n\0]/.test(reasonPrefix))) {
      throw new Error("Outbox resume reason prefix is invalid.");
    }
    const normProvider = provider.trim().toLowerCase() || "chatgpt";
    const reasonClause = reasonPrefix === undefined ? "" : " and substr(last_error, 1, ?) = ?";
    const providerClause = normProvider === "chatgpt"
      ? " and (lower(coalesce(json_extract(payload_json, '$.\"provider\"'), 'chatgpt')) = 'chatgpt')"
      : " and lower(coalesce(json_extract(payload_json, '$.\"provider\"'), '')) = ?";
    const parameters: unknown[] = normProvider === "chatgpt"
      ? (reasonPrefix === undefined ? [eventType, profileId] : [eventType, profileId, reasonPrefix.length, reasonPrefix])
      : (reasonPrefix === undefined ? [eventType, profileId, normProvider] : [eventType, profileId, normProvider, reasonPrefix.length, reasonPrefix]);
    const candidates = database.sqlite.prepare(`select id from dispatch_outbox
      where event_type = ? and status = 'suspended'
        and json_extract(payload_json, '$."profileId"') = ?${providerClause}${reasonClause}`).all(...parameters) as Array<{ id: string }>;
    let resumed = 0;
    const now = new Date().toISOString();
    for (const candidate of candidates) {
      const result = database.sqlite.prepare(`update dispatch_outbox
        set status = 'pending', available_at = ?, last_error = null
        where id = ? and status = 'suspended'`).run(now, candidate.id);
      if (result.changes !== 1) continue;
      const row = database.db.select().from(dispatchOutbox).where(eq(dispatchOutbox.id, candidate.id)).get();
      if (row) queueMicrotask(() => notify(rowToEvent(row)));
      resumed += 1;
    }
    return resumed;
  }

  function resumeSuspendedByReason(eventType: string, reasonPrefix: string): number {
    if (reasonPrefix.length === 0 || reasonPrefix.length > 160 || /[\r\n\0]/.test(reasonPrefix)) {
      throw new Error("Outbox resume reason prefix is invalid.");
    }
    const candidates = database.sqlite.prepare(`select id from dispatch_outbox
      where event_type = ? and status = 'suspended' and substr(last_error, 1, ?) = ?`).all(
      eventType,
      reasonPrefix.length,
      reasonPrefix,
    ) as Array<{ id: string }>;
    let resumed = 0;
    const now = new Date().toISOString();
    for (const candidate of candidates) {
      const result = database.sqlite.prepare(`update dispatch_outbox
        set status = 'pending', available_at = ?, last_error = null
        where id = ? and status = 'suspended'`).run(now, candidate.id);
      if (result.changes !== 1) continue;
      const row = database.db.select().from(dispatchOutbox).where(eq(dispatchOutbox.id, candidate.id)).get();
      if (row) queueMicrotask(() => notify(rowToEvent(row)));
      resumed += 1;
    }
    return resumed;
  }

  function listPending(limit = 50, eventTypes?: string[]): DispatchOutboxEvent[] {
    return database.db
      .select()
      .from(dispatchOutbox)
      .where(and(eq(dispatchOutbox.status, "pending"), ...(eventTypes?.length ? [inArray(dispatchOutbox.eventType, eventTypes)] : [])))
      .orderBy(asc(dispatchOutbox.availableAt))
      .limit(limit)
      .all()
      .map(rowToEvent);
  }

  function earliestPendingAvailableAtMs(eventTypes?: string[]): number | undefined {
    const row = database.db
      .select({ availableAt: dispatchOutbox.availableAt })
      .from(dispatchOutbox)
      .where(and(eq(dispatchOutbox.status, "pending"), ...(eventTypes?.length ? [inArray(dispatchOutbox.eventType, eventTypes)] : [])))
      .orderBy(asc(dispatchOutbox.availableAt))
      .limit(1)
      .get();
    if (!row?.availableAt) return undefined;
    const ms = Date.parse(row.availableAt);
    return Number.isFinite(ms) ? ms : undefined;
  }

  function listByStatusPage(input: {
    status: OutboxStatus;
    eventTypes?: string[];
    limit?: number;
    after?: { createdAt: string; id: string };
  }): { events: DispatchOutboxEvent[]; nextAfter?: { createdAt: string; id: string }; hasMore: boolean } {
    const limit = Math.max(1, Math.min(500, Math.trunc(input.limit ?? 100)));
    const rows = database.db.select().from(dispatchOutbox).where(and(
      eq(dispatchOutbox.status, input.status),
      ...(input.eventTypes?.length ? [inArray(dispatchOutbox.eventType, input.eventTypes)] : []),
      ...(input.after ? [or(
        gt(dispatchOutbox.createdAt, input.after.createdAt),
        and(eq(dispatchOutbox.createdAt, input.after.createdAt), gt(dispatchOutbox.id, input.after.id)),
      )!] : []),
    )).orderBy(asc(dispatchOutbox.createdAt), asc(dispatchOutbox.id)).limit(limit + 1).all();
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).map(rowToEvent);
    const last = page.at(-1);
    return {
      events: page,
      ...(hasMore && last ? { nextAfter: { createdAt: last.createdAt, id: last.id } } : {}),
      hasMore,
    };
  }

  function hasActive(eventType: string, aggregateId: string): boolean {
    const row = database.db
      .select({ id: dispatchOutbox.id })
      .from(dispatchOutbox)
      .where(and(
        eq(dispatchOutbox.eventType, eventType),
        eq(dispatchOutbox.aggregateId, aggregateId),
        or(eq(dispatchOutbox.status, "pending"), eq(dispatchOutbox.status, "claimed"), eq(dispatchOutbox.status, "suspended")),
      ))
      .limit(1)
      .get();
    return Boolean(row);
  }

  function hasLogical(eventType: string, aggregateId: string, aggregateRevision = 0): boolean {
    return Boolean(getByLogical(eventType, aggregateId, aggregateRevision));
  }

  function redriveDeadLetter(eventType: string, aggregateId: string, aggregateRevision = 0): DispatchOutboxEvent | null {
    const existing = getByLogical(eventType, aggregateId, aggregateRevision);
    if (!existing || existing.status !== "dead_lettered") return null;
    const now = new Date().toISOString();
    const result = database.sqlite.transaction(() => {
      const update = database.sqlite.prepare(
        `update dispatch_outbox
            set status = 'pending', attempt_count = 0, failure_count = 0,
                available_at = ?, claimed_by = null, claim_expires_at = null,
                claim_token = null, last_error = null, completed_at = null
          where id = ? and status = 'dead_lettered'
            and failure_count = ? and attempt_count = ?`,
      ).run(now, existing.id, existing.failureCount, existing.attemptCount);
      // Re-read inside the same transaction so the caller can never observe
      // a row changed between CAS and projection.
      const row = update.changes === 1
        ? database.db.select().from(dispatchOutbox).where(eq(dispatchOutbox.id, existing.id)).get()
        : undefined;
      return { update, row };
    })();
    if (result.update.changes !== 1) return null;
    const event = result.row ? rowToEvent(result.row) : null;
    if (event) queueMicrotask(() => notify(event));
    return event;
  }

  function getByLogical(eventType: string, aggregateId: string, aggregateRevision: number): DispatchOutboxEvent | null {
    const row = database.db
      .select()
      .from(dispatchOutbox)
      .where(and(
        eq(dispatchOutbox.eventType, eventType),
        eq(dispatchOutbox.aggregateId, aggregateId),
        eq(dispatchOutbox.aggregateRevision, aggregateRevision),
      ))
      .limit(1)
      .get();
    return row ? rowToEvent(row) : null;
  }

  // P1 #11: DB owned by server
  function close(): void { }

  return {
    enqueue,
    subscribe,
    claimNext,
    reapExpiredClaims,
    release,
    markCompleted,
    markFailed,
    markSuspended,
    markSuspendedUntil,
    resumeSuspendedDue,
    dueQuotaBlockedAggregateIds,
    dueQuotaBlockedRows,
    resumeSuspendedRowInTransaction,
    reconcileTerminalQuotaRows,
    earliestSuspendedEligibleAtMs,
    resumeSuspended,
    resumeSuspendedForProfileProvider,
    resumeSuspendedByReason,
    get,
    listByAggregate,
    listPending,
    earliestPendingAvailableAtMs,
    listByStatusPage,
    hasActive,
    hasLogical,
    redriveDeadLetter,
    close,
  };
}

function payloadRevision(payload: Record<string, unknown> | undefined): number | undefined {
  const revision = payload?.revision;
  return typeof revision === "number" && Number.isInteger(revision) && revision >= 0
    ? revision
    : undefined;
}

function rowToEvent(row: DispatchOutboxRow): DispatchOutboxEvent {
  return {
    id: row.id,
    eventType: row.eventType,
    aggregateId: row.aggregateId,
    aggregateRevision: row.aggregateRevision ?? 0,
    payload: JSON.parse(row.payloadJson) as Record<string, unknown>,
    status: row.status as OutboxStatus,
    attemptCount: row.attemptCount ?? 0,
    failureCount: row.failureCount ?? 0,
    availableAt: row.availableAt,
    claimedBy: row.claimedBy ?? undefined,
    claimExpiresAt: row.claimExpiresAt ?? undefined,
    claimToken: row.claimToken ?? undefined,
    lastError: row.lastError ?? undefined,
    createdAt: row.createdAt,
    completedAt: row.completedAt ?? undefined,
  };
}
