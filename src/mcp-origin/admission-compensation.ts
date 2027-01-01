/**
 * Single authoritative atomic admission compensation (K166-01, K166-03, K166-05,
 * K166-09, K166-15, K166-17, K166-18, K166-23, K166-24, K166-29, K166-30,
 * K166-32, K166-34D).
 *
 * Guarantees:
 * - NEVER allows reservationless compensation to destroy a session that has an
 *   associated admission reservation (K166-24).
 * - Requires mandatory `expectedRevision` AND unexpired `expectedLeaseToken`
 *   whenever compensating an owned nonterminal reservation (K166-23).
 * - NEVER closes review authority or revokes origins on a `finalized` reservation
 *   or a live/non-drafting/non-failed session (`already_finalized`, `stale_reservation`).
 * - On transactional failure, persists `cleanup_pending` using ONLY the originally
 *   authorized `(stage, revision, leaseToken)` — NEVER adopting or clearing a
 *   replacement worker's lease (K166-32).
 * - Persists canonical `AdmissionEventEnvelope` + `pendingEventId` + incremented
 *   `eventDeliveryRevision` atomically inside commit tx and delivers via
 *   conflict-verified conditional acknowledgement (K166-29, K166-30).
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { workSessions } from "../db/schema.js";
import type { EventStore } from "../event-log.js";
import { closeReviewAuthorityForTerminalSession } from "../review-routing/terminal-cleanup.js";
import { createMcpOriginStore } from "./origin-store.js";
import {
  validateAdmissionOwnership,
  type AdmissionEventEnvelope,
  type AdmissionOwnershipFailureCode,
} from "./admission-contract.js";
import {
  createAdmissionReservationStore,
  MAX_ADMISSION_RECOVERY_ATTEMPTS,
  type AdmissionReservation,
  type AdmissionReservationStage,
} from "./admission-reservations.js";
import { deliverAdmissionEventEnvelope } from "./admission-finalization.js";

export interface CompensateAdmissionInput {
  db: DatabaseHandle;
  /** Required whenever the work session has an associated admission reservation. */
  reservationId?: string;
  workSessionId: string;
  originId?: string;
  /** Mandatory when compensating an owned nonterminal reservation. */
  expectedRevision?: number;
  /** Mandatory when compensating an owned nonterminal reservation. */
  expectedLeaseToken?: string;
  reason: string;
  eventStore?: EventStore;
  nowMs?: number;
  /** Optional fault-injection hook executed inside the immediate tx before authority cleanup. */
  beforeAuthorityClose?: () => void;
  /** Optional fault-injection hook executed after rollback and BEFORE cleanup_pending persistence (K166-32). */
  beforeFailurePersistence?: () => void;
  /** Optional fault-injection hook executed after DB commit and before event publication. */
  afterCommitBeforeEvent?: () => void;
}

export type CompensationResult =
  | {
      kind: "compensated";
      reservation?: AdmissionReservation;
      eventEnvelope?: AdmissionEventEnvelope;
      eventDeliveryPending: boolean;
    }
  | { kind: "already_compensated"; reservation?: AdmissionReservation }
  | { kind: "already_finalized"; reservation: AdmissionReservation }
  | {
      kind: "stale_reservation";
      code?: AdmissionOwnershipFailureCode | "reservation_required" | "session_not_compensable" | "ownership_lost_during_failure";
      reason: string;
      reservation?: AdmissionReservation;
    }
  | { kind: "identity_mismatch"; reason: string }
  | { kind: "cleanup_pending"; error: string; recoveryAttempts: number; nextRetryAt: string | null }
  | { kind: "cleanup_state_unpersisted"; error: string; persistenceError: string };

function computeRetryBackoffMs(attempts: number): number {
  return Math.min(60_000, 1_000 * Math.pow(2, Math.max(0, attempts - 1)));
}

export function compensateAdmissionReservation(input: CompensateAdmissionInput): CompensationResult {
  const store = createAdmissionReservationStore(input.db);
  const originStore = createMcpOriginStore(input.db);

  let txOutcome:
    | { kind: "compensated"; reservation?: AdmissionReservation; envelope?: AdmissionEventEnvelope; deliveryRevision?: number }
    | { kind: "already_compensated"; reservation?: AdmissionReservation }
    | { kind: "already_finalized"; reservation: AdmissionReservation }
    | {
        kind: "stale_reservation";
        code?: AdmissionOwnershipFailureCode | "reservation_required" | "session_not_compensable";
        reason: string;
        reservation?: AdmissionReservation;
      }
    | { kind: "identity_mismatch"; reason: string };

  // K166-32: Capture the originally authorized ownership snapshot BEFORE any mutation throws.
  let authorizedFailureFence:
    | {
        reservationId: string;
        expectedStage: AdmissionReservationStage;
        expectedRevision: number;
        expectedLeaseToken: string;
        currentAttempts: number;
      }
    | undefined;

  try {
    txOutcome = input.db.sqlite.transaction(() => {
      // K166-34D: Resolve effective wall-clock time AFTER acquiring the SQLite write lock.
      const nowMs = input.nowMs ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();

      // K166-24: Always inspect whether this work session has an associated admission
      // reservation BEFORE permitting reservationless cleanup.
      const associated = store.getByWorkSessionId(input.workSessionId);
      if (associated && !input.reservationId) {
        return {
          kind: "stale_reservation" as const,
          code: "reservation_required" as const,
          reason: `Explicit reservation authority required: work session ${input.workSessionId} has admission reservation ${associated.id} (stage="${associated.stage}").`,
          reservation: associated,
        };
      }

      // 1–2. Reload reservation (if supplied) and verify identity consistency.
      const res = input.reservationId ? store.get(input.reservationId) : undefined;
      if (input.reservationId && !res) {
        return {
          kind: "identity_mismatch" as const,
          reason: `Admission reservation ${input.reservationId} does not exist.`,
        };
      }
      if (associated && res && associated.id !== res.id) {
        return {
          kind: "identity_mismatch" as const,
          reason: `Work session ${input.workSessionId} is associated with reservation ${associated.id}, not ${res.id}.`,
        };
      }

      // 3. Verify reservation belongs to the requested work session.
      if (res && res.workSessionId !== input.workSessionId) {
        return {
          kind: "identity_mismatch" as const,
          reason: `Reservation ${res.id} belongs to session ${res.workSessionId}, not ${input.workSessionId}.`,
        };
      }

      // 4. Verify origin (if supplied) belongs strictly to reservation and session.
      const targetOriginId = input.originId ?? res?.originId;
      if (res && input.originId && (!res.originId || res.originId !== input.originId)) {
        return {
          kind: "identity_mismatch" as const,
          reason: `Origin ${input.originId} does not match reservation ${res.id} origin ${res.originId ?? "none"}.`,
        };
      }
      if (targetOriginId) {
        const originRow = originStore.getOrigin(targetOriginId);
        if (originRow && originRow.workSessionId !== input.workSessionId) {
          return {
            kind: "identity_mismatch" as const,
            reason: `Origin ${targetOriginId} belongs to session ${originRow.workSessionId}, not ${input.workSessionId}.`,
          };
        }
      }

      // 5–8. Terminal idempotency first, then MANDATORY ownership authority (K166-23)!
      if (res) {
        if (res.stage === "finalized") {
          return { kind: "already_finalized" as const, reservation: res };
        }
        if (res.stage === "compensated") {
          return { kind: "already_compensated" as const, reservation: res };
        }
        const ownership = validateAdmissionOwnership(
          res,
          {
            expectedRevision: input.expectedRevision,
            expectedLeaseToken: input.expectedLeaseToken,
          },
          nowMs,
        );
        if (!ownership.ok) {
          return {
            kind: "stale_reservation" as const,
            code: ownership.code,
            reason: ownership.message,
            reservation: res,
          };
        }
        // Snapshot the exact authorized identity before mutating or invoking hooks (K166-32).
        authorizedFailureFence = {
          reservationId: res.id,
          expectedStage: res.stage,
          expectedRevision: res.revision,
          expectedLeaseToken: input.expectedLeaseToken!,
          currentAttempts: res.recoveryAttempts,
        };
      }

      const sessionRow = input.db.sqlite.prepare(
        "select id, workspace_session_id as workspaceSessionId, status from work_sessions where id = ?",
      ).get(input.workSessionId) as { id: string; workspaceSessionId: string; status: string } | undefined;

      if (res && sessionRow && sessionRow.workspaceSessionId !== res.workspaceSessionId) {
        return {
          kind: "identity_mismatch" as const,
          reason: `Reservation ${res.id} workspace ${res.workspaceSessionId} does not match session workspace ${sessionRow.workspaceSessionId}.`,
        };
      }

      // 7. NEVER run destructive admission cleanup against a finalized/running/live session!
      if (sessionRow && sessionRow.status !== "drafting" && sessionRow.status !== "failed") {
        return {
          kind: "stale_reservation" as const,
          code: "session_not_compensable" as const,
          reason: `Work session ${input.workSessionId} is "${sessionRow.status}" and cannot be compensated as an incomplete admission.`,
          ...(res ? { reservation: res } : {}),
        };
      }

      input.beforeAuthorityClose?.();

      // 9–10. Guarded drafting -> failed transition requiring exact affected row when drafting.
      if (sessionRow?.status === "drafting") {
        const failed = input.db.db.update(workSessions)
          .set({ status: "failed", updatedAt: nowIso })
          .where(and(eq(workSessions.id, input.workSessionId), eq(workSessions.status, "drafting")))
          .run();
        if (failed.changes !== 1) {
          throw new Error(`admission_session_cas_conflict: Work session ${input.workSessionId} exited drafting concurrently.`);
        }
      }

      // 11. Close review authority via canonical primitive and revoke ONLY the matching origin.
      closeReviewAuthorityForTerminalSession(input.db, input.workSessionId, nowIso);
      if (targetOriginId) {
        const existingOrigin = originStore.getOrigin(targetOriginId);
        if (existingOrigin && existingOrigin.workSessionId === input.workSessionId && existingOrigin.status !== "revoked") {
          originStore.markOriginStatus({ originId: targetOriginId, status: "revoked", reason: input.reason });
        }
      }

      // 12. Commit `compensated` AND canonical event envelope + delivery fencing atomically.
      let updatedRes: AdmissionReservation | undefined;
      let envelope: AdmissionEventEnvelope | undefined;
      let deliveryRevision: number | undefined;
      if (res) {
        const nextRev = res.revision + 1;
        envelope = {
          eventId: `adm_ev_${res.id}_r${nextRev}_compensated`,
          eventType: "admission.reservation.compensated",
          reservationId: res.id,
          workSessionId: res.workSessionId,
          reservationRevision: nextRev,
          occurredAt: nowIso,
          payload: {
            reservationId: res.id,
            reason: input.reason,
            priorStage: res.stage,
            reservationRevision: nextRev,
            occurredAt: nowIso,
          },
        };
        const transitioned = store.transitionReservation({
          id: res.id,
          expectedStage: res.stage,
          expectedRevision: res.revision,
          expectedLeaseToken: input.expectedLeaseToken!,
          nextStage: "compensated",
          updates: {
            clearLease: true,
            nextRetryAt: null,
            errorMessage: input.reason,
            eventDeliveryPending: true,
            eventDeliveryError: null,
            pendingEventEnvelope: envelope,
            reconciliationState: res.reconciliationState === "normal" ? "normal" : "resolved",
            reconciliationCode: null,
            ...(res.reconciliationState !== "normal" ? { reconciliationResolvedAt: nowIso } : {}),
          },
          nowMs,
        });
        if (!transitioned.ok) {
          throw new Error(`admission_compensation_cas_conflict: ${transitioned.message}`);
        }
        updatedRes = transitioned.reservation;
        deliveryRevision = transitioned.reservation.eventDeliveryRevision;
      }

      return { kind: "compensated" as const, reservation: updatedRes, envelope, deliveryRevision };
    }).immediate();
  } catch (err) {
    // Only transactional DB failures enter cleanup_pending!
    const errMsg = err instanceof Error ? err.message : String(err);
    const failNowMs = input.nowMs ?? Date.now();
    const nextAttempts = (authorizedFailureFence?.currentAttempts ?? 0) + 1;
    const nextRetryAt = nextAttempts >= MAX_ADMISSION_RECOVERY_ATTEMPTS
      ? null
      : new Date(failNowMs + computeRetryBackoffMs(nextAttempts)).toISOString();

    if (authorizedFailureFence) {
      input.beforeFailurePersistence?.();
      try {
        // K166-32: Persist cleanup_pending ONLY if our ORIGINAL authorized
        // `(stage, revision, leaseToken)` is STILL current! Never adopt a
        // competing worker's revision or clear its lease.
        const persisted = input.db.sqlite.transaction(() => {
          const txNowMs = input.nowMs ?? Date.now();
          const current = store.get(authorizedFailureFence!.reservationId);
          if (!current) {
            return { ok: false as const, stale: true, message: "Reservation disappeared during failure persistence." };
          }
          if (current.stage === "finalized" || current.stage === "compensated") {
            return { ok: false as const, stale: true, message: `Reservation already reached terminal stage "${current.stage}".` };
          }
          const t = store.transitionReservation({
            id: authorizedFailureFence!.reservationId,
            expectedStage: authorizedFailureFence!.expectedStage,
            expectedRevision: authorizedFailureFence!.expectedRevision,
            expectedLeaseToken: authorizedFailureFence!.expectedLeaseToken,
            nextStage: "cleanup_pending",
            updates: {
              clearLease: true,
              recoveryAttempts: nextAttempts,
              nextRetryAt,
              errorMessage: `${input.reason} | cleanup_failed: ${errMsg}`,
            },
            nowMs: txNowMs,
          });
          if (!t.ok) {
            const ownershipLost = t.code === "cas_conflict"
              || t.code === "revision_mismatch"
              || t.code === "lease_mismatch"
              || t.code === "lease_expired"
              || t.code === "lease_invalid";
            return { ok: false as const, stale: ownershipLost, message: t.message };
          }
          return { ok: true as const };
        }).immediate();

        if (!persisted.ok) {
          if (persisted.stale) {
            return {
              kind: "stale_reservation",
              code: "ownership_lost_during_failure",
              reason: `Compensation failed (${errMsg}) and ownership changed before cleanup_pending could be persisted (${persisted.message}); replacement owner preserved.`,
              reservation: store.get(authorizedFailureFence.reservationId),
            };
          }
          return {
            kind: "cleanup_state_unpersisted",
            error: errMsg,
            persistenceError: persisted.message,
          };
        }
      } catch (persistErr) {
        return {
          kind: "cleanup_state_unpersisted",
          error: errMsg,
          persistenceError: persistErr instanceof Error ? persistErr.message : String(persistErr),
        };
      }
    }

    // Secondary diagnostic event failure must NOT overwrite the cleanup_pending result (NC-07).
    try {
      input.eventStore?.appendEvent({
        type: "admission.reservation.cleanup_pending",
        sessionId: input.workSessionId,
        payload: {
          ...(input.reservationId ? { reservationId: input.reservationId } : {}),
          reason: input.reason,
          error: errMsg,
          recoveryAttempts: nextAttempts,
          nextRetryAt,
        },
      });
    } catch { /* best-effort diagnostic event */ }

    return {
      kind: "cleanup_pending",
      error: errMsg,
      recoveryAttempts: nextAttempts,
      nextRetryAt,
    };
  }

  if (txOutcome.kind !== "compensated") {
    return txOutcome;
  }

  // Post-commit event publication is STRICTLY separate from the DB transaction.
  let eventDeliveryPending = Boolean(txOutcome.envelope);
  if (txOutcome.envelope && txOutcome.deliveryRevision !== undefined) {
    const delivered = deliverAdmissionEventEnvelope({
      store,
      eventStore: input.eventStore,
      envelope: txOutcome.envelope,
      expectedDeliveryRevision: txOutcome.deliveryRevision,
      afterCommitBeforeEvent: input.afterCommitBeforeEvent,
    });
    const latest = store.get(txOutcome.envelope.reservationId);
    eventDeliveryPending = delivered.kind !== "delivered" || Boolean(latest?.eventDeliveryPending);
  } else if (input.eventStore) {
    try {
      input.afterCommitBeforeEvent?.();
      input.eventStore.appendEvent({
        type: "admission.reservation.compensated",
        sessionId: input.workSessionId,
        payload: { reason: input.reason },
      });
      eventDeliveryPending = false;
    } catch {
      eventDeliveryPending = true;
    }
  }

  return {
    kind: "compensated",
    ...(txOutcome.reservation
      ? { reservation: store.get(txOutcome.reservation.id) ?? txOutcome.reservation }
      : {}),
    ...(txOutcome.envelope ? { eventEnvelope: txOutcome.envelope } : {}),
    eventDeliveryPending,
  };
}
