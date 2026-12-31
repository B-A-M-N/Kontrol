/**
 * Durable two-phase admission reservation persistence, ownership leases, and
 * compare-and-swap lifecycle transitions (K166-02, K166-05, K166-09).
 *
 * Generic unguarded `updateStage()` is intentionally eliminated: every stage
 * mutation goes through `transitionReservation()` with exact expected stage,
 * expected revision, optional expected leaseToken, legal-transition checking,
 * and `changes === 1` enforcement.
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
  normalizePlannedAdmissionRouteContract,
  parseAndValidatePlannedRoute,
  validateAdmissionLease,
  type AdmissionEventEnvelope,
  type PlannedAdmissionRouteContract,
  type PlannedAdmissionRouteInput,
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
  pendingEventEnvelope?: AdmissionEventEnvelope;
  pendingEventEnvelopeInvalid?: string;
  recoveryAttempts: number;
  nextRetryAt?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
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
    ...(pendingEventEnvelope ? { pendingEventEnvelope } : {}),
    ...(pendingEventEnvelopeInvalid ? { pendingEventEnvelopeInvalid } : {}),
    recoveryAttempts: Number(row.recoveryAttempts ?? 0),
    nextRetryAt: row.nextRetryAt ?? undefined,
    errorMessage: row.errorMessage ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export type TransitionReservationResult =
  | { ok: true; reservation: AdmissionReservation }
  | { ok: false; code: "not_found" | "illegal_transition" | "cas_conflict" | "lease_mismatch" | "lease_invalid" | "lease_expired"; message: string };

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
      recoveryAttempts: 0,
      nextRetryAt: null,
      errorMessage: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    }).run();
    return get(id)!;
  }

  /**
   * Guarded compare-and-swap stage transition (K166-05).
   * Enforces legal lifecycle graph, exact `expectedStage`, exact `expectedRevision`,
   * optional `expectedLeaseToken`, and `changes === 1`.
   */
  function transitionReservation(input: {
    id: string;
    expectedStage: AdmissionReservationStage;
    expectedRevision: number;
    expectedLeaseToken?: string;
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
    if (existing.stage !== input.expectedStage || existing.revision !== input.expectedRevision) {
      return {
        ok: false,
        code: "cas_conflict",
        message: `Reservation ${input.id} CAS mismatch (expected ${input.expectedStage}@r${input.expectedRevision}, actual ${existing.stage}@r${existing.revision}).`,
      };
    }
    if (input.expectedLeaseToken !== undefined) {
      const leaseCheck = validateAdmissionLease(existing, input.expectedLeaseToken, nowMs);
      if (!leaseCheck.ok) {
        return {
          ok: false,
          code: leaseCheck.code,
          message: leaseCheck.message,
        };
      }
    }
    const nowIso = new Date(nowMs).toISOString();
    const u = input.updates;
    const predicates = [
      eq(workSessionAdmissionReservations.id, input.id),
      eq(workSessionAdmissionReservations.stage, input.expectedStage),
      eq(workSessionAdmissionReservations.revision, input.expectedRevision),
    ];
    if (input.expectedLeaseToken !== undefined) {
      predicates.push(eq(workSessionAdmissionReservations.leaseToken, input.expectedLeaseToken));
    }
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
        ...(u?.pendingEventEnvelope !== undefined
          ? { pendingEventEnvelopeJson: u.pendingEventEnvelope ? JSON.stringify(u.pendingEventEnvelope) : null }
          : {}),
        updatedAt: nowIso,
      })
      .where(and(...predicates))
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
   * Extend the live owner's lease during long-running materialization.
   * Refuses expired or mismatched leases so an already-lost owner can NEVER
   * resurrect ownership (K166-15, NC-27).
   */
  function heartbeatLease(input: {
    id: string;
    leaseToken: string;
    leaseMs?: number;
    nowMs?: number;
  }): { ok: true; leaseExpiresAt: string; revision: number } | { ok: false; code: "lease_mismatch" | "lease_invalid" | "lease_expired" | "terminal" } {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseExpiresAt = new Date(nowMs + Math.max(1_000, input.leaseMs ?? DEFAULT_ADMISSION_LEASE_MS)).toISOString();
    return db.sqlite.transaction(() => {
      const existing = get(input.id);
      if (!existing) return { ok: false as const, code: "lease_mismatch" as const };
      if (existing.stage === "finalized" || existing.stage === "compensated") {
        return { ok: false as const, code: "terminal" as const };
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
          inArray(workSessionAdmissionReservations.stage, ["reserved", "route_created", "activated", "cleanup_pending"]),
        ))
        .run();
      if (updated.changes !== 1) return { ok: false as const, code: "lease_mismatch" as const };
      return { ok: true as const, leaseExpiresAt, revision: existing.revision };
    }).immediate();
  }

  /**
   * Atomically list candidate reservations eligible for recovery (K166-02).
   * Fresh unexpired reservations owned by a live lease are NEVER included.
   * Malformed/unparseable `leaseExpiresAt` values are treated as expired so they
   * cannot wedge permanently behind lexicographic string comparison.
   */
  function listRecoveryCandidates(nowMs: number = Date.now()): AdmissionReservation[] {
    const rows = db.db.select().from(workSessionAdmissionReservations)
      .where(inArray(workSessionAdmissionReservations.stage, ["reserved", "route_created", "activated", "cleanup_pending"]))
      .all();
    return rows
      .filter((row) => {
        if (row.leaseExpiresAt) {
          const leaseMs = Date.parse(row.leaseExpiresAt);
          if (Number.isFinite(leaseMs) && leaseMs > nowMs) return false;
        }
        if (row.nextRetryAt) {
          const retryMs = Date.parse(row.nextRetryAt);
          if (Number.isFinite(retryMs) && retryMs > nowMs) return false;
        }
        return true;
      })
      .map(rowToReservation);
  }

  /**
   * Atomically claim an abandoned/retry-due reservation for this recovery worker.
   * Refuses fresh reservations whose owner lease is still active!
   */
  function claimForRecovery(input: {
    id: string;
    recoveryInstanceId: string;
    leaseMs?: number;
    nowMs?: number;
  }): { ok: true; reservation: AdmissionReservation } | { ok: false; reason: "not_found" | "terminal" | "live_owner" | "retry_deferred" | "cas_conflict" } {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const newLeaseToken = `alease_rec_${randomUUID()}`;
    const newLeaseExpiresAt = new Date(nowMs + Math.max(1_000, input.leaseMs ?? DEFAULT_ADMISSION_LEASE_MS)).toISOString();

    return db.sqlite.transaction(() => {
      const existing = get(input.id);
      if (!existing) return { ok: false as const, reason: "not_found" as const };
      if (existing.stage === "finalized" || existing.stage === "compensated") {
        return { ok: false as const, reason: "terminal" as const };
      }
      if (existing.leaseExpiresAt) {
        const leaseMs = Date.parse(existing.leaseExpiresAt);
        if (Number.isFinite(leaseMs) && leaseMs > nowMs) {
          return { ok: false as const, reason: "live_owner" as const };
        }
      }
      if (existing.nextRetryAt) {
        const retryMs = Date.parse(existing.nextRetryAt);
        if (Number.isFinite(retryMs) && retryMs > nowMs) {
          return { ok: false as const, reason: "retry_deferred" as const };
        }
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
        ))
        .run();
      if (updated.changes !== 1) return { ok: false as const, reason: "cas_conflict" as const };
      return { ok: true as const, reservation: get(existing.id)! };
    }).immediate();
  }

  /** Record post-commit event notification delivery state WITHOUT touching stage (K166-03/17/18). */
  function markEventDeliveryStatus(
    id: string,
    pending: boolean,
    error?: string | null,
    expectedEventId?: string,
  ): void {
    const nowIso = new Date().toISOString();
    if (!pending && expectedEventId) {
      // Only clear if the envelope still matches expectedEventId so concurrent replays stay safe.
      const existing = get(id);
      if (existing?.pendingEventEnvelope && existing.pendingEventEnvelope.eventId !== expectedEventId) {
        return;
      }
    }
    db.db.update(workSessionAdmissionReservations)
      .set({
        eventDeliveryPending: pending ? 1 : 0,
        eventDeliveryError: pending ? (error ?? "event delivery pending") : null,
        ...(!pending ? { pendingEventEnvelopeJson: null } : {}),
        updatedAt: nowIso,
      })
      .where(eq(workSessionAdmissionReservations.id, id))
      .run();
  }

  function listPendingEventDeliveries(): AdmissionReservation[] {
    return db.db.select().from(workSessionAdmissionReservations)
      .where(and(
        eq(workSessionAdmissionReservations.eventDeliveryPending, 1),
        inArray(workSessionAdmissionReservations.stage, ["finalized", "compensated"]),
      ))
      .all()
      .map(rowToReservation);
  }

  function countByHealth(): {
    cleanupPending: number;
    unrecoverable: number;
    eventDeliveryPending: number;
  } {
    const rows = db.db.select({
      stage: workSessionAdmissionReservations.stage,
      recoveryAttempts: workSessionAdmissionReservations.recoveryAttempts,
      eventDeliveryPending: workSessionAdmissionReservations.eventDeliveryPending,
    }).from(workSessionAdmissionReservations).all();
    let cleanupPending = 0;
    let unrecoverable = 0;
    let eventDeliveryPending = 0;
    for (const r of rows) {
      if (r.stage === "cleanup_pending") {
        cleanupPending += 1;
        if (Number(r.recoveryAttempts ?? 0) >= MAX_ADMISSION_RECOVERY_ATTEMPTS) {
          unrecoverable += 1;
        }
      }
      if (Number(r.eventDeliveryPending ?? 0) === 1) {
        eventDeliveryPending += 1;
      }
    }
    return { cleanupPending, unrecoverable, eventDeliveryPending };
  }

  return {
    get,
    getByWorkSessionId,
    findByOwnerMutation,
    createReservation,
    transitionReservation,
    heartbeatLease,
    listRecoveryCandidates,
    claimForRecovery,
    markEventDeliveryStatus,
    listPendingEventDeliveries,
    countByHealth,
  };
}

/**
 * Fail-closed dispatcher quarantine check (K166-09, NC-22).
 * Blocks executable dispatch for any session with an unresolved `cleanup_pending`
 * or abandoned admission reservation. Tolerates missing table ONLY on positively
 * validated pre-v166 schemas.
 */
export function isSessionAdmissionCleanupPending(
  db: DatabaseHandle,
  workSessionId: string,
): boolean {
  try {
    const row = db.sqlite.prepare(
      "select 1 from work_session_admission_reservations where work_session_id = ? and stage = 'cleanup_pending' limit 1",
    ).get(workSessionId);
    return Boolean(row);
  } catch (err) {
    if (shouldTolerateMissingTable(db, err, "work_session_admission_reservations", 166)) {
      return false;
    }
    throw err;
  }
}

// Re-export cohesive admission authority modules for convenient imports.
export * from "./admission-contract.js";
export {
  finalizeAdmission,
  reconcileExistingAdmission,
  type FinalizeAdmissionInput,
  type FinalizeAdmissionResult,
  type ReconcileExistingAdmissionInput,
  type ReconcileExistingAdmissionResult,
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
  type AdmissionRecoveryHealth,
  type AdmissionRecoveryRunResult,
} from "./admission-recovery.js";

/**
 * Maintain an admission reservation's ownership lease throughout slow async
 * materialization (K166-19). Renews every `Math.max(100, floor(leaseMs / 3))`,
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
    const existing = opts.store.get(opts.reservationId);
    if (!existing) {
      markLost("reservation no longer exists");
      throw new Error("admission_lease_lost: reservation no longer exists");
    }
    const leaseCheck = validateAdmissionLease(existing, opts.leaseToken);
    if (!leaseCheck.ok) {
      markLost(`${leaseCheck.code}: ${leaseCheck.message}`);
      throw new Error(`admission_lease_lost: ${leaseCheck.code}: ${leaseCheck.message}`);
    }
  };

  const timer = setInterval(() => {
    try {
      const hb = opts.store.heartbeatLease({
        id: opts.reservationId,
        leaseToken: opts.leaseToken,
        leaseMs,
      });
      if (!hb.ok) {
        if (hb.code !== "terminal") {
          markLost(`heartbeat failed (${hb.code})`);
        }
        clearInterval(timer);
        return;
      }
      renewals += 1;
    } catch (err) {
      markLost(`heartbeat threw: ${err instanceof Error ? err.message : String(err)}`);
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
