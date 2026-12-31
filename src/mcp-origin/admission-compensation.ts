/**
 * Single authoritative atomic admission compensation (K166-01, K166-03, K166-05,
 * K166-09, K166-15, K166-17, K166-18).
 *
 * Guarantees:
 * - NEVER closes review authority or revokes origins on a `finalized` reservation
 *   or a live/non-drafting/non-failed session (`already_finalized`, `stale_reservation`).
 * - Verifies reservation <-> session <-> origin identity AND live unexpired lease
 *   before mutating anything.
 * - Persists the canonical `AdmissionEventEnvelope` with `event_delivery_pending=1`
 *   INSIDE the commit transaction so crash-after-commit never loses event intent.
 * - Separates transactional failures (`cleanup_pending` / `cleanup_state_unpersisted`)
 *   from post-commit event publication failures (`eventDeliveryPending: true`).
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { workSessions } from "../db/schema.js";
import type { EventStore } from "../event-log.js";
import { closeReviewAuthorityForTerminalSession } from "../review-routing/terminal-cleanup.js";
import { createMcpOriginStore } from "./origin-store.js";
import {
  validateAdmissionLease,
  type AdmissionEventEnvelope,
} from "./admission-contract.js";
import {
  createAdmissionReservationStore,
  MAX_ADMISSION_RECOVERY_ATTEMPTS,
  type AdmissionReservation,
} from "./admission-reservations.js";

export interface CompensateAdmissionInput {
  db: DatabaseHandle;
  reservationId?: string;
  workSessionId: string;
  originId?: string;
  expectedRevision?: number;
  expectedLeaseToken?: string;
  reason: string;
  eventStore?: EventStore;
  nowMs?: number;
  /** Optional fault-injection hook executed inside the immediate tx before authority cleanup. */
  beforeAuthorityClose?: () => void;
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
  | { kind: "stale_reservation"; reason: string; reservation?: AdmissionReservation }
  | { kind: "identity_mismatch"; reason: string }
  | { kind: "cleanup_pending"; error: string; recoveryAttempts: number; nextRetryAt: string }
  | { kind: "cleanup_state_unpersisted"; error: string; persistenceError: string };

function computeRetryBackoffMs(attempts: number): number {
  return Math.min(60_000, 1_000 * Math.pow(2, Math.max(0, attempts - 1)));
}

export function compensateAdmissionReservation(input: CompensateAdmissionInput): CompensationResult {
  const store = createAdmissionReservationStore(input.db);
  const originStore = createMcpOriginStore(input.db);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  let txOutcome:
    | { kind: "compensated"; reservation?: AdmissionReservation; envelope?: AdmissionEventEnvelope }
    | { kind: "already_compensated"; reservation?: AdmissionReservation }
    | { kind: "already_finalized"; reservation: AdmissionReservation }
    | { kind: "stale_reservation"; reason: string; reservation?: AdmissionReservation }
    | { kind: "identity_mismatch"; reason: string };

  let currentAttempts = 0;

  try {
    txOutcome = input.db.sqlite.transaction(() => {
      // 1–2. Reload reservation (if supplied) and work session inside the tx.
      const res = input.reservationId ? store.get(input.reservationId) : undefined;
      if (input.reservationId && !res) {
        return {
          kind: "identity_mismatch" as const,
          reason: `Admission reservation ${input.reservationId} does not exist.`,
        };
      }
      if (res) {
        currentAttempts = res.recoveryAttempts;
      }

      // 3. Verify reservation belongs to the requested work session.
      if (res && res.workSessionId !== input.workSessionId) {
        return {
          kind: "identity_mismatch" as const,
          reason: `Reservation ${res.id} belongs to session ${res.workSessionId}, not ${input.workSessionId}.`,
        };
      }

      // 4. Verify origin (if supplied) belongs to reservation and session.
      const targetOriginId = input.originId ?? res?.originId;
      if (res && input.originId && res.originId && res.originId !== input.originId) {
        return {
          kind: "identity_mismatch" as const,
          reason: `Origin ${input.originId} does not match reservation ${res.id} origin ${res.originId}.`,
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

      // 5–8. Inspect current reservation stage & enforce revision + live unexpired lease (K166-15).
      if (res) {
        if (res.stage === "finalized") {
          return { kind: "already_finalized" as const, reservation: res };
        }
        if (res.stage === "compensated") {
          return { kind: "already_compensated" as const, reservation: res };
        }
        if (input.expectedRevision !== undefined && res.revision !== input.expectedRevision) {
          return {
            kind: "stale_reservation" as const,
            reason: `Reservation ${res.id} revision changed (expected ${input.expectedRevision}, actual ${res.revision}).`,
            reservation: res,
          };
        }
        if (input.expectedLeaseToken !== undefined) {
          const leaseCheck = validateAdmissionLease(res, input.expectedLeaseToken, nowMs);
          if (!leaseCheck.ok) {
            return {
              kind: "stale_reservation" as const,
              reason: leaseCheck.message,
              reservation: res,
            };
          }
        }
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

      // 12. Commit `compensated` AND canonical event envelope atomically (K166-17, K166-18).
      let updatedRes: AdmissionReservation | undefined;
      let envelope: AdmissionEventEnvelope | undefined;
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
          ...(input.expectedLeaseToken !== undefined ? { expectedLeaseToken: input.expectedLeaseToken } : {}),
          nextStage: "compensated",
          updates: {
            clearLease: true,
            nextRetryAt: null,
            errorMessage: input.reason,
            eventDeliveryPending: true,
            eventDeliveryError: null,
            pendingEventEnvelope: envelope,
          },
          nowMs,
        });
        if (!transitioned.ok) {
          throw new Error(`admission_compensation_cas_conflict: ${transitioned.message}`);
        }
        updatedRes = transitioned.reservation;
      }

      return { kind: "compensated" as const, reservation: updatedRes, envelope };
    }).immediate();
  } catch (err) {
    // Only transactional DB failures enter cleanup_pending!
    const errMsg = err instanceof Error ? err.message : String(err);
    const nextAttempts = currentAttempts + 1;
    const nextRetryAt = new Date(nowMs + computeRetryBackoffMs(nextAttempts)).toISOString();
    if (input.reservationId) {
      try {
        const current = store.get(input.reservationId);
        if (current && current.stage !== "finalized" && current.stage !== "compensated") {
          const persisted = store.transitionReservation({
            id: current.id,
            expectedStage: current.stage,
            expectedRevision: current.revision,
            nextStage: "cleanup_pending",
            updates: {
              clearLease: true,
              recoveryAttempts: nextAttempts,
              nextRetryAt: nextAttempts >= MAX_ADMISSION_RECOVERY_ATTEMPTS ? null : nextRetryAt,
              errorMessage: `${input.reason} | cleanup_failed: ${errMsg}`,
            },
            nowMs,
          });
          if (!persisted.ok) {
            return {
              kind: "cleanup_state_unpersisted",
              error: errMsg,
              persistenceError: persisted.message,
            };
          }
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

  // Post-commit event publication is STRICTLY separate from the DB transaction (K166-03/17/18).
  let eventDeliveryPending = Boolean(txOutcome.envelope);
  try {
    input.afterCommitBeforeEvent?.();
    if (input.eventStore) {
      if (txOutcome.envelope) {
        input.eventStore.appendEvent({
          id: txOutcome.envelope.eventId,
          type: txOutcome.envelope.eventType,
          sessionId: txOutcome.envelope.workSessionId,
          payload: txOutcome.envelope.payload,
        });
        store.markEventDeliveryStatus(txOutcome.envelope.reservationId, false, null, txOutcome.envelope.eventId);
        eventDeliveryPending = false;
      } else {
        input.eventStore.appendEvent({
          type: "admission.reservation.compensated",
          sessionId: input.workSessionId,
          payload: { reason: input.reason },
        });
        eventDeliveryPending = false;
      }
    }
  } catch (err) {
    eventDeliveryPending = true;
    const errMsg = err instanceof Error ? err.message : String(err);
    if (txOutcome.reservation && txOutcome.envelope) {
      try {
        store.markEventDeliveryStatus(txOutcome.reservation.id, true, errMsg, txOutcome.envelope.eventId);
      } catch { /* business outcome & pending envelope remain intact */ }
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
