/**
 * Ownership-aware startup & recurring admission recovery + accurate health
 * tracking (K166-02, K166-03, K166-04, K166-08, K166-09, K166-16, K166-17,
 * K166-18, K166-20, K166-21).
 */
import { randomUUID } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import { shouldTolerateMissingTable } from "../db/schema-state.js";
import type { EventStore } from "../event-log.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { ReviewThreadStore } from "../review-thread/thread-store.js";
import { evaluateAdmissionExpiration } from "./admission-contract.js";
import {
  createAdmissionReservationStore,
  DEFAULT_ADMISSION_LEASE_MS,
} from "./admission-reservations.js";
import {
  finalizeAdmission,
  reconcileExistingAdmission,
} from "./admission-finalization.js";
import { compensateAdmissionReservation } from "./admission-compensation.js";

export interface AdmissionRecoveryHealth {
  resumed: number;
  compensated: number;
  reconciled: number;
  skippedLive: number;
  retryDeferred: number;
  cleanupPending: number;
  eventDeliveryPending: number;
  eventDeliveryFailures: number;
  inconsistent: number;
  unrecoverable: number;
  lastAttemptAt?: string;
  lastSuccessfulRecoveryAt?: string;
}

export interface AdmissionRecoveryRunResult extends AdmissionRecoveryHealth {
  errors: string[];
}

const lastHealthByDb = new WeakMap<DatabaseHandle, AdmissionRecoveryHealth>();

export function getAdmissionRecoveryHealth(db: DatabaseHandle): AdmissionRecoveryHealth {
  try {
    const counts = createAdmissionReservationStore(db).countByHealth();
    const prev = lastHealthByDb.get(db);
    return {
      resumed: prev?.resumed ?? 0,
      compensated: prev?.compensated ?? 0,
      reconciled: prev?.reconciled ?? 0,
      skippedLive: prev?.skippedLive ?? 0,
      retryDeferred: prev?.retryDeferred ?? 0,
      cleanupPending: counts.cleanupPending,
      eventDeliveryPending: counts.eventDeliveryPending,
      eventDeliveryFailures: prev?.eventDeliveryFailures ?? 0,
      inconsistent: prev?.inconsistent ?? 0,
      unrecoverable: counts.unrecoverable,
      ...(prev?.lastAttemptAt ? { lastAttemptAt: prev.lastAttemptAt } : {}),
      ...(prev?.lastSuccessfulRecoveryAt ? { lastSuccessfulRecoveryAt: prev.lastSuccessfulRecoveryAt } : {}),
    };
  } catch (err) {
    if (shouldTolerateMissingTable(db, err, "work_session_admission_reservations", 166)) {
      return {
        resumed: 0,
        compensated: 0,
        reconciled: 0,
        skippedLive: 0,
        retryDeferred: 0,
        cleanupPending: 0,
        eventDeliveryPending: 0,
        eventDeliveryFailures: 0,
        inconsistent: 0,
        unrecoverable: 0,
      };
    }
    throw err;
  }
}

/**
 * Faithfully replay pending canonical `AdmissionEventEnvelope`s (K166-17, K166-18).
 * Preserves the exact original `eventId`, `eventType`, `source`, `occurredAt`,
 * `reservationRevision`, and `payload` — never rewriting event semantics from
 * current stage!
 */
export function replayPendingAdmissionEvents(deps: {
  db: DatabaseHandle;
  eventStore?: EventStore;
}): { replayed: number; failed: number; errors: string[] } {
  if (!deps.eventStore) return { replayed: 0, failed: 0, errors: [] };
  const store = createAdmissionReservationStore(deps.db);
  const pending = store.listPendingEventDeliveries();
  let replayed = 0;
  let failed = 0;
  const errors: string[] = [];

  for (const res of pending) {
    const env = res.pendingEventEnvelope;
    if (!env) {
      failed += 1;
      const errMsg = res.pendingEventEnvelopeInvalid
        ? `Invalid persisted pending event envelope: ${res.pendingEventEnvelopeInvalid}`
        : `Missing persisted pending event envelope for reservation ${res.id} (stage="${res.stage}").`;
      errors.push(`${res.id}: ${errMsg}`);
      try {
        store.markEventDeliveryStatus(res.id, true, errMsg);
      } catch { /* preserve error */ }
      continue;
    }

    try {
      // Deliver the exact canonical envelope by ID (event_log.id is PK -> idempotent!).
      deps.eventStore.appendEvent({
        id: env.eventId,
        type: env.eventType,
        sessionId: env.workSessionId,
        payload: env.payload,
      });
      store.markEventDeliveryStatus(res.id, false, null, env.eventId);
      replayed += 1;
    } catch (err) {
      failed += 1;
      const errMsg = err instanceof Error ? err.message : String(err);
      errors.push(`${res.id}: replay failed (${errMsg})`);
      try {
        store.markEventDeliveryStatus(res.id, true, errMsg, env.eventId);
      } catch { /* ignore */ }
    }
  }
  return { replayed, failed, errors };
}

export function recoverAbandonedAdmissionReservations(deps: {
  db: DatabaseHandle;
  reviewRoutes?: ReviewRouteStore;
  reviewThreads?: ReviewThreadStore;
  eventStore?: EventStore;
  recoveryInstanceId?: string;
  leaseMs?: number;
  maxBatchSize?: number;
  nowMs?: number;
  beforeAuthorityClose?: () => void;
  beforeFinalizationCommit?: () => void;
}): AdmissionRecoveryRunResult {
  const nowMs = deps.nowMs ?? Date.now();
  const attemptAt = new Date(nowMs).toISOString();
  const recoveryInstanceId = deps.recoveryInstanceId ?? `rec_${process.pid}_${randomUUID().slice(0, 8)}`;
  const store = createAdmissionReservationStore(deps.db);

  let candidates;
  try {
    candidates = store.listRecoveryCandidates(nowMs);
  } catch (err) {
    if (shouldTolerateMissingTable(deps.db, err, "work_session_admission_reservations", 166)) {
      return {
        resumed: 0,
        compensated: 0,
        reconciled: 0,
        skippedLive: 0,
        retryDeferred: 0,
        cleanupPending: 0,
        eventDeliveryPending: 0,
        eventDeliveryFailures: 0,
        inconsistent: 0,
        unrecoverable: 0,
        lastAttemptAt: attemptAt,
        errors: [],
      };
    }
    throw err;
  }

  const boundedCandidates = deps.maxBatchSize !== undefined && deps.maxBatchSize > 0
    ? candidates.slice(0, deps.maxBatchSize)
    : candidates;

  let resumed = 0;
  let compensated = 0;
  let reconciled = 0;
  let skippedLive = 0;
  let retryDeferred = 0;
  let inconsistent = 0;
  const errors: string[] = [];

  for (const candidate of boundedCandidates) {
    // Atomically claim ONLY abandoned/expired/retry-due reservations (K166-02).
    const claimed = store.claimForRecovery({
      id: candidate.id,
      recoveryInstanceId,
      leaseMs: deps.leaseMs ?? DEFAULT_ADMISSION_LEASE_MS,
      nowMs,
    });
    if (!claimed.ok) {
      if (claimed.reason === "live_owner" || claimed.reason === "cas_conflict") {
        skippedLive += 1;
      } else if (claimed.reason === "retry_deferred") {
        retryDeferred += 1;
      }
      continue;
    }

    const res = claimed.reservation;
    try {
      const sessionRow = deps.db.sqlite.prepare(
        "select id, status from work_sessions where id = ?",
      ).get(res.workSessionId) as { id: string; status: string } | undefined;

      // K166-16: Non-drafting, non-failed sessions MUST go through strict
      // `reconcileExistingAdmission()` — NEVER blindly stamp `finalized`!
      if (sessionRow && sessionRow.status !== "drafting" && sessionRow.status !== "failed") {
        const recResult = reconcileExistingAdmission({
          db: deps.db,
          reservationId: res.id,
          expectedRevision: res.revision,
          expectedLeaseToken: res.leaseToken!,
          reviewRoutes: deps.reviewRoutes,
          reviewThreads: deps.reviewThreads,
          eventStore: deps.eventStore,
          nowMs,
        });
        if (recResult.kind === "reconciled") {
          reconciled += 1;
        } else {
          inconsistent += 1;
          errors.push(`${res.id}: inconsistent (${recResult.code}: ${recResult.message})`);
        }
        continue;
      }

      // Activated, unexpired, valid plan, drafting session -> shared authoritative finalizer!
      const exp = evaluateAdmissionExpiration(res.expiresAt, nowMs);
      if (res.stage === "activated" && exp.ok && res.plannedRoute && sessionRow?.status === "drafting") {
        const finalized = finalizeAdmission({
          db: deps.db,
          reservationId: res.id,
          expectedRevision: res.revision,
          expectedLeaseToken: res.leaseToken,
          source: "recovery",
          reviewRoutes: deps.reviewRoutes,
          reviewThreads: deps.reviewThreads,
          eventStore: deps.eventStore,
          nowMs,
          beforeFinalizationCommit: deps.beforeFinalizationCommit,
        });
        if (finalized.kind === "finalized") {
          resumed += 1;
          continue;
        }
      }

      const reason = !exp.ok
        ? exp.message
        : !res.plannedRoute
          ? `Invalid persisted admission plan (${res.planInvalidCode ?? "unknown"}): ${res.planInvalidMessage ?? "cannot validate"}.`
          : `Abandoned admission reservation compensated at stage "${res.stage}".`;

      const comp = compensateAdmissionReservation({
        db: deps.db,
        reservationId: res.id,
        workSessionId: res.workSessionId,
        originId: res.originId,
        expectedRevision: res.revision,
        expectedLeaseToken: res.leaseToken,
        reason,
        eventStore: deps.eventStore,
        nowMs,
        beforeAuthorityClose: deps.beforeAuthorityClose,
      });

      if (comp.kind === "compensated") {
        compensated += 1;
      } else if (comp.kind === "cleanup_pending") {
        errors.push(`${res.id}: cleanup_pending (${comp.error})`);
      } else if (comp.kind === "cleanup_state_unpersisted") {
        errors.push(`${res.id}: cleanup_state_unpersisted (${comp.error} | persist=${comp.persistenceError})`);
      } else if (comp.kind === "identity_mismatch" || comp.kind === "stale_reservation") {
        inconsistent += 1;
        errors.push(`${res.id}: ${comp.kind} (${comp.reason})`);
      }
    } catch (err) {
      errors.push(`${res.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // K166-21: Capture replay failures directly into health & errors!
  const replay = replayPendingAdmissionEvents({ db: deps.db, eventStore: deps.eventStore });
  if (replay.failed > 0) {
    errors.push(...replay.errors);
  }

  const counts = store.countByHealth();
  const fullyHealthyPass = errors.length === 0 && inconsistent === 0 && replay.failed === 0 && counts.cleanupPending === 0 && counts.unrecoverable === 0;
  const health: AdmissionRecoveryHealth = {
    resumed,
    compensated,
    reconciled,
    skippedLive,
    retryDeferred,
    cleanupPending: counts.cleanupPending,
    eventDeliveryPending: counts.eventDeliveryPending,
    eventDeliveryFailures: replay.failed,
    inconsistent,
    unrecoverable: counts.unrecoverable,
    lastAttemptAt: attemptAt,
    ...(fullyHealthyPass
      ? { lastSuccessfulRecoveryAt: attemptAt }
      : lastHealthByDb.get(deps.db)?.lastSuccessfulRecoveryAt
        ? { lastSuccessfulRecoveryAt: lastHealthByDb.get(deps.db)!.lastSuccessfulRecoveryAt }
        : {}),
  };
  lastHealthByDb.set(deps.db, health);

  return {
    ...health,
    errors,
  };
}
