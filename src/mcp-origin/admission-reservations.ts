/**
 * Durable two-phase admission reservation persistence, ownership leases,
 * compare-and-swap lifecycle transitions, atomic event-delivery fencing,
 * durable reconciliation state, and execution quarantine eligibility
 * (K166-02, K166-05, K166-09, K166-23, K166-28, K166-29, K166-31, K166-33, K166-34).
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { shouldTolerateMissingTable } from "../db/schema-state.js";
import {
  workSessionAdmissionReservations,
  type WorkSessionAdmissionReservationRow,
} from "../db/schema.js";
import {
  AdmissionEventEnvelopeSchema,
  PlannedAdmissionRouteSchema,
  evaluateRecoveryEligibility,
  normalizePlannedAdmissionRouteContract,
  parseAndValidatePlannedRoute,
  validateAdmissionLease,
  validateAdmissionOwnership,
  type AdmissionEventEnvelope,
  type AdmissionExecutionEligibility,
  type AdmissionOwnershipFailureCode,
  type PlannedAdmissionRouteContract,
  type PlannedAdmissionRouteInput,
  type ReconciliationState,
  type RecoveryEligibility,
} from "./admission-contract.js";

export type AdmissionReservationStage =
  | "reserved"
  | "route_created"
  | "activated"
  | "finalized"
  | "cleanup_pending"
  | "compensated"
  | "failed";

export const DEFAULT_RESERVATION_TTL_MS = 5 * 60_000;
export const DEFAULT_ADMISSION_LEASE_MS = 60_000;
export const MAX_ADMISSION_RECOVERY_ATTEMPTS = 10;
export const DEFAULT_RECOVERY_BATCH_SIZE = 50;
export const DEFAULT_EVENT_REPLAY_BATCH_SIZE = 100;

const LEGAL_STAGE_TRANSITIONS: Record<AdmissionReservationStage, ReadonlySet<AdmissionReservationStage>> = {
  reserved: new Set(["route_created", "activated", "cleanup_pending", "compensated"]),
  route_created: new Set(["activated", "cleanup_pending", "compensated"]),
  activated: new Set(["finalized", "cleanup_pending", "compensated"]),
  cleanup_pending: new Set(["cleanup_pending", "compensated"]),
  finalized: new Set([]),
  compensated: new Set([]),
  failed: new Set(["cleanup_pending", "compensated"]),
};

export function isLegalReservationTransition(
  from: AdmissionReservationStage,
  to: AdmissionReservationStage,
): boolean {
  return LEGAL_STAGE_TRANSITIONS[from]?.has(to) ?? false;
}

export interface AdmissionReservation {
  id: string;
  workspaceSessionId: string;
  workSessionId: string;
  originId?: string;
  ownerPrincipalId: string;
  ownerContextId?: string;
  clientMutationId?: string;
  requestDigest: string;
  stage: AdmissionReservationStage;
  /** Strictly parsed contract; undefined when persisted JSON is corrupt or invalid. */
  plannedRoute?: PlannedAdmissionRouteContract;
  /** Non-empty when persisted `plannedRouteJson` failed validation (MUST never resume). */
  planInvalidCode?: string;
  planInvalidMessage?: string;
  routeId?: string;
  reviewThreadId?: string;
  expiresAt: string;
  ownerInstanceId?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
  lastHeartbeatAt?: string;
  revision: number;
  eventDeliveryPending: boolean;
  eventDeliveryError?: string;
  pendingEventId?: string;
  eventDeliveryRevision: number;
  pendingEventEnvelope?: AdmissionEventEnvelope;
  pendingEventEnvelopeInvalid?: string;
  reconciliationState: ReconciliationState;
  reconciliationCode?: string;
  reconciliationFirstDetectedAt?: string;
  reconciliationLastDetectedAt?: string;
  reconciliationResolvedAt?: string;
  recoveryAttempts: number;
  nextRetryAt?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

function normalizeReconciliationState(value: string | null | undefined): ReconciliationState {
  if (value === "inconsistent" || value === "quarantined" || value === "resolved") {
    return value;
  }
  return "normal";
}

function rowToReservation(row: WorkSessionAdmissionReservationRow): AdmissionReservation {
  const parsed = parseAndValidatePlannedRoute(row.plannedRouteJson, row.ownerPrincipalId);
  let pendingEventEnvelope: AdmissionEventEnvelope | undefined;
  let pendingEventEnvelopeInvalid: string | undefined;
  if (row.pendingEventEnvelopeJson) {
    try {
      const parsedEnv = AdmissionEventEnvelopeSchema.safeParse(JSON.parse(row.pendingEventEnvelopeJson));
      if (parsedEnv.success) pendingEventEnvelope = parsedEnv.data;
      else pendingEventEnvelopeInvalid = parsedEnv.error.issues.map((i) => i.message).join("; ");
    } catch (err) {
      pendingEventEnvelopeInvalid = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    id: row.id,
    workspaceSessionId: row.workspaceSessionId,
    workSessionId: row.workSessionId,
    originId: row.originId ?? undefined,
    ownerPrincipalId: row.ownerPrincipalId,
    ownerContextId: row.ownerContextId ?? undefined,
    clientMutationId: row.clientMutationId ?? undefined,
    requestDigest: row.requestDigest,
    stage: row.stage as AdmissionReservationStage,
    ...(parsed.ok
      ? { plannedRoute: parsed.plan }
      : { planInvalidCode: parsed.code, planInvalidMessage: parsed.message }),
    routeId: row.routeId ?? undefined,
    reviewThreadId: row.reviewThreadId ?? undefined,
    expiresAt: row.expiresAt,
    ownerInstanceId: row.ownerInstanceId ?? undefined,
    leaseToken: row.leaseToken ?? undefined,
    leaseExpiresAt: row.leaseExpiresAt ?? undefined,
    lastHeartbeatAt: row.lastHeartbeatAt ?? undefined,
    revision: Number(row.revision ?? 0),
    eventDeliveryPending: Number(row.eventDeliveryPending ?? 0) === 1,
    eventDeliveryError: row.eventDeliveryError ?? undefined,
    pendingEventId: row.pendingEventId ?? pendingEventEnvelope?.eventId ?? undefined,
    eventDeliveryRevision: Number(row.eventDeliveryRevision ?? 0),
    ...(pendingEventEnvelope ? { pendingEventEnvelope } : {}),
    ...(pendingEventEnvelopeInvalid ? { pendingEventEnvelopeInvalid } : {}),
    reconciliationState: normalizeReconciliationState(row.reconciliationState),
    reconciliationCode: row.reconciliationCode ?? undefined,
    reconciliationFirstDetectedAt: row.reconciliationFirstDetectedAt ?? undefined,
    reconciliationLastDetectedAt: row.reconciliationLastDetectedAt ?? undefined,
    reconciliationResolvedAt: row.reconciliationResolvedAt ?? undefined,
    recoveryAttempts: Number(row.recoveryAttempts ?? 0),
    nextRetryAt: row.nextRetryAt ?? undefined,
    errorMessage: row.errorMessage ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export type TransitionReservationResult =
  | { ok: true; reservation: AdmissionReservation }
  | {
      ok: false;
      code:
        | "not_found"
        | "illegal_transition"
        | "cas_conflict"
        | AdmissionOwnershipFailureCode;
      message: string;
    };

export type EventDeliveryUpdateResult =
  | { ok: true; deliveryRevision: number }
  | { ok: false; code: "stale_event_delivery"; message: string };

export function createAdmissionReservationStore(db: DatabaseHandle) {
  function get(id: string): AdmissionReservation | undefined {
    const row = db.db.select().from(workSessionAdmissionReservations)
      .where(eq(workSessionAdmissionReservations.id, id))
      .get();
    return row ? rowToReservation(row) : undefined;
  }

  function getByWorkSessionId(workSessionId: string): AdmissionReservation | undefined {
    const row = db.db.select().from(workSessionAdmissionReservations)
      .where(eq(workSessionAdmissionReservations.workSessionId, workSessionId))
      .get();
    return row ? rowToReservation(row) : undefined;
  }

  function findByOwnerMutation(ownerPrincipalId: string, clientMutationId: string): AdmissionReservation | undefined {
    const row = db.db.select().from(workSessionAdmissionReservations)
      .where(and(
        eq(workSessionAdmissionReservations.ownerPrincipalId, ownerPrincipalId),
        eq(workSessionAdmissionReservations.clientMutationId, clientMutationId),
      ))
      .get();
    return row ? rowToReservation(row) : undefined;
  }

  function createReservation(input: {
    workspaceSessionId: string;
    workSessionId: string;
    originId?: string;
    ownerPrincipalId: string;
    ownerContextId?: string;
    clientMutationId?: string;
    requestDigest: string;
    plannedRoute: PlannedAdmissionRouteInput | PlannedAdmissionRouteContract;
    ownerInstanceId?: string;
    leaseMs?: number;
    ttlMs?: number;
    nowMs?: number;
  }): AdmissionReservation {
    const normalizedPlan = "schemaVersion" in input.plannedRoute && "planDigest" in input.plannedRoute
      ? PlannedAdmissionRouteSchema.parse(input.plannedRoute)
      : normalizePlannedAdmissionRouteContract({
          ...input.plannedRoute,
          reservationOwnerPrincipalId: input.plannedRoute.reservationOwnerPrincipalId ?? input.ownerPrincipalId,
        });
    if (normalizedPlan.reservationOwnerPrincipalId !== input.ownerPrincipalId) {
      throw new Error(
        `admission_plan_owner_mismatch: Planned route reservation owner "${normalizedPlan.reservationOwnerPrincipalId}" must match reservation owner "${input.ownerPrincipalId}".`,
      );
    }
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const id = `adm_${randomUUID()}`;
    const expiresAt = new Date(nowMs + Math.max(1_000, input.ttlMs ?? DEFAULT_RESERVATION_TTL_MS)).toISOString();
    const leaseMs = Math.max(1_000, input.leaseMs ?? DEFAULT_ADMISSION_LEASE_MS);
    const ownerInstanceId = input.ownerInstanceId ?? `local:${process.pid}`;
    const leaseToken = `alease_${randomUUID()}`;
    const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();

    db.db.insert(workSessionAdmissionReservations).values({
      id,
      workspaceSessionId: input.workspaceSessionId,
      workSessionId: input.workSessionId,
      originId: input.originId ?? null,
      ownerPrincipalId: input.ownerPrincipalId,
      ownerContextId: input.ownerContextId ?? null,
      clientMutationId: input.clientMutationId ?? null,
      requestDigest: input.requestDigest,
      stage: "reserved",
      plannedRouteJson: JSON.stringify(normalizedPlan),
      routeId: null,
      reviewThreadId: null,
      expiresAt,
      ownerInstanceId,
      leaseToken,
      leaseExpiresAt,
      lastHeartbeatAt: nowIso,
      revision: 0,
      eventDeliveryPending: 0,
      eventDeliveryError: null,
      pendingEventEnvelopeJson: null,
      pendingEventId: null,
      eventDeliveryRevision: 0,
      reconciliationState: "normal",
      reconciliationCode: null,
      reconciliationFirstDetectedAt: null,
      reconciliationLastDetectedAt: null,
      reconciliationResolvedAt: null,
      recoveryAttempts: 0,
      nextRetryAt: null,
      errorMessage: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    }).run();
    return get(id)!;
  }

  /**
   * Guarded compare-and-swap stage transition (K166-05, K166-23).
   * Enforces legal lifecycle graph, exact `expectedStage`, mandatory
   * `expectedRevision` AND mandatory unexpired `expectedLeaseToken`, and
   * `changes === 1`.
   */
  function transitionReservation(input: {
    id: string;
    expectedStage: AdmissionReservationStage;
    expectedRevision: number;
    expectedLeaseToken: string;
    nextStage: AdmissionReservationStage;
    updates?: {
      routeId?: string | null;
      reviewThreadId?: string | null;
      plannedRoute?: PlannedAdmissionRouteContract;
      errorMessage?: string | null;
      recoveryAttempts?: number;
      nextRetryAt?: string | null;
      clearLease?: boolean;
      eventDeliveryPending?: boolean;
      eventDeliveryError?: string | null;
      pendingEventEnvelope?: AdmissionEventEnvelope | null;
      reconciliationState?: ReconciliationState;
      reconciliationCode?: string | null;
      reconciliationFirstDetectedAt?: string | null;
      reconciliationLastDetectedAt?: string | null;
      reconciliationResolvedAt?: string | null;
    };
    nowMs?: number;
  }): TransitionReservationResult {
    const nowMs = input.nowMs ?? Date.now();
    if (!isLegalReservationTransition(input.expectedStage, input.nextStage)) {
      return {
        ok: false,
        code: "illegal_transition",
        message: `Illegal admission reservation transition: "${input.expectedStage}" -> "${input.nextStage}".`,
      };
    }
    const existing = get(input.id);
    if (!existing) {
      return { ok: false, code: "not_found", message: `Admission reservation ${input.id} not found.` };
    }
    if (existing.stage !== input.expectedStage) {
      return {
        ok: false,
        code: "cas_conflict",
        message: `Reservation ${input.id} stage mismatch (expected ${input.expectedStage}, actual ${existing.stage}).`,
      };
    }
    // K166-23: Ownership authority (revision + unexpired lease token) is MANDATORY.
    const ownership = validateAdmissionOwnership(
      existing,
      { expectedRevision: input.expectedRevision, expectedLeaseToken: input.expectedLeaseToken },
      nowMs,
    );
    if (!ownership.ok) {
      return {
        ok: false,
        code: ownership.code,
        message: ownership.message,
      };
    }

    const nowIso = new Date(nowMs).toISOString();
    const u = input.updates;
    const envelopeUpdating = u?.pendingEventEnvelope !== undefined;
    const nextEventDeliveryRevision = envelopeUpdating
      ? existing.eventDeliveryRevision + 1
      : existing.eventDeliveryRevision;

    const result = db.db.update(workSessionAdmissionReservations)
      .set({
        stage: input.nextStage,
        revision: input.expectedRevision + 1,
        ...(u?.routeId !== undefined ? { routeId: u.routeId } : {}),
        ...(u?.reviewThreadId !== undefined ? { reviewThreadId: u.reviewThreadId } : {}),
        ...(u?.plannedRoute !== undefined ? { plannedRouteJson: JSON.stringify(u.plannedRoute) } : {}),
        ...(u?.errorMessage !== undefined ? { errorMessage: u.errorMessage } : {}),
        ...(u?.recoveryAttempts !== undefined ? { recoveryAttempts: u.recoveryAttempts } : {}),
        ...(u?.nextRetryAt !== undefined ? { nextRetryAt: u.nextRetryAt } : {}),
        ...(u?.clearLease ? { leaseToken: null, leaseExpiresAt: null } : {}),
        ...(u?.eventDeliveryPending !== undefined ? { eventDeliveryPending: u.eventDeliveryPending ? 1 : 0 } : {}),
        ...(u?.eventDeliveryError !== undefined ? { eventDeliveryError: u.eventDeliveryError } : {}),
        ...(envelopeUpdating
          ? {
              pendingEventEnvelopeJson: u.pendingEventEnvelope ? JSON.stringify(u.pendingEventEnvelope) : null,
              pendingEventId: u.pendingEventEnvelope ? u.pendingEventEnvelope.eventId : null,
              eventDeliveryRevision: nextEventDeliveryRevision,
            }
          : {}),
        ...(u?.reconciliationState !== undefined ? { reconciliationState: u.reconciliationState } : {}),
        ...(u?.reconciliationCode !== undefined ? { reconciliationCode: u.reconciliationCode } : {}),
        ...(u?.reconciliationFirstDetectedAt !== undefined
          ? { reconciliationFirstDetectedAt: u.reconciliationFirstDetectedAt }
          : {}),
        ...(u?.reconciliationLastDetectedAt !== undefined
          ? { reconciliationLastDetectedAt: u.reconciliationLastDetectedAt }
          : {}),
        ...(u?.reconciliationResolvedAt !== undefined ? { reconciliationResolvedAt: u.reconciliationResolvedAt } : {}),
        updatedAt: nowIso,
      })
      .where(and(
        eq(workSessionAdmissionReservations.id, input.id),
        eq(workSessionAdmissionReservations.stage, input.expectedStage),
        eq(workSessionAdmissionReservations.revision, input.expectedRevision),
        eq(workSessionAdmissionReservations.leaseToken, input.expectedLeaseToken),
      ))
      .run();
    if (result.changes !== 1) {
      return {
        ok: false,
        code: "cas_conflict",
        message: `Reservation ${input.id} changed concurrently during transition ${input.expectedStage} -> ${input.nextStage}.`,
      };
    }
    return { ok: true, reservation: get(input.id)! };
  }

  /**
   * Durably persist an unresolved reconciliation inconsistency / quarantine
   * independently of transient recovery lease ownership (K166-28).
   */
  function markReconciliationInconsistent(input: {
    id: string;
    expectedRevision: number;
    expectedLeaseToken: string;
    code: string;
    message: string;
    quarantine?: boolean;
    clearLease?: boolean;
    nowMs?: number;
  }): { ok: true; reservation: AdmissionReservation } | { ok: false; code: string; message: string } {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const existing = get(input.id);
    if (!existing) {
      return { ok: false, code: "not_found", message: `Admission reservation ${input.id} not found.` };
    }
    const ownership = validateAdmissionOwnership(
      existing,
      { expectedRevision: input.expectedRevision, expectedLeaseToken: input.expectedLeaseToken },
      nowMs,
    );
    if (!ownership.ok) {
      return { ok: false, code: ownership.code, message: ownership.message };
    }
    const targetState: ReconciliationState = input.quarantine ? "quarantined" : "inconsistent";
    const firstDetectedAt = existing.reconciliationFirstDetectedAt ?? nowIso;
    const clearLease = input.clearLease !== false;
    const updated = db.db.update(workSessionAdmissionReservations)
      .set({
        reconciliationState: targetState,
        reconciliationCode: input.code,
        reconciliationFirstDetectedAt: firstDetectedAt,
        reconciliationLastDetectedAt: nowIso,
        reconciliationResolvedAt: null,
        errorMessage: `${targetState}: ${input.code}: ${input.message}`,
        revision: existing.revision + 1,
        ...(clearLease ? { leaseToken: null, leaseExpiresAt: null } : {}),
        updatedAt: nowIso,
      })
      .where(and(
        eq(workSessionAdmissionReservations.id, existing.id),
        eq(workSessionAdmissionReservations.revision, input.expectedRevision),
        eq(workSessionAdmissionReservations.leaseToken, input.expectedLeaseToken),
      ))
      .run();
    if (updated.changes !== 1) {
      return { ok: false, code: "cas_conflict", message: `Reservation ${existing.id} changed concurrently while marking inconsistent.` };
    }
    return { ok: true, reservation: get(existing.id)! };
  }

  /**
   * Extend the live owner's lease during long-running materialization.
   * Refuses expired or mismatched leases so an already-lost owner can NEVER
   * resurrect ownership (K166-15, K166-34D, NC-27).
   */
  function heartbeatLease(input: {
    id: string;
    leaseToken: string;
    expectedRevision?: number;
    leaseMs?: number;
    nowMs?: number;
  }): { ok: true; leaseExpiresAt: string; revision: number } | { ok: false; code: AdmissionOwnershipFailureCode | "terminal" } {
    return db.sqlite.transaction(() => {
      const nowMs = input.nowMs ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const leaseExpiresAt = new Date(nowMs + Math.max(1_000, input.leaseMs ?? DEFAULT_ADMISSION_LEASE_MS)).toISOString();
      const existing = get(input.id);
      if (!existing) return { ok: false as const, code: "lease_mismatch" as const };
      if (existing.stage === "finalized" || existing.stage === "compensated") {
        return { ok: false as const, code: "terminal" as const };
      }
      if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
        return { ok: false as const, code: "revision_mismatch" as const };
      }
      const leaseCheck = validateAdmissionLease(existing, input.leaseToken, nowMs);
      if (!leaseCheck.ok) {
        return { ok: false as const, code: leaseCheck.code };
      }
      const updated = db.db.update(workSessionAdmissionReservations)
        .set({
          leaseExpiresAt,
          lastHeartbeatAt: nowIso,
          updatedAt: nowIso,
        })
        .where(and(
          eq(workSessionAdmissionReservations.id, input.id),
          eq(workSessionAdmissionReservations.leaseToken, input.leaseToken),
          eq(workSessionAdmissionReservations.leaseExpiresAt, existing.leaseExpiresAt!),
          eq(workSessionAdmissionReservations.revision, existing.revision),
          inArray(workSessionAdmissionReservations.stage, ["reserved", "route_created", "activated", "cleanup_pending"]),
        ))
        .run();
      if (updated.changes !== 1) return { ok: false as const, code: "lease_mismatch" as const };
      return { ok: true as const, leaseExpiresAt, revision: existing.revision };
    }).immediate();
  }

  /**
   * Bounded, fair selection of recovery candidates (K166-02, K166-31, K166-34).
   * - Excludes terminal, quarantined/inconsistent, and retry-exhausted rows in SQL.
   * - Orders deterministically by `(updated_at ASC, id ASC)` so repeatedly failing
   *   rows (which advance `updated_at` and `next_retry_at`) never starve newer work.
   * - Evaluates strict `evaluateRecoveryEligibility` on each fetched row so
   *   malformed lease/retry timestamps never silently bypass or wedge recovery.
   */
  function listRecoveryCandidates(
    nowMs: number = Date.now(),
    opts?: { limit?: number; afterUpdatedAt?: string; afterId?: string },
  ): { candidates: AdmissionReservation[]; hasMore: boolean; nextCursor?: { updatedAt: string; id: string } } {
    const limit = Math.max(1, Math.min(500, opts?.limit ?? DEFAULT_RECOVERY_BATCH_SIZE));
    // Fetch a small bounded window; filter live_owner / retry_deferred in JS so
    // malformed ISO timestamps are still handled strictly by evaluateRecoveryEligibility.
    const scanLimit = Math.max(limit * 4, 200);
    const hasCursor = Boolean(opts?.afterUpdatedAt && opts?.afterId);
    const rows = hasCursor
      ? db.sqlite.prepare(`
          select * from work_session_admission_reservations
           where stage in ('reserved', 'route_created', 'activated', 'cleanup_pending')
             and reconciliation_state = 'normal'
             and recovery_attempts < ?
             and (updated_at > ? or (updated_at = ? and id > ?))
           order by updated_at asc, id asc
           limit ?
        `).all(MAX_ADMISSION_RECOVERY_ATTEMPTS, opts!.afterUpdatedAt, opts!.afterUpdatedAt, opts!.afterId, scanLimit + 1) as Array<Record<string, unknown>>
      : db.sqlite.prepare(`
          select * from work_session_admission_reservations
           where stage in ('reserved', 'route_created', 'activated', 'cleanup_pending')
             and reconciliation_state = 'normal'
             and recovery_attempts < ?
           order by updated_at asc, id asc
           limit ?
        `).all(MAX_ADMISSION_RECOVERY_ATTEMPTS, scanLimit + 1) as Array<Record<string, unknown>>;

    const eligible: AdmissionReservation[] = [];
    let truncatedByLimit = false;
    let lastScanned: { updatedAt: string; id: string } | undefined;

    for (let i = 0; i < Math.min(rows.length, scanLimit); i += 1) {
      const r = rawRowToReservation(rows[i]!);
      lastScanned = { updatedAt: r.updatedAt, id: r.id };
      const elig = evaluateRecoveryEligibility({
        reservation: r,
        nowMs,
        maxAttempts: MAX_ADMISSION_RECOVERY_ATTEMPTS,
      });
      if (elig === "eligible") {
        if (eligible.length >= limit) {
          truncatedByLimit = true;
          break;
        }
        eligible.push(r);
      }
    }
    const hasMore = truncatedByLimit || rows.length > scanLimit;
    return {
      candidates: eligible,
      hasMore,
      ...(hasMore && lastScanned ? { nextCursor: lastScanned } : {}),
    };
  }

  /**
   * Atomically claim an eligible reservation for this recovery worker (K166-02, K166-31, K166-34D).
   * Resolves effective `nowMs` inside the immediate SQLite transaction when not
   * explicitly injected, and enforces `evaluateRecoveryEligibility` atomically.
   */
  function claimForRecovery(input: {
    id: string;
    recoveryInstanceId: string;
    leaseMs?: number;
    nowMs?: number;
  }): { ok: true; reservation: AdmissionReservation } | { ok: false; reason: Exclude<RecoveryEligibility, "eligible"> | "not_found" | "cas_conflict" } {
    const newLeaseToken = `alease_rec_${randomUUID()}`;

    return db.sqlite.transaction(() => {
      const nowMs = input.nowMs ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const newLeaseExpiresAt = new Date(nowMs + Math.max(1_000, input.leaseMs ?? DEFAULT_ADMISSION_LEASE_MS)).toISOString();
      const existing = get(input.id);
      if (!existing) return { ok: false as const, reason: "not_found" as const };
      const eligibility = evaluateRecoveryEligibility({
        reservation: existing,
        nowMs,
        maxAttempts: MAX_ADMISSION_RECOVERY_ATTEMPTS,
      });
      if (eligibility !== "eligible") {
        return { ok: false as const, reason: eligibility };
      }
      const updated = db.db.update(workSessionAdmissionReservations)
        .set({
          ownerInstanceId: input.recoveryInstanceId,
          leaseToken: newLeaseToken,
          leaseExpiresAt: newLeaseExpiresAt,
          lastHeartbeatAt: nowIso,
          revision: existing.revision + 1,
          updatedAt: nowIso,
        })
        .where(and(
          eq(workSessionAdmissionReservations.id, existing.id),
          eq(workSessionAdmissionReservations.stage, existing.stage),
          eq(workSessionAdmissionReservations.revision, existing.revision),
          eq(workSessionAdmissionReservations.reconciliationState, "normal"),
        ))
        .run();
      if (updated.changes !== 1) return { ok: false as const, reason: "cas_conflict" as const };
      return { ok: true as const, reservation: get(existing.id)! };
    }).immediate();
  }

  /**
   * Atomic conditional event acknowledgement (K166-29).
   * Succeeds ONLY when the exact `(reservationId, pendingEventId, expectedDeliveryRevision)`
   * is still pending (`event_delivery_pending = 1`).
   */
  function acknowledgeAdmissionEvent(input: {
    reservationId: string;
    eventId: string;
    expectedDeliveryRevision: number;
    nowMs?: number;
  }): EventDeliveryUpdateResult {
    return db.sqlite.transaction(() => {
      const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
      const result = db.sqlite.prepare(`
        update work_session_admission_reservations
           set event_delivery_pending = 0,
               pending_event_id = null,
               pending_event_envelope_json = null,
               event_delivery_error = null,
               event_delivery_revision = event_delivery_revision + 1,
               updated_at = ?
         where id = ?
           and event_delivery_pending = 1
           and pending_event_id = ?
           and event_delivery_revision = ?
      `).run(nowIso, input.reservationId, input.eventId, input.expectedDeliveryRevision);
      if (result.changes !== 1) {
        return {
          ok: false as const,
          code: "stale_event_delivery" as const,
          message: `Event ${input.eventId} (deliveryRevision=${input.expectedDeliveryRevision}) on reservation ${input.reservationId} is no longer pending.`,
        };
      }
      return { ok: true as const, deliveryRevision: input.expectedDeliveryRevision + 1 };
    }).immediate();
  }

  /**
   * Atomic conditional event failure recording (K166-29).
   * NEVER flips `event_delivery_pending` from `0` back to `1` and NEVER touches
   * an already-acknowledged or superseded event delivery!
   */
  function recordAdmissionEventFailure(input: {
    reservationId: string;
    eventId: string | null;
    expectedDeliveryRevision: number;
    error: string;
    nowMs?: number;
  }): EventDeliveryUpdateResult {
    return db.sqlite.transaction(() => {
      const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
      const result = input.eventId !== null
        ? db.sqlite.prepare(`
            update work_session_admission_reservations
               set event_delivery_error = ?,
                   updated_at = ?
             where id = ?
               and event_delivery_pending = 1
               and pending_event_id = ?
               and event_delivery_revision = ?
          `).run(input.error, nowIso, input.reservationId, input.eventId, input.expectedDeliveryRevision)
        : db.sqlite.prepare(`
            update work_session_admission_reservations
               set event_delivery_error = ?,
                   updated_at = ?
             where id = ?
               and event_delivery_pending = 1
               and pending_event_id is null
               and event_delivery_revision = ?
          `).run(input.error, nowIso, input.reservationId, input.expectedDeliveryRevision);
      if (result.changes !== 1) {
        return {
          ok: false as const,
          code: "stale_event_delivery" as const,
          message: `Late failure ignored: event ${String(input.eventId)} (deliveryRevision=${input.expectedDeliveryRevision}) on reservation ${input.reservationId} is already acknowledged or superseded.`,
        };
      }
      return { ok: true as const, deliveryRevision: input.expectedDeliveryRevision };
    }).immediate();
  }

  /**
   * Bounded pending-event delivery query ordered fairly by `(updated_at ASC, id ASC)` (K166-34).
   */
  function listPendingEventDeliveries(opts?: {
    limit?: number;
  }): { deliveries: AdmissionReservation[]; hasMore: boolean } {
    const limit = Math.max(1, Math.min(500, opts?.limit ?? DEFAULT_EVENT_REPLAY_BATCH_SIZE));
    const rows = db.sqlite.prepare(`
      select * from work_session_admission_reservations
       where event_delivery_pending = 1
         and stage in ('finalized', 'compensated')
       order by updated_at asc, id asc
       limit ?
    `).all(limit + 1) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    return {
      deliveries: rows.slice(0, limit).map(rawRowToReservation),
      hasMore,
    };
  }

  /**
   * Pure SQLite indexed aggregate health queries (K166-28, K166-34A).
   * Uses targeted indexed COUNT(*) queries so latency stays sub-millisecond
   * even with 100,000+ historical finalized reservations.
   */
  function countByHealth(): {
    cleanupPending: number;
    unrecoverable: number;
    eventDeliveryPending: number;
    inconsistent: number;
    quarantined: number;
  } {
    const cleanupRow = db.sqlite.prepare(`
      select
        count(*) as cleanupPending,
        coalesce(sum(case when recovery_attempts >= ? then 1 else 0 end), 0) as unrecoverable
      from work_session_admission_reservations
      where stage = 'cleanup_pending'
    `).get(MAX_ADMISSION_RECOVERY_ATTEMPTS) as { cleanupPending?: number; unrecoverable?: number } | undefined;

    const eventRow = db.sqlite.prepare(`
      select count(*) as eventDeliveryPending
      from work_session_admission_reservations
      where event_delivery_pending = 1
    `).get() as { eventDeliveryPending?: number } | undefined;

    const inconsistentRow = db.sqlite.prepare(`
      select
        count(*) as inconsistent,
        coalesce(sum(case when reconciliation_state = 'quarantined' then 1 else 0 end), 0) as quarantined
      from work_session_admission_reservations
      where reconciliation_state in ('inconsistent', 'quarantined')
    `).get() as { inconsistent?: number; quarantined?: number } | undefined;

    return {
      cleanupPending: Number(cleanupRow?.cleanupPending ?? 0),
      unrecoverable: Number(cleanupRow?.unrecoverable ?? 0),
      eventDeliveryPending: Number(eventRow?.eventDeliveryPending ?? 0),
      inconsistent: Number(inconsistentRow?.inconsistent ?? 0),
      quarantined: Number(inconsistentRow?.quarantined ?? 0),
    };
  }

  return {
    get,
    getByWorkSessionId,
    findByOwnerMutation,
    createReservation,
    transitionReservation,
    markReconciliationInconsistent,
    heartbeatLease,
    listRecoveryCandidates,
    claimForRecovery,
    acknowledgeAdmissionEvent,
    recordAdmissionEventFailure,
    listPendingEventDeliveries,
    countByHealth,
  };
}

function rawRowToReservation(r: Record<string, unknown>): AdmissionReservation {
  return rowToReservation({
    id: String(r.id),
    workspaceSessionId: String(r.workspace_session_id),
    workSessionId: String(r.work_session_id),
    originId: r.origin_id == null ? null : String(r.origin_id),
    ownerPrincipalId: String(r.owner_principal_id),
    ownerContextId: r.owner_context_id == null ? null : String(r.owner_context_id),
    clientMutationId: r.client_mutation_id == null ? null : String(r.client_mutation_id),
    requestDigest: String(r.request_digest),
    stage: String(r.stage),
    plannedRouteJson: String(r.planned_route_json),
    routeId: r.route_id == null ? null : String(r.route_id),
    reviewThreadId: r.review_thread_id == null ? null : String(r.review_thread_id),
    expiresAt: String(r.expires_at),
    ownerInstanceId: r.owner_instance_id == null ? null : String(r.owner_instance_id),
    leaseToken: r.lease_token == null ? null : String(r.lease_token),
    leaseExpiresAt: r.lease_expires_at == null ? null : String(r.lease_expires_at),
    lastHeartbeatAt: r.last_heartbeat_at == null ? null : String(r.last_heartbeat_at),
    revision: Number(r.revision ?? 0),
    eventDeliveryPending: Number(r.event_delivery_pending ?? 0),
    eventDeliveryError: r.event_delivery_error == null ? null : String(r.event_delivery_error),
    pendingEventEnvelopeJson: r.pending_event_envelope_json == null ? null : String(r.pending_event_envelope_json),
    pendingEventId: r.pending_event_id == null ? null : String(r.pending_event_id),
    eventDeliveryRevision: Number(r.event_delivery_revision ?? 0),
    reconciliationState: r.reconciliation_state == null ? "normal" : String(r.reconciliation_state),
    reconciliationCode: r.reconciliation_code == null ? null : String(r.reconciliation_code),
    reconciliationFirstDetectedAt: r.reconciliation_first_detected_at == null ? null : String(r.reconciliation_first_detected_at),
    reconciliationLastDetectedAt: r.reconciliation_last_detected_at == null ? null : String(r.reconciliation_last_detected_at),
    reconciliationResolvedAt: r.reconciliation_resolved_at == null ? null : String(r.reconciliation_resolved_at),
    recoveryAttempts: Number(r.recovery_attempts ?? 0),
    nextRetryAt: r.next_retry_at == null ? null : String(r.next_retry_at),
    errorMessage: r.error_message == null ? null : String(r.error_message),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  });
}

/**
 * Shared fail-closed admission execution eligibility check (K166-09, K166-33).
 *
 * Blocks executable dispatch, outbox delivery, origin-return claims, browser
 * turns, agent reassignment, ACP dispatch, and review-work resumption for any
 * session whose admission reservation is:
 *  - `reconciliation_state in ('inconsistent', 'quarantined')` -> `admission_inconsistent`
 *  - `stage = 'cleanup_pending'` with `recovery_attempts >= MAX` -> `recovery_exhausted`
 *  - `stage = 'cleanup_pending'` -> `cleanup_pending`
 *  - non-terminal (`reserved | route_created | activated`) while the session is
 *    no longer `drafting` -> `authority_unverified`
 *
 * Read-only inspection, owner diagnostics, and authorized repair remain allowed.
 * Tolerates missing table ONLY on positively validated pre-v166 schemas.
 */
export function evaluateAdmissionExecutionEligibility(
  db: DatabaseHandle,
  workSessionId: string,
): AdmissionExecutionEligibility {
  try {
    const rows = db.sqlite.prepare(`
      select id, stage, reconciliation_state as reconciliationState,
             reconciliation_code as reconciliationCode,
             recovery_attempts as recoveryAttempts,
             error_message as errorMessage
        from work_session_admission_reservations
       where work_session_id = ?
    `).all(workSessionId) as Array<{
      id: string;
      stage: string;
      reconciliationState?: string | null;
      reconciliationCode?: string | null;
      recoveryAttempts?: number | null;
      errorMessage?: string | null;
    }>;

    if (rows.length === 0) return { allowed: true };

    const VALID_STAGES = new Set(["reserved", "route_created", "activated", "finalized", "compensated", "cleanup_pending"]);
    const VALID_RECONCILE_STATES = new Set(["normal", "inconsistent", "quarantined", "resolved"]);

    for (const row of rows) {
      if (
        !VALID_STAGES.has(row.stage)
        || (row.reconciliationState != null && !VALID_RECONCILE_STATES.has(row.reconciliationState))
      ) {
        return {
          allowed: false,
          reason: "admission_inconsistent",
          reservationId: row.id,
          detail: `Admission reservation ${row.id} has unrecognized persisted state (stage=${JSON.stringify(row.stage)}, reconciliationState=${JSON.stringify(row.reconciliationState ?? null)}); failing closed.`,
        };
      }
      if (row.reconciliationState === "inconsistent" || row.reconciliationState === "quarantined") {
        return {
          allowed: false,
          reason: "admission_inconsistent",
          reservationId: row.id,
          detail: `Admission reservation ${row.id} is ${row.reconciliationState} (${row.reconciliationCode ?? row.errorMessage ?? "reconciliation failed"}); authorized repair required before execution.`,
        };
      }
      if (row.stage === "cleanup_pending") {
        const attempts = Number(row.recoveryAttempts ?? 0);
        if (attempts >= MAX_ADMISSION_RECOVERY_ATTEMPTS) {
          return {
            allowed: false,
            reason: "recovery_exhausted",
            reservationId: row.id,
            detail: `Admission reservation ${row.id} exhausted automatic cleanup retries (${attempts}/${MAX_ADMISSION_RECOVERY_ATTEMPTS}); operator intervention required.`,
          };
        }
        return {
          allowed: false,
          reason: "cleanup_pending",
          reservationId: row.id,
          detail: `Admission reservation ${row.id} has unresolved cleanup_pending state; execution blocked until recovery completes.`,
        };
      }
      if (row.stage === "reserved" || row.stage === "route_created" || row.stage === "activated") {
        const sessionRow = db.sqlite.prepare(
          "select status from work_sessions where id = ?",
        ).get(workSessionId) as { status?: string } | undefined;
        if (sessionRow && sessionRow.status !== "drafting") {
          return {
            allowed: false,
            reason: "authority_unverified",
            reservationId: row.id,
            detail: `Work session ${workSessionId} (${sessionRow.status}) has unfinalized admission reservation ${row.id} in stage "${row.stage}"; reconciliation required before execution.`,
          };
        }
      }
    }
    return { allowed: true };
  } catch (err) {
    if (shouldTolerateMissingTable(db, err, "work_session_admission_reservations", 166)) {
      return { allowed: true };
    }
    // Older v166 fixture DBs that haven't been migrated to v167 yet must still fail closed on real errors.
    throw err;
  }
}

/**
 * Compatibility helper delegating to the unified execution eligibility decision (K166-33).
 */
export function isSessionAdmissionCleanupPending(
  db: DatabaseHandle,
  workSessionId: string,
): boolean {
  return !evaluateAdmissionExecutionEligibility(db, workSessionId).allowed;
}

// Re-export cohesive admission authority modules for convenient imports.
export * from "./admission-contract.js";
export {
  finalizeAdmission,
  reconcileExistingAdmission,
  deliverAdmissionEventEnvelope,
  type FinalizeAdmissionInput,
  type FinalizeAdmissionResult,
  type ReconcileExistingAdmissionInput,
  type ReconcileExistingAdmissionResult,
  type DeliverAdmissionEventOutcome,
} from "./admission-finalization.js";
export {
  compensateAdmissionReservation,
  type CompensateAdmissionInput,
  type CompensationResult,
} from "./admission-compensation.js";
export {
  getAdmissionRecoveryHealth,
  recoverAbandonedAdmissionReservations,
  replayPendingAdmissionEvents,
  repairQuarantinedAdmission,
  type AdmissionRecoveryHealth,
  type AdmissionRecoveryRunResult,
  type RepairQuarantinedAdmissionInput,
  type RepairQuarantinedAdmissionResult,
} from "./admission-recovery.js";

/**
 * Maintain an admission reservation's ownership lease throughout slow async
 * materialization (K166-19). Renews every `Math.max(50, floor(leaseMs / 3))`,
 * aborts the AbortSignal immediately on ownership loss, exposes
 * `assertOwnership()` for boundary checks, and always clears the timer.
 */
export async function withAdmissionLease<T>(
  opts: {
    store: ReturnType<typeof createAdmissionReservationStore>;
    reservationId: string;
    leaseToken: string;
    leaseMs?: number;
    heartbeatIntervalMs?: number;
  },
  fn: (ctx: { signal: AbortSignal; assertOwnership: () => void; renewalCount: () => number }) => Promise<T>,
): Promise<T> {
  const leaseMs = Math.max(1_000, opts.leaseMs ?? DEFAULT_ADMISSION_LEASE_MS);
  const intervalMs = Math.max(50, opts.heartbeatIntervalMs ?? Math.floor(leaseMs / 3));
  const controller = new AbortController();
  let lostReason: string | undefined;
  let renewals = 0;

  const markLost = (reason: string) => {
    if (!lostReason) lostReason = reason;
    if (!controller.signal.aborted) controller.abort(new Error(reason));
  };

  const assertOwnership = () => {
    if (lostReason) {
      throw new Error(`admission_lease_lost: ${lostReason}`);
    }
    const check = opts.store.heartbeatLease({
      id: opts.reservationId,
      leaseToken: opts.leaseToken,
      leaseMs,
    });
    if (!check.ok && check.code !== "terminal") {
      markLost(`Lease heartbeat rejected (${check.code})`);
      throw new Error(`admission_lease_lost: ${check.code}`);
    }
    if (check.ok) renewals += 1;
  };

  const timer = setInterval(() => {
    try {
      const check = opts.store.heartbeatLease({
        id: opts.reservationId,
        leaseToken: opts.leaseToken,
        leaseMs,
      });
      if (!check.ok) {
        if (check.code === "terminal") {
          clearInterval(timer);
          return;
        }
        markLost(`Background lease heartbeat rejected (${check.code})`);
        clearInterval(timer);
        return;
      }
      renewals += 1;
    } catch (err) {
      markLost(`Background lease heartbeat error (${err instanceof Error ? err.message : String(err)})`);
      clearInterval(timer);
    }
  }, intervalMs);
  timer.unref?.();

  try {
    return await fn({
      signal: controller.signal,
      assertOwnership,
      renewalCount: () => renewals,
    });
  } finally {
    clearInterval(timer);
  }
}
