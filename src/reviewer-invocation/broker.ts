/**
 * Canonical transport-independent ReviewerInvocationBroker
 * (K-WAKE-003, K-WAKE-004, K-WAKE-015, K-WAKE-R2-009, K-WAKE-R2-012).
 *
 * Pre-transmission crash safety:
 *   1. Refuses blind retry if a prior attempt is `uncertain` or `dispatch_boundary_crossed`.
 *   2. Persists a `reserved` ReviewerDispatchAttempt before network transmission.
 *   3. Marks `dispatch_boundary_crossed` immediately before invoking the adapter.
 *   4. Completes the attempt (`accepted | failed | uncertain`) and updates invocation
 *      state without overwriting a newer `picked_up`/`inspecting`/`settled` state.
 *   5. Non-retryable transport failures transition the invocation to `blocked_confirmation`
 *      so an outbox completion never leaves an invocation silently stranded in `pending`.
 */
import type { DatabaseHandle } from "../db/client.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type { EventStore } from "../event-log.js";
import type { ReviewerInvocationStore } from "./invocation-store.js";
import { runRecoverableWatchdogSweep } from "./recovery.js";
import type { ReviewerTransportAdapter, TransportDispatchOutcome } from "./transports.js";
import {
  deriveInvocationMode,
  type InvocationResourceKind,
  type ReviewerContextPolicy,
  type ReviewerInvocation,
  type ReviewerInvocationMode,
  type ReviewerInvocationProtocol,
  type ReviewerInvocationPurpose,
  type ReviewerTransport,
} from "./types.js";

export interface EnqueueReviewerInvocationInput {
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
  protocol?: ReviewerInvocationProtocol;
  purpose?: ReviewerInvocationPurpose;
  enrollmentId?: string;
  invocationMode?: ReviewerInvocationMode;
  transport: ReviewerTransport;
  contextPolicy: ReviewerContextPolicy;
  pickupDeadlineAt?: string;
  maxLifetimeAt?: string;
  /** Optional native CDP browser payload when delegating legacy native_cdp routes. */
  browserTurnPayload?: Record<string, unknown>;
}

export interface InvocationAdmissionService {
  enqueue(input: EnqueueReviewerInvocationInput, now?: Date): { invocation: ReviewerInvocation; created: boolean; outboxEnqueued: boolean };
}

export interface AuthorizedInvocationDispatcher {
  dispatch(invocationId: string, now?: Date, claimToken?: string): Promise<{ invocation?: ReviewerInvocation; outcome: TransportDispatchOutcome }>;
}

export interface ReviewerInvocationBroker extends InvocationAdmissionService, AuthorizedInvocationDispatcher {
  reconcileStartup(now?: Date): { safeToRetry: string[]; fencedUncertain: string[]; restoredAccepted: string[] };
  sweepWatchdogs(now?: Date): { expiredIds: string[] };
}

/** Admission-only broker composition for callers that enqueue without outbound dispatch (K-WAKE-R7-012). */
export function createInvocationAdmissionService(deps: {
  invocations: ReviewerInvocationStore;
  dispatchOutbox?: Pick<DispatchOutbox, "enqueue">;
  eventStore?: Pick<EventStore, "appendEvent">;
}): InvocationAdmissionService {
  const broker = createReviewerInvocationBroker(deps);
  return { enqueue: broker.enqueue };
}

/** Authorized outbound dispatcher composition requiring mandatory database authority (K-WAKE-R7-012). */
export function createAuthorizedInvocationDispatcher(deps: {
  db: DatabaseHandle;
  invocations: ReviewerInvocationStore;
  dispatchOutbox?: Pick<DispatchOutbox, "enqueue">;
  eventStore?: Pick<EventStore, "appendEvent">;
  transports?: Partial<Record<ReviewerTransport, ReviewerTransportAdapter>>;
}): AuthorizedInvocationDispatcher {
  const broker = createReviewerInvocationBroker(deps);
  return { dispatch: broker.dispatch };
}

export function createReviewerInvocationBroker(deps: {
  db?: DatabaseHandle;
  invocations: ReviewerInvocationStore;
  dispatchOutbox?: Pick<DispatchOutbox, "enqueue">;
  eventStore?: Pick<EventStore, "appendEvent">;
  transports?: Partial<Record<ReviewerTransport, ReviewerTransportAdapter>>;
}): ReviewerInvocationBroker {
  return {
    enqueue(input, now = new Date()) {
      const invocationMode = input.invocationMode ?? deriveInvocationMode(input.transport);
      const { invocation, created } = deps.invocations.createOrGet({
        routeId: input.routeId,
        routeEpoch: input.routeEpoch,
        handoffId: input.handoffId,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        resourceRevision: input.resourceRevision,
        workSessionId: input.workSessionId,
        workspaceSessionId: input.workspaceSessionId,
        submissionId: input.submissionId,
        reviewEpoch: input.reviewEpoch,
        packetSha256: input.packetSha256,
        inspectionManifestJson: input.inspectionManifestJson,
        inspectionManifestSha256: input.inspectionManifestSha256,
        protocol: input.protocol ?? "kontrol.review-browser-prompt.v1",
        purpose: input.purpose ?? "review_loop",
        enrollmentId: input.enrollmentId,
        invocationMode,
        transport: input.transport,
        contextPolicy: input.contextPolicy,
        pickupDeadlineAt: input.pickupDeadlineAt,
        maxLifetimeAt: input.maxLifetimeAt,
      }, now);

      let outboxEnqueued = false;
      if (!created) {
        return { invocation, created, outboxEnqueued };
      }

      if (input.transport === "native_cdp" && input.browserTurnPayload && deps.dispatchOutbox) {
        deps.dispatchOutbox.enqueue({
          eventType: "reviewer.browser_turn.ready",
          aggregateId: String(input.browserTurnPayload.messageId ?? invocation.id),
          aggregateRevision: Number(input.browserTurnPayload.revision ?? invocation.revision),
          payload: input.browserTurnPayload,
        });
        outboxEnqueued = true;
      } else if (
        (input.transport === "mcp_events" || input.transport === "https_webhook" || input.transport === "email_relay")
        && deps.dispatchOutbox
      ) {
        deps.dispatchOutbox.enqueue({
          eventType: "reviewer.invocation.ready",
          aggregateId: invocation.id,
          aggregateRevision: invocation.revision,
          payload: {
            invocationId: invocation.id,
            transport: invocation.transport,
            protocol: invocation.protocol,
            routeId: invocation.routeId,
            routeEpoch: invocation.routeEpoch,
            workspaceSessionId: invocation.workspaceSessionId,
          },
        });
        outboxEnqueued = true;
      }

      return { invocation, created, outboxEnqueued };
    },

    async dispatch(invocationId, now = new Date(), claimToken?: string) {
      const invocation = deps.invocations.get(invocationId);
      if (!invocation) {
        return { outcome: { status: "failed", retryable: false, reason: `Unknown invocation ${invocationId}` } };
      }
      if (invocation.state === "uncertain") {
        return {
          invocation,
          outcome: {
            status: "uncertain",
            code: "dispatch_uncertain",
            reason: "Invocation is fenced in uncertain state; operator reconciliation required.",
          },
        };
      }
      if (invocation.state !== "pending") {
        return { invocation, outcome: { status: "no_op_pull" } };
      }

      // K-WAKE-R2-009 & K-WAKE-R3-019: Never blindly retry if a prior dispatch attempt
      // crossed the boundary, is uncertain, or was already accepted!
      const priorAttempt = deps.invocations.getLatestDispatchAttempt(invocation.id);
      if (priorAttempt && (priorAttempt.state === "dispatch_boundary_crossed" || priorAttempt.state === "uncertain")) {
        const fenced = deps.invocations.markBlocked(
          invocation.id,
          "uncertain",
          "prior_dispatch_uncertain",
          "A previous outbound dispatch attempt crossed the send boundary with uncertain outcome; reconcile before retrying.",
          undefined,
          now,
        ) ?? invocation;
        return {
          invocation: fenced,
          outcome: {
            status: "uncertain",
            code: "prior_dispatch_uncertain",
            reason: "Previous dispatch attempt is uncertain; operator reconciliation required.",
          },
        };
      }
      if (priorAttempt && priorAttempt.state === "accepted" && invocation.transport !== "scheduled_pull" && invocation.transport !== "manual") {
        // Restore accepted projection without re-sending!
        const restored = deps.invocations.markAccepted(invocation.id, {
          transport: invocation.transport,
          attemptedAt: priorAttempt.updatedAt,
          httpStatus: priorAttempt.httpStatus,
          externalExecutionId: priorAttempt.externalExecutionId,
          externalSessionUrl: priorAttempt.externalSessionUrl,
        }, now) ?? invocation;
        return {
          invocation: restored,
          outcome: {
            status: "accepted",
            receipt: {
              transport: invocation.transport,
              attemptedAt: priorAttempt.updatedAt,
              httpStatus: priorAttempt.httpStatus,
              externalExecutionId: priorAttempt.externalExecutionId,
              externalSessionUrl: priorAttempt.externalSessionUrl,
            },
          },
        };
      }

      // K-WAKE-R3-018, R4-014, R5-014, R6-010 & R7-012: Mandatory fail-closed
      // pre-transmission dispatch authorization (zero missing-DB fallback!).
      const checkDispatchAuthority = ():
        | { ok: true; enrollmentGeneration?: number; routeEpoch?: number; transportConfigRevision?: string }
        | { ok: false; code: string; reason: string } => {
        if (!deps.db) {
          return {
            ok: false,
            code: "dispatch_authority_unavailable",
            reason: "Database authority is required before outbound invocation dispatch.",
          };
        }
        const isPushTransport = invocation.transport !== "scheduled_pull" && invocation.transport !== "manual";
        if (isPushTransport && !invocation.enrollmentId) {
          return { ok: false, code: "enrollment_missing_before_dispatch", reason: `Outbound ${invocation.transport} invocation ${invocation.id} has no assigned enrollmentId.` };
        }
        let enrollmentGeneration: number | undefined;
        let transportConfigRevision: string | undefined;
        if (invocation.enrollmentId) {
          const enrRow = deps.db.sqlite.prepare(
            "select status, generation, expires_at as expiresAt, transport, owner_principal_id as ownerPrincipalId, transport_config_id as transportConfigId from external_reviewer_enrollments where id = ? limit 1",
          ).get(invocation.enrollmentId) as {
            status?: string;
            generation?: number;
            expiresAt?: string | null;
            transport?: string;
            ownerPrincipalId?: string;
            transportConfigId?: string | null;
          } | undefined;
          if (!enrRow || enrRow.status !== "active" || (enrRow.expiresAt && now.getTime() >= Date.parse(enrRow.expiresAt))) {
            return { ok: false, code: "enrollment_inactive_before_dispatch", reason: `Enrollment "${invocation.enrollmentId}" is inactive or expired before outbound dispatch.` };
          }
          enrollmentGeneration = enrRow.generation;
          if (enrRow.transport !== invocation.transport) {
            return { ok: false, code: "enrollment_transport_mismatch", reason: `Enrollment "${invocation.enrollmentId}" transport "${enrRow.transport}" does not match invocation transport "${invocation.transport}".` };
          }
          if (invocation.transport === "https_webhook" || invocation.transport === "email_relay") {
            if (!enrRow.transportConfigId) {
              return { ok: false, code: "transport_config_missing_before_dispatch", reason: `Outbound ${invocation.transport} enrollment "${invocation.enrollmentId}" has no active transportConfigId.` };
            }
            const cfgRow = deps.db.sqlite.prepare(
              "select status, kind, owner_principal_id as ownerPrincipalId, updated_at as updatedAt from reviewer_transport_configs where id = ? limit 1",
            ).get(enrRow.transportConfigId) as { status?: string; kind?: string; ownerPrincipalId?: string; updatedAt?: string } | undefined;
            if (!cfgRow || cfgRow.status !== "active" || cfgRow.kind !== invocation.transport || cfgRow.ownerPrincipalId !== enrRow.ownerPrincipalId) {
              return { ok: false, code: "transport_config_invalid_before_dispatch", reason: `Transport config "${enrRow.transportConfigId}" is inactive, mismatched, or unauthorized.` };
            }
            transportConfigRevision = `${cfgRow.status}:${cfgRow.updatedAt ?? ""}`;
          }
        }
        // K-WAKE-R6-010: For external push transports, canonical route row MUST exist,
        // be active, match routeEpoch, and explicitly assign this enrollmentId!
        const routeRow = deps.db.sqlite.prepare(
          "select id, status, route_epoch as routeEpoch, enrollment_id as enrollmentId from review_routes where id = ? limit 1",
        ).get(invocation.routeId) as { id?: string; status?: string; routeEpoch?: number; enrollmentId?: string | null } | undefined;
        if (isPushTransport && !routeRow) {
          return { ok: false, code: "route_missing_before_dispatch", reason: `Canonical route "${invocation.routeId}" does not exist before outbound dispatch.` };
        }
        if (routeRow) {
          if (routeRow.status !== "active") {
            return { ok: false, code: "route_inactive_before_dispatch", reason: `Route "${invocation.routeId}" is ${routeRow.status} before outbound dispatch.` };
          }
          if (routeRow.routeEpoch !== invocation.routeEpoch) {
            return { ok: false, code: "route_epoch_stale_before_dispatch", reason: `Route "${invocation.routeId}" epoch ${routeRow.routeEpoch} supersedes invocation epoch ${invocation.routeEpoch}.` };
          }
          if (invocation.enrollmentId && routeRow.enrollmentId !== invocation.enrollmentId) {
            return { ok: false, code: "route_enrollment_changed_before_dispatch", reason: `Route "${invocation.routeId}" enrollment "${routeRow.enrollmentId ?? "(none)"}" does not match "${invocation.enrollmentId}".` };
          }
        }
        return {
          ok: true,
          enrollmentGeneration,
          routeEpoch: routeRow?.routeEpoch ?? invocation.routeEpoch,
          transportConfigRevision,
        };
      };

      const preAuth = checkDispatchAuthority();
      if (!preAuth.ok) {
        const blocked = deps.invocations.markBlocked(
          invocation.id,
          "blocked_auth",
          preAuth.code,
          preAuth.reason,
          undefined,
          now,
        ) ?? invocation;
        return {
          invocation: blocked,
          outcome: { status: "blocked_auth", code: preAuth.code, reason: preAuth.reason },
        };
      }

      const adapter = deps.transports?.[invocation.transport];
      if (!adapter) {
        const blocked = deps.invocations.markBlocked(
          invocation.id,
          "blocked_confirmation",
          "transport_adapter_unregistered",
          `No transport adapter is registered for "${invocation.transport}".`,
          undefined,
          now,
        ) ?? invocation;
        return {
          invocation: blocked,
          outcome: { status: "failed", retryable: false, reason: `No transport adapter registered for ${invocation.transport}` },
        };
      }

      // Stage 1: Reserve durable dispatch attempt BEFORE crossing the network boundary,
      // binding exact authority generations (K-WAKE-R7-012).
      const attempt = deps.invocations.reserveDispatchAttempt({
        invocationId: invocation.id,
        transport: invocation.transport,
        claimToken,
        enrollmentGeneration: preAuth.enrollmentGeneration,
        routeEpoch: preAuth.routeEpoch,
        transportConfigRevision: preAuth.transportConfigRevision,
        now,
      });

      // K-WAKE-R7-012: Revalidate authority immediately before crossing the send boundary!
      const boundaryAuth = checkDispatchAuthority();
      if (!boundaryAuth.ok) {
        deps.invocations.completeDispatchAttempt(attempt.id, "failed", {
          errorCode: boundaryAuth.code,
          errorReason: boundaryAuth.reason,
        }, now);
        const blocked = deps.invocations.markBlocked(
          invocation.id,
          "blocked_auth",
          boundaryAuth.code,
          boundaryAuth.reason,
          undefined,
          now,
        ) ?? invocation;
        return {
          invocation: blocked,
          outcome: { status: "blocked_auth", code: boundaryAuth.code, reason: boundaryAuth.reason },
        };
      }

      // Stage 2: Mark boundary crossed immediately prior to outbound call AND verify transition succeeded (K-WAKE-R3-019).
      if (invocation.transport !== "scheduled_pull" && invocation.transport !== "manual") {
        const crossed = deps.invocations.markDispatchBoundaryCrossed(attempt.id, now);
        if (!crossed) {
          return {
            invocation,
            outcome: { status: "failed", retryable: true, reason: "Failed to persist dispatch_boundary_crossed before network transmission." },
          };
        }
      }

      let outcome: TransportDispatchOutcome;
      try {
        outcome = await adapter.dispatch(invocation, {
          attemptId: attempt.id,
          attemptNumber: attempt.attemptNumber,
          dispatchIdempotencyKey: attempt.dispatchIdempotencyKey,
        });
      } catch (error) {
        const reason = `Uncaught transport adapter error after send boundary: ${error instanceof Error ? error.message : String(error)}`;
        const live = deps.invocations.get(invocation.id);
        deps.invocations.completeDispatchAttempt(attempt.id, "uncertain", {
          errorCode: "adapter_threw_after_boundary",
          errorReason: reason,
        }, now);
        // K-WAKE-R3-020: Never overwrite an active authenticated reviewer claim (`picked_up`/`inspecting`/`settled`)!
        const fenced = live && ["picked_up", "inspecting", "settled"].includes(live.state)
          ? live
          : (deps.invocations.markBlocked(invocation.id, "uncertain", "adapter_threw_after_boundary", reason, undefined, now) ?? invocation);
        return {
          invocation: fenced,
          outcome: { status: "uncertain", code: "adapter_threw_after_boundary", reason },
        };
      }

      // K-WAKE-R3-019 & K-WAKE-R3-020: Commit attempt completion + invocation projection
      // atomically in ONE transaction, and NEVER let late transport errors override
      // a newer authenticated reviewer claim!
      const commitProjection = (): ReviewerInvocation => {
        const live = deps.invocations.get(invocation.id);
        const alreadyPickedUpOrSettled = Boolean(live && ["picked_up", "inspecting", "settled"].includes(live.state));

        if (outcome.status === "no_op_pull") {
          deps.invocations.completeDispatchAttempt(attempt.id, "accepted", {}, now);
          return live ?? invocation;
        }
        if (outcome.status === "dispatched") {
          deps.invocations.completeDispatchAttempt(attempt.id, "accepted", {
            httpStatus: outcome.receipt.httpStatus,
            externalExecutionId: outcome.receipt.externalExecutionId,
            externalSessionUrl: outcome.receipt.externalSessionUrl,
          }, now);
          return deps.invocations.markDispatched(invocation.id, outcome.receipt, now) ?? deps.invocations.get(invocation.id) ?? invocation;
        }
        if (outcome.status === "accepted") {
          deps.invocations.completeDispatchAttempt(attempt.id, "accepted", {
            httpStatus: outcome.receipt.httpStatus,
            externalExecutionId: outcome.receipt.externalExecutionId,
            externalSessionUrl: outcome.receipt.externalSessionUrl,
          }, now);
          return deps.invocations.markAccepted(invocation.id, outcome.receipt, now) ?? deps.invocations.get(invocation.id) ?? invocation;
        }
        if (outcome.status === "blocked_quota" || outcome.status === "blocked_auth" || outcome.status === "uncertain") {
          deps.invocations.completeDispatchAttempt(
            attempt.id,
            outcome.status === "uncertain" ? "uncertain" : "failed",
            {
              httpStatus: outcome.receipt?.httpStatus,
              errorCode: outcome.code,
              errorReason: outcome.reason,
            },
            now,
          );
          if (alreadyPickedUpOrSettled && live) return live;
          return deps.invocations.markBlocked(invocation.id, outcome.status, outcome.code, outcome.reason, outcome.receipt, now) ?? invocation;
        }
        if (outcome.status === "failed") {
          deps.invocations.completeDispatchAttempt(attempt.id, "failed", {
            errorCode: outcome.retryable ? "dispatch_failed_retryable" : "dispatch_failed_nonretryable",
            errorReason: outcome.reason,
          }, now);
          if (!outcome.retryable && !alreadyPickedUpOrSettled) {
            return deps.invocations.markBlocked(
              invocation.id,
              "blocked_confirmation",
              "dispatch_failed_nonretryable",
              outcome.reason,
              undefined,
              now,
            ) ?? invocation;
          }
        }
        return live ?? invocation;
      };

      const updated = deps.db ? deps.db.sqlite.transaction(commitProjection)() : commitProjection();
      return { invocation: updated, outcome };
    },

    reconcileStartup(now = new Date()) {
      return deps.invocations.reconcileInterruptedDispatchAttempts(now);
    },

    sweepWatchdogs(now = new Date()) {
      if (deps.db) {
        const res = runRecoverableWatchdogSweep({
          db: deps.db,
          outbox: deps.dispatchOutbox,
          eventStore: deps.eventStore,
          now,
        });
        return { expiredIds: res.expiredIds };
      }
      return deps.invocations.sweepExpiredWatchdogs(now);
    },
  };
}
