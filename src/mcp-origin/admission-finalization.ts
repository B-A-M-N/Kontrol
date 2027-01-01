/**
 * Single authoritative atomic admission finalization, existing-session
 * reconciliation, and conflict-verified event publication
 * (K166-03, K166-04, K166-07, K166-08, K166-15..18, K166-23, K166-25..30, K166-34D).
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { workSessions } from "../db/schema.js";
import { canonicalEventJson, type EventStore } from "../event-log.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { ReviewThreadStore } from "../review-thread/thread-store.js";
import type { WorkSessionStatus } from "../work-sessions/types.js";
import {
  evaluateAdmissionExpiration,
  validateAdmissionOwnership,
  validateLiveRouteAgainstPlannedContract,
  validateSessionAdmissionBinding,
  type AdmissionEventEnvelope,
  type AdmissionMutationAuthority,
} from "./admission-contract.js";
import {
  createAdmissionReservationStore,
  type AdmissionReservation,
} from "./admission-reservations.js";

export type DeliverAdmissionEventOutcome =
  | { kind: "delivered"; outcome: "inserted" | "identical_replay"; staleAck?: boolean }
  | { kind: "identity_conflict"; message: string; mismatchFields: string[]; staleFailure?: boolean }
  | { kind: "failed"; error: string; staleFailure?: boolean };

/**
 * Shared authoritative event delivery & atomic conditional acknowledgement (K166-29, K166-30).
 *
 * - Uses `eventStore.appendAuthoritativeEvent` when available; when a mock store
 *   only provides `appendEvent`, verifies the returned event's `id`, `type`,
 *   `sessionId`, and canonical payload before acknowledging.
 * - Acknowledges via conditional `(reservationId, eventId, expectedDeliveryRevision)`
 *   SQLite update; a late failure NEVER resurrects an already-acknowledged event.
 */
export function deliverAdmissionEventEnvelope(input: {
  store: ReturnType<typeof createAdmissionReservationStore>;
  eventStore: EventStore | undefined;
  envelope: AdmissionEventEnvelope;
  expectedDeliveryRevision: number;
  afterCommitBeforeEvent?: () => void;
  afterEventAppendBeforeAck?: () => void;
  beforeFailureRecord?: () => void;
}): DeliverAdmissionEventOutcome {
  const { store, eventStore, envelope, expectedDeliveryRevision } = input;
  if (!eventStore) {
    return { kind: "failed", error: "eventStore unavailable" };
  }
  try {
    input.afterCommitBeforeEvent?.();
    let appendOutcome: "inserted" | "identical_replay" = "inserted";
    if (typeof eventStore.appendAuthoritativeEvent === "function") {
      const res = eventStore.appendAuthoritativeEvent({
        id: envelope.eventId,
        type: envelope.eventType,
        sessionId: envelope.workSessionId,
        payload: envelope.payload,
      });
      if (res.outcome === "identity_conflict") {
        input.beforeFailureRecord?.();
        const rec = store.recordAdmissionEventFailure({
          reservationId: envelope.reservationId,
          eventId: envelope.eventId,
          expectedDeliveryRevision,
          error: `event_identity_conflict: ${res.message}`,
        });
        return {
          kind: "identity_conflict",
          message: res.message,
          mismatchFields: res.mismatchFields,
          staleFailure: !rec.ok,
        };
      }
      appendOutcome = res.outcome;
    } else {
      const returned = eventStore.appendEvent({
        id: envelope.eventId,
        type: envelope.eventType,
        sessionId: envelope.workSessionId,
        payload: envelope.payload,
      });
      if (returned) {
        const mismatchFields: string[] = [];
        if (returned.id !== envelope.eventId) mismatchFields.push("id");
        if (returned.type !== envelope.eventType) mismatchFields.push("type");
        if (returned.sessionId !== envelope.workSessionId) mismatchFields.push("sessionId");
        if (canonicalEventJson(returned.payload) !== canonicalEventJson(envelope.payload)) {
          mismatchFields.push("payload");
        }
        if (mismatchFields.length > 0) {
          const message = `Event ID "${envelope.eventId}" returned conflicting ${mismatchFields.join(", ")}.`;
          input.beforeFailureRecord?.();
          const rec = store.recordAdmissionEventFailure({
            reservationId: envelope.reservationId,
            eventId: envelope.eventId,
            expectedDeliveryRevision,
            error: `event_identity_conflict: ${message}`,
          });
          return {
            kind: "identity_conflict",
            message,
            mismatchFields,
            staleFailure: !rec.ok,
          };
        }
      }
    }

    input.afterEventAppendBeforeAck?.();
    const ack = store.acknowledgeAdmissionEvent({
      reservationId: envelope.reservationId,
      eventId: envelope.eventId,
      expectedDeliveryRevision,
    });
    return {
      kind: "delivered",
      outcome: appendOutcome,
      staleAck: !ack.ok,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    input.beforeFailureRecord?.();
    let staleFailure = false;
    try {
      const rec = store.recordAdmissionEventFailure({
        reservationId: envelope.reservationId,
        eventId: envelope.eventId,
        expectedDeliveryRevision,
        error: errMsg,
      });
      staleFailure = !rec.ok;
    } catch { /* authoritative business commit & pending envelope remain intact */ }
    return { kind: "failed", error: errMsg, staleFailure };
  }
}

export interface FinalizeAdmissionInput extends AdmissionMutationAuthority {
  db: DatabaseHandle;
  source: "live" | "recovery";
  reviewRoutes?: ReviewRouteStore;
  reviewThreads?: ReviewThreadStore;
  eventStore?: EventStore;
  nowMs?: number;
  /** Optional fault-injection hook executed inside the immediate tx before commit. */
  beforeFinalizationCommit?: () => void;
  /** Optional fault-injection hook executed immediately after commit and before event publication. */
  afterCommitBeforeEvent?: () => void;
  /** Optional fault-injection hook executed immediately after event append and before acknowledgement. */
  afterEventAppendBeforeAck?: () => void;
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

export function finalizeAdmission(input: FinalizeAdmissionInput): FinalizeAdmissionResult {
  const store = createAdmissionReservationStore(input.db);

  let committed:
    | {
        kind: "finalized";
        reservation: AdmissionReservation;
        routeId: string;
        reviewThreadId?: string;
        envelope: AdmissionEventEnvelope;
        deliveryRevision: number;
      }
    | { kind: "already_finalized"; reservation: AdmissionReservation };

  try {
    committed = input.db.sqlite.transaction(() => {
      // K166-34D: Resolve effective wall-clock time AFTER acquiring the SQLite write lock.
      const nowMs = input.nowMs ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();

      // 1. Reload reservation inside the immediate transaction.
      const res = store.get(input.reservationId);
      if (!res) {
        throw new FinalizationRollbackError("admission_not_found", `Admission reservation ${input.reservationId} not found.`);
      }
      // Preserve terminal idempotency without requiring the now-cleared lease.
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
      // 2. K166-23: Mandatory ownership authority (revision + non-empty unexpired lease token).
      const ownership = validateAdmissionOwnership(
        res,
        {
          expectedRevision: (input as Partial<FinalizeAdmissionInput>).expectedRevision,
          expectedLeaseToken: (input as Partial<FinalizeAdmissionInput>).expectedLeaseToken,
        },
        nowMs,
      );
      if (!ownership.ok) {
        throw new FinalizationRollbackError(ownership.code, ownership.message, res);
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

      // 10. Persist canonical event envelope + `eventDeliveryPending=1` + `pendingEventId`
      //     + incremented `eventDeliveryRevision` ATOMICALLY inside commit tx (K166-17, 18, 29).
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
          reconciliationState: "normal",
          reconciliationCode: null,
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
        deliveryRevision: transitioned.reservation.eventDeliveryRevision,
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

  // 11. Publish exact canonical envelope outside the transaction; acknowledge atomically on verified delivery.
  const delivered = deliverAdmissionEventEnvelope({
    store,
    eventStore: input.eventStore,
    envelope: committed.envelope,
    expectedDeliveryRevision: committed.deliveryRevision,
    afterCommitBeforeEvent: input.afterCommitBeforeEvent,
    afterEventAppendBeforeAck: input.afterEventAppendBeforeAck,
  });

  const latest = store.get(committed.reservation.id) ?? committed.reservation;
  return {
    kind: "finalized",
    reservation: latest,
    routeId: committed.routeId,
    ...(committed.reviewThreadId ? { reviewThreadId: committed.reviewThreadId } : {}),
    eventEnvelope: committed.envelope,
    eventDeliveryPending: delivered.kind !== "delivered" || latest.eventDeliveryPending,
  };
}

export interface ReconcileExistingAdmissionInput extends AdmissionMutationAuthority {
  db: DatabaseHandle;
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
      kind: "already_finalized";
      reservation: AdmissionReservation;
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
 * stage) (K166-16, K166-23, K166-25, K166-26, K166-27, K166-28, K166-34D).
 *
 * - NEVER accepts missing/null or mismatched required route columns (`id`,
 *   `transport`, `provider`, `ownerPrincipalId`).
 * - NEVER finalizes a `drafting` session (refuses without mutating).
 * - Persists unresolved inconsistencies durably in `reconciliation_state`
 *   independently of temporary lease ownership so repeated recovery and restart
 *   cannot conceal corruption.
 */
export function reconcileExistingAdmission(
  input: ReconcileExistingAdmissionInput,
): ReconcileExistingAdmissionResult {
  const store = createAdmissionReservationStore(input.db);

  const txResult = input.db.sqlite.transaction(():
    | { kind: "reconciled"; reservation: AdmissionReservation; envelope: AdmissionEventEnvelope; deliveryRevision: number }
    | { kind: "already_finalized"; reservation: AdmissionReservation }
    | { kind: "inconsistent"; code: string; message: string; reservation?: AdmissionReservation } => {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const res = store.get(input.reservationId);
    if (!res) {
      return {
        kind: "inconsistent",
        code: "admission_not_found",
        message: `Admission reservation ${input.reservationId} not found during reconciliation.`,
      };
    }
    if (res.stage === "finalized" && (res.reconciliationState === "normal" || res.reconciliationState === "resolved")) {
      return { kind: "already_finalized", reservation: res };
    }
    // K166-23: Ownership authority is mandatory before any reconciliation mutation.
    const ownership = validateAdmissionOwnership(
      res,
      {
        expectedRevision: (input as Partial<ReconcileExistingAdmissionInput>).expectedRevision,
        expectedLeaseToken: (input as Partial<ReconcileExistingAdmissionInput>).expectedLeaseToken,
      },
      nowMs,
    );
    if (!ownership.ok) {
      return {
        kind: "inconsistent",
        code: ownership.code,
        message: ownership.message,
        reservation: res,
      };
    }

    const persistInconsistent = (code: string, message: string, quarantine = false) => {
      const marked = store.markReconciliationInconsistent({
        id: res.id,
        expectedRevision: res.revision,
        expectedLeaseToken: input.expectedLeaseToken,
        code,
        message,
        quarantine,
        clearLease: true,
        nowMs,
      });
      return {
        kind: "inconsistent" as const,
        code,
        message,
        reservation: marked.ok ? marked.reservation : (store.get(res.id) ?? res),
      };
    };

    if (res.stage !== "activated") {
      return persistInconsistent(
        "admission_non_activated_running_session",
        `Non-drafting session ${res.workSessionId} has reservation ${res.id} in unexpected stage "${res.stage}".`,
        true,
      );
    }

    if (!res.plannedRoute) {
      const code = res.planInvalidCode ?? "admission_plan_invalid";
      const msg = `Corrupt/invalid persisted admission plan (${code}): ${res.planInvalidMessage ?? "cannot validate"}.`;
      return persistInconsistent(code, msg, true);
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

    // K166-25, K166-26, K166-27: Single shared session/route/plan/lifecycle validator!
    const binding = validateSessionAdmissionBinding({
      session: sessionRow,
      reservation: res,
      plannedRoute: res.plannedRoute,
      liveRoute,
      liveThread,
      db: input.db,
    });
    if (!binding.ok) {
      if (binding.quarantine === false) {
        // E.g. drafting session passed directly to reconcileExistingAdmission: refuse cleanly with ZERO mutation!
        return {
          kind: "inconsistent",
          code: binding.code,
          message: binding.message,
          reservation: res,
        };
      }
      return persistInconsistent(binding.code, binding.message, true);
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
        lifecycleKind: binding.lifecycleKind,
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
        reconciliationState: res.reconciliationState === "normal" ? "normal" : "resolved",
        reconciliationCode: null,
        ...(res.reconciliationState !== "normal" ? { reconciliationResolvedAt: nowIso } : {}),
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
    return {
      kind: "reconciled",
      reservation: transitioned.reservation,
      envelope,
      deliveryRevision: transitioned.reservation.eventDeliveryRevision,
    };
  }).immediate();

  if (txResult.kind !== "reconciled") {
    return txResult;
  }

  const delivered = deliverAdmissionEventEnvelope({
    store,
    eventStore: input.eventStore,
    envelope: txResult.envelope,
    expectedDeliveryRevision: txResult.deliveryRevision,
  });
  const latest = store.get(txResult.reservation.id) ?? txResult.reservation;
  return {
    kind: "reconciled",
    reservation: latest,
    eventEnvelope: txResult.envelope,
    eventDeliveryPending: delivered.kind !== "delivered" || latest.eventDeliveryPending,
  };
}
