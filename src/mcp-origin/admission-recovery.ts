/**
 * Ownership-aware startup & recurring admission recovery, durable health
 * projection, conflict-checked event replay, bounded scheduling, and
 * authorized quarantine repair (K166-02..04, K166-08..09, K166-16..18,
 * K166-20..21, K166-28..31, K166-33, K166-34).
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { shouldTolerateMissingTable } from "../db/schema-state.js";
import { workSessions } from "../db/schema.js";
import type { EventStore } from "../event-log.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { ReviewThreadStore } from "../review-thread/thread-store.js";
import { closeReviewAuthorityForTerminalSession } from "../review-routing/terminal-cleanup.js";
import type { WorkSessionStatus } from "../work-sessions/types.js";
import { createMcpOriginStore } from "./origin-store.js";
import {
  evaluateAdmissionExpiration,
  validateSessionAdmissionBinding,
  type AdmissionEventEnvelope,
} from "./admission-contract.js";
import {
  createAdmissionReservationStore,
  DEFAULT_ADMISSION_LEASE_MS,
  DEFAULT_EVENT_REPLAY_BATCH_SIZE,
  DEFAULT_RECOVERY_BATCH_SIZE,
  type AdmissionReservation,
} from "./admission-reservations.js";
import {
  deliverAdmissionEventEnvelope,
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
  /** Durable count of persisted unresolved `inconsistent` / `quarantined` reservations (K166-28). */
  inconsistent: number;
  /** Durable count of persisted `quarantined` reservations (K166-28). */
  quarantined: number;
  /** Durable count of `cleanup_pending` reservations that exhausted max automatic retries (K166-31). */
  unrecoverable: number;
  lastAttemptAt?: string;
  /** Timestamp of the most recent completed maintenance pass (even if quarantined issues remain). */
  lastCompletedPassAt?: string;
  /** Timestamp of the most recent pass where ALL durable health counters were zero and zero errors occurred. */
  lastHealthyAt?: string;
  /** Backward-compatible alias of `lastHealthyAt`. */
  lastSuccessfulRecoveryAt?: string;
}

export interface AdmissionRecoveryRunResult extends AdmissionRecoveryHealth {
  hasMore: boolean;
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
      inconsistent: counts.inconsistent,
      quarantined: counts.quarantined,
      unrecoverable: counts.unrecoverable,
      ...(prev?.lastAttemptAt ? { lastAttemptAt: prev.lastAttemptAt } : {}),
      ...(prev?.lastCompletedPassAt ? { lastCompletedPassAt: prev.lastCompletedPassAt } : {}),
      ...(prev?.lastHealthyAt ? { lastHealthyAt: prev.lastHealthyAt, lastSuccessfulRecoveryAt: prev.lastHealthyAt } : {}),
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
        quarantined: 0,
        unrecoverable: 0,
      };
    }
    throw err;
  }
}

/**
 * Faithfully replay pending canonical `AdmissionEventEnvelope`s (K166-17, K166-18,
 * K166-29, K166-30, K166-34).
 *
 * - Bounded by `maxBatchSize` and `maxDurationMs`.
 * - Verifies event identity & canonical payload on collision (rejects conflicts!).
 * - Uses atomic conditional acknowledgement & failure recording so a late failure
 *   can NEVER resurrect an already-acknowledged event delivery.
 */
export function replayPendingAdmissionEvents(deps: {
  db: DatabaseHandle;
  eventStore?: EventStore;
  maxBatchSize?: number;
  maxDurationMs?: number;
  afterCommitBeforeEvent?: (res: AdmissionReservation) => void;
  afterEventAppendBeforeAck?: (res: AdmissionReservation) => void;
  beforeFailureRecord?: (res: AdmissionReservation) => void;
}): { replayed: number; failed: number; identityConflicts: number; staleSkips: number; hasMore: boolean; errors: string[] } {
  if (!deps.eventStore) {
    return { replayed: 0, failed: 0, identityConflicts: 0, staleSkips: 0, hasMore: false, errors: [] };
  }
  const store = createAdmissionReservationStore(deps.db);
  const startedAt = Date.now();
  const maxDurationMs = deps.maxDurationMs ?? 2_000;
  const { deliveries, hasMore: queryHasMore } = store.listPendingEventDeliveries({
    limit: deps.maxBatchSize ?? DEFAULT_EVENT_REPLAY_BATCH_SIZE,
  });

  let replayed = 0;
  let failed = 0;
  let identityConflicts = 0;
  let staleSkips = 0;
  let budgetExhausted = false;
  const errors: string[] = [];

  for (let i = 0; i < deliveries.length; i += 1) {
    if (i > 0 && maxDurationMs > 0 && Date.now() - startedAt >= maxDurationMs) {
      budgetExhausted = true;
      break;
    }
    const res = deliveries[i]!;
    const env = res.pendingEventEnvelope;
    if (!env) {
      failed += 1;
      const errMsg = res.pendingEventEnvelopeInvalid
        ? `Invalid persisted pending event envelope: ${res.pendingEventEnvelopeInvalid}`
        : `Missing persisted pending event envelope for reservation ${res.id} (stage="${res.stage}").`;
      errors.push(`${res.id}: ${errMsg}`);
      try {
        store.recordAdmissionEventFailure({
          reservationId: res.id,
          eventId: res.pendingEventId ?? null,
          expectedDeliveryRevision: res.eventDeliveryRevision,
          error: errMsg,
        });
      } catch { /* preserve error */ }
      continue;
    }

    const result = deliverAdmissionEventEnvelope({
      store,
      eventStore: deps.eventStore,
      envelope: env,
      expectedDeliveryRevision: res.eventDeliveryRevision,
      afterCommitBeforeEvent: deps.afterCommitBeforeEvent ? () => deps.afterCommitBeforeEvent!(res) : undefined,
      afterEventAppendBeforeAck: deps.afterEventAppendBeforeAck ? () => deps.afterEventAppendBeforeAck!(res) : undefined,
      beforeFailureRecord: deps.beforeFailureRecord ? () => deps.beforeFailureRecord!(res) : undefined,
    });

    if (result.kind === "delivered") {
      if (result.staleAck) staleSkips += 1;
      else replayed += 1;
    } else if (result.kind === "identity_conflict") {
      if (result.staleFailure) {
        staleSkips += 1;
      } else {
        identityConflicts += 1;
        failed += 1;
        errors.push(`${res.id}: event_identity_conflict (${result.message})`);
      }
    } else {
      if (result.staleFailure) {
        staleSkips += 1;
      } else {
        failed += 1;
        errors.push(`${res.id}: replay failed (${result.error})`);
      }
    }
  }

  return {
    replayed,
    failed,
    identityConflicts,
    staleSkips,
    hasMore: queryHasMore || budgetExhausted,
    errors,
  };
}

export function recoverAbandonedAdmissionReservations(deps: {
  db: DatabaseHandle;
  reviewRoutes?: ReviewRouteStore;
  reviewThreads?: ReviewThreadStore;
  eventStore?: EventStore;
  recoveryInstanceId?: string;
  leaseMs?: number;
  maxBatchSize?: number;
  maxEventReplayBatchSize?: number;
  maxDurationMs?: number;
  nowMs?: number;
  beforeAuthorityClose?: () => void;
  beforeFinalizationCommit?: () => void;
}): AdmissionRecoveryRunResult {
  const startedWallMs = Date.now();
  const effectiveNowMs = deps.nowMs ?? startedWallMs;
  const attemptAt = new Date(effectiveNowMs).toISOString();
  const maxDurationMs = deps.maxDurationMs ?? 5_000;
  const recoveryInstanceId = deps.recoveryInstanceId ?? `rec_${process.pid}_${randomUUID().slice(0, 8)}`;
  const store = createAdmissionReservationStore(deps.db);

  let selected: { candidates: AdmissionReservation[]; hasMore: boolean };
  try {
    selected = store.listRecoveryCandidates(effectiveNowMs, {
      limit: deps.maxBatchSize ?? DEFAULT_RECOVERY_BATCH_SIZE,
    });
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
        quarantined: 0,
        unrecoverable: 0,
        lastAttemptAt: attemptAt,
        hasMore: false,
        errors: [],
      };
    }
    throw err;
  }

  let resumed = 0;
  let compensated = 0;
  let reconciled = 0;
  let skippedLive = 0;
  let retryDeferred = 0;
  let budgetExhausted = false;
  const errors: string[] = [];

  for (let i = 0; i < selected.candidates.length; i += 1) {
    if (i > 0 && maxDurationMs > 0 && Date.now() - startedWallMs >= maxDurationMs) {
      budgetExhausted = true;
      break;
    }
    const candidate = selected.candidates[i]!;
    // Atomically claim ONLY eligible reservations (K166-02, K166-31).
    const claimed = store.claimForRecovery({
      id: candidate.id,
      recoveryInstanceId,
      leaseMs: deps.leaseMs ?? DEFAULT_ADMISSION_LEASE_MS,
      ...(deps.nowMs !== undefined ? { nowMs: deps.nowMs } : {}),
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
    const stepNowMs = deps.nowMs ?? Date.now();
    try {
      const sessionRow = deps.db.sqlite.prepare(
        "select id, status from work_sessions where id = ?",
      ).get(res.workSessionId) as { id: string; status: WorkSessionStatus } | undefined;

      // K166-16 / K166-25..28: Non-drafting, non-failed sessions MUST go through
      // strict `reconcileExistingAdmission()` — which durably records any
      // inconsistency in `reconciliation_state` and clears the temporary lease.
      if (sessionRow && sessionRow.status !== "drafting" && sessionRow.status !== "failed") {
        const recResult = reconcileExistingAdmission({
          db: deps.db,
          reservationId: res.id,
          expectedRevision: res.revision,
          expectedLeaseToken: res.leaseToken!,
          reviewRoutes: deps.reviewRoutes,
          reviewThreads: deps.reviewThreads,
          eventStore: deps.eventStore,
          ...(deps.nowMs !== undefined ? { nowMs: deps.nowMs } : {}),
        });
        if (recResult.kind === "reconciled") {
          reconciled += 1;
        } else if (recResult.kind === "inconsistent") {
          errors.push(`${res.id}: inconsistent (${recResult.code}: ${recResult.message})`);
        }
        continue;
      }

      // Activated, unexpired, valid plan, drafting session -> shared authoritative finalizer!
      const exp = evaluateAdmissionExpiration(res.expiresAt, stepNowMs);
      if (res.stage === "activated" && exp.ok && res.plannedRoute && sessionRow?.status === "drafting") {
        const finalized = finalizeAdmission({
          db: deps.db,
          reservationId: res.id,
          expectedRevision: res.revision,
          expectedLeaseToken: res.leaseToken!,
          source: "recovery",
          reviewRoutes: deps.reviewRoutes,
          reviewThreads: deps.reviewThreads,
          eventStore: deps.eventStore,
          ...(deps.nowMs !== undefined ? { nowMs: deps.nowMs } : {}),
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
        expectedLeaseToken: res.leaseToken!,
        reason,
        eventStore: deps.eventStore,
        ...(deps.nowMs !== undefined ? { nowMs: deps.nowMs } : {}),
        beforeAuthorityClose: deps.beforeAuthorityClose,
      });

      if (comp.kind === "compensated") {
        compensated += 1;
      } else if (comp.kind === "cleanup_pending") {
        errors.push(`${res.id}: cleanup_pending (${comp.error})`);
      } else if (comp.kind === "cleanup_state_unpersisted") {
        errors.push(`${res.id}: cleanup_state_unpersisted (${comp.error} | persist=${comp.persistenceError})`);
      } else if (comp.kind === "identity_mismatch" || comp.kind === "stale_reservation") {
        store.markReconciliationInconsistent({
          id: res.id,
          expectedRevision: res.revision,
          expectedLeaseToken: res.leaseToken!,
          code: comp.kind,
          message: comp.reason,
          quarantine: true,
          clearLease: true,
          nowMs: stepNowMs,
        });
        errors.push(`${res.id}: ${comp.kind} (${comp.reason})`);
      }
    } catch (err) {
      errors.push(`${res.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // K166-21 / K166-29 / K166-30 / K166-34: Bounded faithful replay of pending envelopes.
  const remainingBudgetMs = maxDurationMs > 0
    ? Math.max(250, maxDurationMs - (Date.now() - startedWallMs))
    : 2_000;
  const replay = replayPendingAdmissionEvents({
    db: deps.db,
    eventStore: deps.eventStore,
    maxBatchSize: deps.maxEventReplayBatchSize ?? DEFAULT_EVENT_REPLAY_BATCH_SIZE,
    maxDurationMs: remainingBudgetMs,
  });
  if (replay.failed > 0) {
    errors.push(...replay.errors);
  }

  // K166-28: Always derive unresolved inconsistency, quarantine, cleanup_pending,
  // unrecoverable, and event_delivery_pending directly from SQLite persistent state!
  const counts = store.countByHealth();
  const completedAt = new Date(deps.nowMs ?? Date.now()).toISOString();
  const fullyHealthy = errors.length === 0
    && replay.failed === 0
    && counts.inconsistent === 0
    && counts.quarantined === 0
    && counts.cleanupPending === 0
    && counts.unrecoverable === 0
    && counts.eventDeliveryPending === 0;

  const prevHealthyAt = lastHealthByDb.get(deps.db)?.lastHealthyAt;
  const lastHealthyAt = fullyHealthy ? completedAt : prevHealthyAt;

  const health: AdmissionRecoveryHealth = {
    resumed,
    compensated,
    reconciled,
    skippedLive,
    retryDeferred,
    cleanupPending: counts.cleanupPending,
    eventDeliveryPending: counts.eventDeliveryPending,
    eventDeliveryFailures: replay.failed,
    inconsistent: counts.inconsistent,
    quarantined: counts.quarantined,
    unrecoverable: counts.unrecoverable,
    lastAttemptAt: attemptAt,
    lastCompletedPassAt: completedAt,
    ...(lastHealthyAt ? { lastHealthyAt, lastSuccessfulRecoveryAt: lastHealthyAt } : {}),
  };
  lastHealthByDb.set(deps.db, health);

  return {
    ...health,
    hasMore: selected.hasMore || budgetExhausted || replay.hasMore,
    errors,
  };
}

export interface RepairQuarantinedAdmissionInput {
  db: DatabaseHandle;
  reservationId: string;
  actorPrincipalId: string;
  reason: string;
  evidenceRefs: string[];
  mode: "revalidate_and_finalize" | "compensate_terminal" | "reopen_for_retry";
  allowGlobalRecovery?: boolean;
  reviewRoutes?: ReviewRouteStore;
  reviewThreads?: ReviewThreadStore;
  eventStore?: EventStore;
  nowMs?: number;
}

export type RepairQuarantinedAdmissionResult =
  | {
      ok: true;
      mode: RepairQuarantinedAdmissionInput["mode"];
      reservation: AdmissionReservation;
      resumedOutboxCount: number;
    }
  | {
      ok: false;
      code: string;
      message: string;
      reservation?: AdmissionReservation;
    };

function resumeAdmissionSuspendedOutboxRowsInTx(
  db: DatabaseHandle,
  workSessionId: string,
  nowIso: string,
): number {
  const rows = db.sqlite.prepare(`
    select id, payload_json as payloadJson
      from dispatch_outbox
     where status = 'suspended'
       and (last_error like 'admission_quarantined:%' or last_error like 'admission_cleanup_pending:%')
  `).all() as Array<{ id: string; payloadJson: string }>;

  const updateStmt = db.sqlite.prepare(`
    update dispatch_outbox
       set status = 'pending',
           available_at = ?,
           claimed_by = null,
           claim_expires_at = null,
           claim_token = null,
           last_error = null
     where id = ? and status = 'suspended'
  `);

  let resumed = 0;
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payloadJson) as { sessionId?: unknown; workSessionId?: unknown };
      if (payload.sessionId === workSessionId || payload.workSessionId === workSessionId) {
        resumed += updateStmt.run(nowIso, row.id).changes;
      }
    } catch { /* ignore malformed payload */ }
  }
  return resumed;
}

/**
 * Authorized owner repair for a quarantined, inconsistent, or retry-exhausted
 * admission reservation (K166-28, K166-31, K166-33, NC-52).
 *
 * - Clears quarantine ONLY after positive revalidation inside an immediate SQLite transaction.
 * - Atomically resumes suspended `dispatch_outbox` items for that session so
 *   legitimate work resumes exactly once.
 */
export function repairQuarantinedAdmission(
  input: RepairQuarantinedAdmissionInput,
): RepairQuarantinedAdmissionResult {
  if (!input.actorPrincipalId || input.actorPrincipalId.trim().length === 0) {
    return { ok: false, code: "actor_principal_required", message: "Authorized repair requires actorPrincipalId." };
  }
  if (!input.reason || input.reason.trim().length === 0) {
    return { ok: false, code: "repair_reason_required", message: "Authorized repair requires a non-empty reason." };
  }
  if (!Array.isArray(input.evidenceRefs) || input.evidenceRefs.length === 0) {
    return { ok: false, code: "repair_evidence_required", message: "Authorized repair requires at least one evidence reference." };
  }

  const store = createAdmissionReservationStore(input.db);
  const originStore = createMcpOriginStore(input.db);

  const txResult = input.db.sqlite.transaction(():
    | { ok: true; reservation: AdmissionReservation; resumedOutboxCount: number; envelope?: AdmissionEventEnvelope; deliveryRevision?: number }
    | { ok: false; code: string; message: string; reservation?: AdmissionReservation } => {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const res = store.get(input.reservationId);
    if (!res) {
      return { ok: false, code: "admission_not_found", message: `Admission reservation ${input.reservationId} not found.` };
    }
    if (!input.allowGlobalRecovery && res.ownerPrincipalId && input.actorPrincipalId.trim() !== res.ownerPrincipalId) {
      return {
        ok: false,
        code: "repair_unauthorized_actor",
        message: `Actor "${input.actorPrincipalId}" is not authorized to repair reservation ${res.id} owned by "${res.ownerPrincipalId}".`,
        reservation: res,
      };
    }

    if (input.mode === "reopen_for_retry") {
      if (res.stage !== "cleanup_pending") {
        return {
          ok: false,
          code: "repair_invalid_stage",
          message: `Cannot reopen reservation ${res.id} in stage "${res.stage}" (expected "cleanup_pending").`,
          reservation: res,
        };
      }
      const updated = input.db.sqlite.prepare(`
        update work_session_admission_reservations
           set recovery_attempts = 0,
               next_retry_at = null,
               lease_token = null,
               lease_expires_at = null,
               reconciliation_state = 'normal',
               reconciliation_code = null,
               reconciliation_resolved_at = ?,
               error_message = ?,
               revision = revision + 1,
               updated_at = ?
         where id = ? and revision = ?
      `).run(nowIso, `reopened by ${input.actorPrincipalId}: ${input.reason}`, nowIso, res.id, res.revision);
      if (updated.changes !== 1) {
        return { ok: false, code: "cas_conflict", message: `Reservation ${res.id} changed concurrently during reopen.`, reservation: res };
      }
      return { ok: true, reservation: store.get(res.id)!, resumedOutboxCount: 0 };
    }

    if (input.mode === "compensate_terminal") {
      if (res.stage === "finalized") {
        return { ok: false, code: "already_finalized", message: `Reservation ${res.id} is already finalized.`, reservation: res };
      }
      const sessionRow = input.db.sqlite.prepare(
        "select id, status from work_sessions where id = ?",
      ).get(res.workSessionId) as { id: string; status: string } | undefined;
      if (sessionRow && sessionRow.status !== "drafting" && sessionRow.status !== "failed" && sessionRow.status !== "cancelled") {
        return {
          ok: false,
          code: "session_not_compensable",
          message: `Work session ${res.workSessionId} is "${sessionRow.status}" and cannot be terminated via admission repair.`,
          reservation: res,
        };
      }
      if (sessionRow?.status === "drafting") {
        input.db.db.update(workSessions)
          .set({ status: "failed", updatedAt: nowIso })
          .where(and(eq(workSessions.id, res.workSessionId), eq(workSessions.status, "drafting")))
          .run();
      }
      closeReviewAuthorityForTerminalSession(input.db, res.workSessionId, nowIso);
      if (res.originId) {
        const origin = originStore.getOrigin(res.originId);
        if (origin && origin.workSessionId === res.workSessionId && origin.status !== "revoked") {
          originStore.markOriginStatus({ originId: res.originId, status: "revoked", reason: input.reason });
        }
      }
      const nextRev = res.revision + 1;
      const envelope: AdmissionEventEnvelope = {
        eventId: `adm_ev_${res.id}_r${nextRev}_compensated`,
        eventType: "admission.reservation.compensated",
        reservationId: res.id,
        workSessionId: res.workSessionId,
        reservationRevision: nextRev,
        occurredAt: nowIso,
        payload: {
          reservationId: res.id,
          reason: input.reason,
          repairedBy: input.actorPrincipalId,
          evidenceRefs: input.evidenceRefs,
          reservationRevision: nextRev,
          occurredAt: nowIso,
        },
      };
      const updated = input.db.sqlite.prepare(`
        update work_session_admission_reservations
           set stage = 'compensated',
               lease_token = null,
               lease_expires_at = null,
               next_retry_at = null,
               reconciliation_state = 'resolved',
               reconciliation_code = null,
               reconciliation_resolved_at = ?,
               error_message = ?,
               event_delivery_pending = 1,
               event_delivery_error = null,
               pending_event_id = ?,
               pending_event_envelope_json = ?,
               event_delivery_revision = event_delivery_revision + 1,
               revision = revision + 1,
               updated_at = ?
         where id = ? and revision = ?
      `).run(
        nowIso,
        `repaired(${input.actorPrincipalId}): ${input.reason}`,
        envelope.eventId,
        JSON.stringify(envelope),
        nowIso,
        res.id,
        res.revision,
      );
      if (updated.changes !== 1) {
        return { ok: false, code: "cas_conflict", message: `Reservation ${res.id} changed concurrently during repair.`, reservation: res };
      }
      const latest = store.get(res.id)!;
      return { ok: true, reservation: latest, resumedOutboxCount: 0, envelope, deliveryRevision: latest.eventDeliveryRevision };
    }

    // `revalidate_and_finalize` must never finalize terminal compensated or cleanup_pending rows.
    if (res.stage === "compensated" || res.stage === "cleanup_pending") {
      return {
        ok: false,
        code: "repair_invalid_stage",
        message: `Cannot revalidate_and_finalize reservation ${res.id} from stage "${res.stage}".`,
        reservation: res,
      };
    }

    // mode === "revalidate_and_finalize"
    if (!res.plannedRoute) {
      return {
        ok: false,
        code: res.planInvalidCode ?? "admission_plan_invalid",
        message: `Cannot finalize repair while persisted plan remains invalid: ${res.planInvalidMessage ?? "invalid plan"}.`,
        reservation: res,
      };
    }
    const sessionRow = input.db.sqlite.prepare(`
      select id, workspace_session_id as workspaceSessionId, status,
             required_route_id as requiredRouteId,
             required_route_transport as requiredRouteTransport,
             required_route_provider as requiredRouteProvider,
             required_route_owner_principal_id as requiredRouteOwnerPrincipalId,
             author_origin_id as authorOriginId,
             active_origin_id as activeOriginId
        from work_sessions
       where id = ?
    `).get(res.workSessionId) as {
      id: string;
      workspaceSessionId: string;
      status: WorkSessionStatus;
      requiredRouteId?: string | null;
      requiredRouteTransport?: string | null;
      requiredRouteProvider?: string | null;
      requiredRouteOwnerPrincipalId?: string | null;
      authorOriginId?: string | null;
      activeOriginId?: string | null;
    } | undefined;

    const liveRoute = input.reviewRoutes?.getRouteBySession(res.workSessionId);
    const liveThread = liveRoute && input.reviewThreads
      ? input.reviewThreads.getForRoute(liveRoute.id, liveRoute.routeEpoch)
      : undefined;

    const binding = validateSessionAdmissionBinding({
      session: sessionRow,
      reservation: res,
      plannedRoute: res.plannedRoute,
      liveRoute,
      liveThread,
      db: input.db,
    });
    if (!binding.ok) {
      return {
        ok: false,
        code: binding.code,
        message: `Repair revalidation failed: ${binding.message}`,
        reservation: res,
      };
    }

    const nextRev = res.revision + 1;
    const envelope: AdmissionEventEnvelope = {
      eventId: `adm_ev_${res.id}_r${nextRev}_reconciled`,
      eventType: "admission.reservation.reconciled",
      reservationId: res.id,
      workSessionId: res.workSessionId,
      reservationRevision: nextRev,
      occurredAt: nowIso,
      payload: {
        reservationId: res.id,
        routeId: liveRoute!.id,
        ...(liveThread ? { reviewThreadId: liveThread.id } : {}),
        sessionStatus: sessionRow!.status,
        repairedBy: input.actorPrincipalId,
        repairReason: input.reason,
        evidenceRefs: input.evidenceRefs,
        reservationRevision: nextRev,
        occurredAt: nowIso,
      },
    };

    const updated = input.db.sqlite.prepare(`
      update work_session_admission_reservations
         set stage = 'finalized',
             route_id = ?,
             review_thread_id = ?,
             lease_token = null,
             lease_expires_at = null,
             next_retry_at = null,
             reconciliation_state = 'resolved',
             reconciliation_code = null,
             reconciliation_resolved_at = ?,
             error_message = null,
             event_delivery_pending = 1,
             event_delivery_error = null,
             pending_event_id = ?,
             pending_event_envelope_json = ?,
             event_delivery_revision = event_delivery_revision + 1,
             revision = revision + 1,
             updated_at = ?
       where id = ? and revision = ?
    `).run(
      liveRoute!.id,
      liveThread?.id ?? null,
      nowIso,
      envelope.eventId,
      JSON.stringify(envelope),
      nowIso,
      res.id,
      res.revision,
    );
    if (updated.changes !== 1) {
      return { ok: false, code: "cas_conflict", message: `Reservation ${res.id} changed concurrently during repair.`, reservation: res };
    }
    const resumedOutboxCount = resumeAdmissionSuspendedOutboxRowsInTx(input.db, res.workSessionId, nowIso);
    const latest = store.get(res.id)!;
    return { ok: true, reservation: latest, resumedOutboxCount, envelope, deliveryRevision: latest.eventDeliveryRevision };
  }).immediate();

  if (!txResult.ok) {
    return txResult;
  }

  if (txResult.envelope && txResult.deliveryRevision !== undefined) {
    deliverAdmissionEventEnvelope({
      store,
      eventStore: input.eventStore,
      envelope: txResult.envelope,
      expectedDeliveryRevision: txResult.deliveryRevision,
    });
  }

  return {
    ok: true,
    mode: input.mode,
    reservation: store.get(txResult.reservation.id) ?? txResult.reservation,
    resumedOutboxCount: txResult.resumedOutboxCount,
  };
}
