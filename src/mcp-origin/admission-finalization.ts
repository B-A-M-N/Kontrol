/**
 * Single authoritative atomic admission finalization & running-session
 * reconciliation (K166-03, K166-04, K166-07, K166-08, K166-15, K166-16, K166-17, K166-18).
 *
 * Guarantees:
 * - Validates lease token AND `leaseExpiresAt > nowMs` strictly inside the
 *   immediate SQLite transaction (K166-15).
 * - Persists the canonical `AdmissionEventEnvelope` with `event_delivery_pending=1`
 *   INSIDE the same commit transaction as the state transition (K166-17, K166-18),
 *   eliminating the crash window between commit and notification.
 * - `reconcileExistingAdmission()` validates running/terminal sessions against
 *   the persisted plan, route, thread, and session columns — NEVER certifying a
 *   corrupt/mismatched admission as `finalized` and NEVER destroying a live
 *   session's authority (K166-16).
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { workSessions } from "../db/schema.js";
import type { EventStore } from "../event-log.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { ReviewThreadStore } from "../review-thread/thread-store.js";
import {
  evaluateAdmissionExpiration,
  validateAdmissionLease,
  validateLiveRouteAgainstPlannedContract,
  type AdmissionEventEnvelope,
} from "./admission-contract.js";
import {
  createAdmissionReservationStore,
  type AdmissionReservation,
} from "./admission-reservations.js";

export interface FinalizeAdmissionInput {
  db: DatabaseHandle;
  reservationId: string;
  expectedRevision?: number;
  expectedLeaseToken?: string;
  source: "live" | "recovery";
  reviewRoutes?: ReviewRouteStore;
  reviewThreads?: ReviewThreadStore;
  eventStore?: EventStore;
  nowMs?: number;
  /** Optional fault-injection hook executed inside the immediate tx before commit. */
  beforeFinalizationCommit?: () => void;
  /** Optional fault-injection hook executed immediately after commit and before event publication. */
  afterCommitBeforeEvent?: () => void;
}

export type FinalizeAdmissionResult =
  | {
      kind: "finalized";
      reservation: AdmissionReservation;
      routeId: string;
      reviewThreadId?: string;
      eventEnvelope: AdmissionEventEnvelope;
      eventDeliveryPending: boolean;
    }
  | {
      kind: "already_finalized";
      reservation: AdmissionReservation;
    }
  | {
      kind: "rejected";
      code: string;
      message: string;
      reservation?: AdmissionReservation;
    };

class FinalizationRollbackError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly reservation?: AdmissionReservation,
  ) {
    super(message);
  }
}

function publishCommittedEnvelope(
  store: ReturnType<typeof createAdmissionReservationStore>,
  eventStore: EventStore | undefined,
  envelope: AdmissionEventEnvelope,
  afterCommitBeforeEvent?: () => void,
): boolean {
  let eventDeliveryPending = true;
  if (!eventStore) return eventDeliveryPending;
  try {
    afterCommitBeforeEvent?.();
    eventStore.appendEvent({
      id: envelope.eventId,
      type: envelope.eventType,
      sessionId: envelope.workSessionId,
      payload: envelope.payload,
    });
    store.markEventDeliveryStatus(envelope.reservationId, false, null, envelope.eventId);
    eventDeliveryPending = false;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    try {
      store.markEventDeliveryStatus(envelope.reservationId, true, errMsg, envelope.eventId);
    } catch { /* authoritative business commit & pending envelope remain intact */ }
  }
  return eventDeliveryPending;
}

export function finalizeAdmission(input: FinalizeAdmissionInput): FinalizeAdmissionResult {
  const store = createAdmissionReservationStore(input.db);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  let committed:
    | {
        kind: "finalized";
        reservation: AdmissionReservation;
        routeId: string;
        reviewThreadId?: string;
        envelope: AdmissionEventEnvelope;
      }
    | { kind: "already_finalized"; reservation: AdmissionReservation };

  try {
    committed = input.db.sqlite.transaction(() => {
      // 1. Reload reservation inside the immediate transaction.
      const res = store.get(input.reservationId);
      if (!res) {
        throw new FinalizationRollbackError("admission_not_found", `Admission reservation ${input.reservationId} not found.`);
      }
      if (res.stage === "finalized") {
        return { kind: "already_finalized" as const, reservation: res };
      }
      if (res.stage !== "activated") {
        throw new FinalizationRollbackError(
          "admission_invalid_stage",
          `Cannot finalize admission reservation ${res.id} in stage "${res.stage}" (expected "activated").`,
          res,
        );
      }
      // 2. Verify revision AND live unexpired ownership lease (K166-15).
      if (input.expectedRevision !== undefined && res.revision !== input.expectedRevision) {
        throw new FinalizationRollbackError(
          "admission_cas_conflict",
          `Reservation ${res.id} revision mismatch (expected ${input.expectedRevision}, actual ${res.revision}).`,
          res,
        );
      }
      if (input.expectedLeaseToken !== undefined) {
        const leaseCheck = validateAdmissionLease(res, input.expectedLeaseToken, nowMs);
        if (!leaseCheck.ok) {
          throw new FinalizationRollbackError(leaseCheck.code, leaseCheck.message, res);
        }
      }
      // 3. Validate admission TTL strictly (rejects malformed/NaN timestamps & expired rows).
      const exp = evaluateAdmissionExpiration(res.expiresAt, nowMs);
      if (!exp.ok) {
        throw new FinalizationRollbackError(exp.code, exp.message, res);
      }
      // 4. Verify persisted plan parsed cleanly (no corrupt/bad-digest/cross-owner fallback).
      if (!res.plannedRoute) {
        throw new FinalizationRollbackError(
          res.planInvalidCode ?? "admission_plan_invalid",
          res.planInvalidMessage ?? "Persisted admission plan is invalid.",
          res,
        );
      }
      // 5. Reload session and verify it is still `drafting` and belongs to workspace.
      const sessionRow = input.db.sqlite.prepare(
        "select id, workspace_session_id as workspaceSessionId, status from work_sessions where id = ?",
      ).get(res.workSessionId) as { id: string; workspaceSessionId: string; status: string } | undefined;
      if (!sessionRow) {
        throw new FinalizationRollbackError(
          "admission_session_missing",
          `Work session ${res.workSessionId} no longer exists.`,
          res,
        );
      }
      if (sessionRow.workspaceSessionId !== res.workspaceSessionId) {
        throw new FinalizationRollbackError(
          "admission_workspace_mismatch",
          `Reservation ${res.id} workspace ${res.workspaceSessionId} does not match session workspace ${sessionRow.workspaceSessionId}.`,
          res,
        );
      }
      if (sessionRow.status !== "drafting") {
        throw new FinalizationRollbackError(
          "admission_session_not_drafting",
          `Work session ${res.workSessionId} is "${sessionRow.status}", not "drafting".`,
          res,
        );
      }

      // 6–8. Reload route, thread, and validate EVERY invariant (including preset & concrete identity).
      const liveRoute = input.reviewRoutes?.getRouteBySession(res.workSessionId);
      const liveThread = liveRoute && input.reviewThreads
        ? input.reviewThreads.getForRoute(liveRoute.id, liveRoute.routeEpoch)
        : undefined;
      const planCheck = validateLiveRouteAgainstPlannedContract({
        plan: res.plannedRoute,
        liveRoute,
        liveThread,
        expectedWorkSessionId: res.workSessionId,
        expectedRouteId: res.routeId,
        expectedThreadId: res.reviewThreadId,
        requireConcreteIdentity: true,
        db: input.db,
      });
      if (!planCheck.ok) {
        throw new FinalizationRollbackError(planCheck.code, planCheck.message, res);
      }

      input.beforeFinalizationCommit?.();

      // 9. Transition session `drafting -> in_progress` requiring exactly 1 affected row.
      const flipped = input.db.db.update(workSessions)
        .set({
          status: "in_progress",
          requiredRouteId: liveRoute!.id,
          requiredRouteTransport: liveRoute!.deliveryTransport,
          requiredRouteProvider: liveRoute!.webuiProvider ?? null,
          requiredRouteOwnerPrincipalId: liveRoute!.ownerPrincipalId,
          updatedAt: nowIso,
        })
        .where(and(
          eq(workSessions.id, res.workSessionId),
          eq(workSessions.status, "drafting"),
        ))
        .run();
      if (flipped.changes !== 1) {
        throw new FinalizationRollbackError(
          "admission_session_cas_conflict",
          `Work session ${res.workSessionId} changed concurrently during finalization.`,
          res,
        );
      }

      // 10. Persist canonical event envelope + `eventDeliveryPending=1` ATOMICALLY
      //     inside the same commit transaction (K166-17, K166-18).
      const nextRev = res.revision + 1;
      const eventType = input.source === "recovery"
        ? "admission.reservation.resumed"
        : "admission.reservation.finalized";
      const envelope: AdmissionEventEnvelope = {
        eventId: `adm_ev_${res.id}_r${nextRev}_${eventType.split(".").pop()}`,
        eventType,
        reservationId: res.id,
        workSessionId: res.workSessionId,
        reservationRevision: nextRev,
        occurredAt: nowIso,
        payload: {
          reservationId: res.id,
          routeId: liveRoute!.id,
          ...(liveThread ? { reviewThreadId: liveThread.id } : {}),
          source: input.source,
          reservationRevision: nextRev,
          occurredAt: nowIso,
        },
      };

      const transitioned = store.transitionReservation({
        id: res.id,
        expectedStage: "activated",
        expectedRevision: res.revision,
        ...(input.expectedLeaseToken !== undefined ? { expectedLeaseToken: input.expectedLeaseToken } : {}),
        nextStage: "finalized",
        updates: {
          routeId: liveRoute!.id,
          reviewThreadId: liveThread?.id ?? null,
          clearLease: true,
          errorMessage: null,
          nextRetryAt: null,
          eventDeliveryPending: true,
          eventDeliveryError: null,
          pendingEventEnvelope: envelope,
        },
        nowMs,
      });
      if (!transitioned.ok) {
        throw new FinalizationRollbackError(transitioned.code, transitioned.message, res);
      }

      return {
        kind: "finalized" as const,
        reservation: transitioned.reservation,
        routeId: liveRoute!.id,
        ...(liveThread ? { reviewThreadId: liveThread.id } : {}),
        envelope,
      };
    }).immediate();
  } catch (err) {
    if (err instanceof FinalizationRollbackError) {
      return {
        kind: "rejected",
        code: err.code,
        message: err.message,
        ...(err.reservation ? { reservation: err.reservation } : {}),
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      kind: "rejected",
      code: "admission_finalization_error",
      message: msg,
    };
  }

  if (committed.kind === "already_finalized") {
    return committed;
  }

  // 11. Publish exact canonical envelope outside the transaction; clear pending flag on success.
  const eventDeliveryPending = publishCommittedEnvelope(
    store,
    input.eventStore,
    committed.envelope,
    input.afterCommitBeforeEvent,
  );

  return {
    kind: "finalized",
    reservation: store.get(committed.reservation.id) ?? committed.reservation,
    routeId: committed.routeId,
    ...(committed.reviewThreadId ? { reviewThreadId: committed.reviewThreadId } : {}),
    eventEnvelope: committed.envelope,
    eventDeliveryPending,
  };
}

export interface ReconcileExistingAdmissionInput {
  db: DatabaseHandle;
  reservationId: string;
  expectedRevision: number;
  expectedLeaseToken: string;
  reviewRoutes?: ReviewRouteStore;
  reviewThreads?: ReviewThreadStore;
  eventStore?: EventStore;
  nowMs?: number;
}

export type ReconcileExistingAdmissionResult =
  | {
      kind: "reconciled";
      reservation: AdmissionReservation;
      eventEnvelope: AdmissionEventEnvelope;
      eventDeliveryPending: boolean;
    }
  | {
      kind: "inconsistent";
      code: string;
      message: string;
      reservation?: AdmissionReservation;
    };

/**
 * Authoritative reconciliation for an already-running / non-drafting session
 * whose admission reservation is still in `activated` (or another non-terminal
 * stage) (K166-16, NC-28, NC-29, NC-30).
 *
 * NEVER certifies corrupt, mismatched, or unauthorized admissions as `finalized`.
 * NEVER destroys a running session's authority when reconciliation fails.
 */
export function reconcileExistingAdmission(
  input: ReconcileExistingAdmissionInput,
): ReconcileExistingAdmissionResult {
  const store = createAdmissionReservationStore(input.db);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const txResult = input.db.sqlite.transaction(():
    | { kind: "reconciled"; reservation: AdmissionReservation; envelope: AdmissionEventEnvelope }
    | { kind: "inconsistent"; code: string; message: string; reservation?: AdmissionReservation } => {
    const res = store.get(input.reservationId);
    if (!res) {
      return {
        kind: "inconsistent",
        code: "admission_not_found",
        message: `Admission reservation ${input.reservationId} not found during reconciliation.`,
      };
    }
    if (res.stage !== "activated") {
      return {
        kind: "inconsistent",
        code: "admission_non_activated_running_session",
        message: `Non-drafting session ${res.workSessionId} has reservation ${res.id} in unexpected stage "${res.stage}".`,
        reservation: res,
      };
    }
    const leaseCheck = validateAdmissionLease(res, input.expectedLeaseToken, nowMs);
    if (!leaseCheck.ok) {
      return {
        kind: "inconsistent",
        code: leaseCheck.code,
        message: leaseCheck.message,
        reservation: res,
      };
    }
    if (res.revision !== input.expectedRevision) {
      return {
        kind: "inconsistent",
        code: "admission_cas_conflict",
        message: `Reservation ${res.id} revision changed during reconciliation (expected ${input.expectedRevision}, actual ${res.revision}).`,
        reservation: res,
      };
    }
    if (!res.plannedRoute) {
      const msg = `Corrupt/invalid persisted admission plan (${res.planInvalidCode ?? "unknown"}): ${res.planInvalidMessage ?? "cannot validate"}.`;
      input.db.sqlite.prepare(
        "update work_session_admission_reservations set error_message = ?, updated_at = ? where id = ? and revision = ?",
      ).run(`inconsistent: ${msg}`, nowIso, res.id, res.revision);
      return {
        kind: "inconsistent",
        code: res.planInvalidCode ?? "admission_plan_invalid",
        message: msg,
        reservation: store.get(res.id) ?? res,
      };
    }

    const sessionRow = input.db.sqlite.prepare(`
      select id, workspace_session_id as workspaceSessionId, status,
             required_route_id as requiredRouteId,
             required_route_transport as requiredRouteTransport,
             required_route_provider as requiredRouteProvider,
             required_route_owner_principal_id as requiredRouteOwnerPrincipalId
        from work_sessions
       where id = ?
    `).get(res.workSessionId) as {
      id: string;
      workspaceSessionId: string;
      status: string;
      requiredRouteId?: string | null;
      requiredRouteTransport?: string | null;
      requiredRouteProvider?: string | null;
      requiredRouteOwnerPrincipalId?: string | null;
    } | undefined;

    if (!sessionRow) {
      return {
        kind: "inconsistent",
        code: "admission_session_missing",
        message: `Orphaned reservation ${res.id}: work session ${res.workSessionId} no longer exists.`,
        reservation: res,
      };
    }
    if (sessionRow.workspaceSessionId !== res.workspaceSessionId) {
      return {
        kind: "inconsistent",
        code: "admission_workspace_mismatch",
        message: `Reservation ${res.id} workspace ${res.workspaceSessionId} does not match session workspace ${sessionRow.workspaceSessionId}.`,
        reservation: res,
      };
    }

    const liveRoute = input.reviewRoutes?.getRouteBySession(res.workSessionId);
    const liveThread = liveRoute && input.reviewThreads
      ? input.reviewThreads.getForRoute(liveRoute.id, liveRoute.routeEpoch)
      : undefined;

    const planCheck = validateLiveRouteAgainstPlannedContract({
      plan: res.plannedRoute,
      liveRoute,
      liveThread,
      expectedWorkSessionId: res.workSessionId,
      expectedRouteId: res.routeId,
      expectedThreadId: res.reviewThreadId,
      requireConcreteIdentity: true,
      db: input.db,
    });
    if (!planCheck.ok) {
      input.db.sqlite.prepare(
        "update work_session_admission_reservations set error_message = ?, updated_at = ? where id = ? and revision = ?",
      ).run(`inconsistent: ${planCheck.code}: ${planCheck.message}`, nowIso, res.id, res.revision);
      return {
        kind: "inconsistent",
        code: planCheck.code,
        message: planCheck.message,
        reservation: store.get(res.id) ?? res,
      };
    }

    // Verify required_route_* columns stored on the running session agree with the route.
    if (
      (sessionRow.requiredRouteId && sessionRow.requiredRouteId !== liveRoute!.id)
      || (sessionRow.requiredRouteTransport && sessionRow.requiredRouteTransport !== liveRoute!.deliveryTransport)
      || (sessionRow.requiredRouteOwnerPrincipalId && sessionRow.requiredRouteOwnerPrincipalId !== liveRoute!.ownerPrincipalId)
    ) {
      const msg = `Session ${sessionRow.id} required_route_* columns do not match active route ${liveRoute!.id}.`;
      input.db.sqlite.prepare(
        "update work_session_admission_reservations set error_message = ?, updated_at = ? where id = ? and revision = ?",
      ).run(`inconsistent: ${msg}`, nowIso, res.id, res.revision);
      return {
        kind: "inconsistent",
        code: "admission_session_route_column_mismatch",
        message: msg,
        reservation: store.get(res.id) ?? res,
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
        sessionStatus: sessionRow.status,
        reservationRevision: nextRev,
        occurredAt: nowIso,
      },
    };

    const transitioned = store.transitionReservation({
      id: res.id,
      expectedStage: "activated",
      expectedRevision: res.revision,
      expectedLeaseToken: input.expectedLeaseToken,
      nextStage: "finalized",
      updates: {
        routeId: liveRoute!.id,
        reviewThreadId: liveThread?.id ?? null,
        clearLease: true,
        errorMessage: null,
        nextRetryAt: null,
        eventDeliveryPending: true,
        eventDeliveryError: null,
        pendingEventEnvelope: envelope,
      },
      nowMs,
    });
    if (!transitioned.ok) {
      return {
        kind: "inconsistent",
        code: transitioned.code,
        message: transitioned.message,
        reservation: res,
      };
    }
    return { kind: "reconciled", reservation: transitioned.reservation, envelope };
  }).immediate();

  if (txResult.kind !== "reconciled") {
    return txResult;
  }
  const eventDeliveryPending = publishCommittedEnvelope(
    store,
    input.eventStore,
    txResult.envelope,
  );
  return {
    kind: "reconciled",
    reservation: store.get(txResult.reservation.id) ?? txResult.reservation,
    eventEnvelope: txResult.envelope,
    eventDeliveryPending,
  };
}
