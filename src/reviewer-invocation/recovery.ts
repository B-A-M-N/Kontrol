/**
 * Recoverable Watchdog Policy & Operator-Visible Invocation Recovery (K-WAKE-R2-015, K-WAKE-R2-017).
 *
 * Replaces blind `expired` transitions with explicit, recoverable policy decisions:
 * - Expired active claim (`picked_up`/`inspecting` past `claimLeaseExpiresAt`):
 *   atomically releases BOTH the invocation claim and the underlying canonical
 *   handoff claim, increments `claimGeneration` to fence the stale reviewer, and
 *   either returns the invocation to `pending` (for bounded retry) or escalates
 *   to `blocked_confirmation` when the recovery budget or max lifetime is exhausted.
 * - Expired pickup deadline (`pending`/`dispatched`/`accepted` past `pickupDeadlineAt`):
 *   preserves `uncertain` attempts for operator reconciliation; otherwise schedules
 *   bounded retry or escalates to operator (`blocked_confirmation`).
 * - Never counts expiry as review completion or silently parks a worker forever.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseHandle } from "../db/client.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type { EventStore } from "../event-log.js";
import { authorizeInvocationGovernance } from "./authority.js";
import {
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
  type RecipientDispatchState,
} from "./event-subscriptions.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import {
  eventTypeForProtocol,
  WATCHDOG_DEFAULTS,
  type ReviewerInvocation,
} from "./types.js";

export interface WatchdogRecoveryDecision {
  invocationId: string;
  action: "released_claim_for_retry" | "requeued_pickup_retry" | "fenced_uncertain" | "escalated_to_operator";
  reason: string;
}

export interface InvocationOperatorProjection {
  invocationId: string;
  workSessionId: string;
  workspaceSessionId: string;
  routeId: string;
  routeEpoch: number;
  protocol: string;
  resourceKind: string;
  resourceId?: string;
  assignedEnrollmentId?: string;
  invocationMode: string;
  transport: string;
  state: string;
  pickupStatus: "unclaimed" | "claimed" | "inspecting" | "settled" | "blocked" | "terminal";
  claimGeneration: number;
  claimedByPrincipalId?: string;
  claimedByEnrollmentId?: string;
  nextDeadlineAt?: string;
  recoveryAttempts: number;
  deliveryAttempt?: {
    attemptNumber: number;
    state: string;
    httpStatus?: number;
    externalExecutionId?: string;
    errorCode?: string;
  };
  inspectionCount: number;
  hasProtectedOmission: boolean;
  settled: boolean;
  blockerCode?: string;
  blockerReason?: string;
  availableRecoveryActions: string[];
}

const MAX_RECOVERY_ATTEMPTS = 3;

export function runRecoverableWatchdogSweep(deps: {
  db: DatabaseHandle;
  outbox?: Pick<DispatchOutbox, "enqueue">;
  eventStore?: Pick<EventStore, "appendEvent">;
  now?: Date;
}): { decisions: WatchdogRecoveryDecision[]; expiredIds: string[] } {
  const now = deps.now ?? new Date();
  const nowIso = now.toISOString();
  const invocations = new ReviewerInvocationStore(deps.db);
  const decisions: WatchdogRecoveryDecision[] = [];
  const expiredIds: string[] = [];

  // 1. Expired active claims (picked_up / inspecting past claim_lease_expires_at)
  const expiredClaims = deps.db.sqlite.prepare(`
    select id from reviewer_invocations
     where state in ('picked_up', 'inspecting')
       and claim_lease_expires_at is not null
       and claim_lease_expires_at <= ?
  `).all(nowIso) as Array<{ id: string }>;

  for (const row of expiredClaims) {
    deps.db.sqlite.transaction(() => {
      const inv = invocations.get(row.id);
      if (!inv || (inv.state !== "picked_up" && inv.state !== "inspecting")) return;
      const withinLifetime = !inv.maxLifetimeAt || Date.parse(inv.maxLifetimeAt) > now.getTime();
      const canRetry = withinLifetime && inv.recoveryAttempts < MAX_RECOVERY_ATTEMPTS;

      // Always release canonical handoff claim held by this enrollment so a new reviewer can claim it.
      if (inv.handoffId && inv.claimedByEnrollmentId) {
        deps.db.sqlite.prepare(`
          update review_handoffs
             set status = 'ready',
                 claimed_by_principal_id = null,
                 claimed_by_owner_context_id = null,
                 claimed_at = null,
                 claim_expires_at = null,
                 revision = revision + 1
           where id = ?
             and status = 'claimed'
             and claimed_by_owner_context_id = ?
        `).run(inv.handoffId, `enrollment:${inv.claimedByEnrollmentId}`);
      }

      // K-WAKE-R4-017: Distinguish scheduled-pull claim expiry (safe to release
      // for next scheduled pickup) from hosted/push-triggered claim expiry (do NOT
      // blindly launch a duplicate provider execution — fence settlement authority
      // and require reconciliation).
      const isHostedPushTransport =
        inv.transport === "mcp_events"
        || inv.transport === "https_webhook"
        || inv.transport === "email_relay";

      if (isHostedPushTransport) {
        deps.db.sqlite.prepare(`
          update reviewer_invocations
             set state = 'uncertain',
                 claimed_by_principal_id = null,
                 claimed_by_enrollment_id = null,
                 claimed_enrollment_generation = null,
                 claim_lease_expires_at = null,
                 claim_fencing_token = null,
                 claim_generation = claim_generation + 1,
                 blocker_code = 'hosted_claim_expired_reconciliation_required',
                 blocker_reason = 'Hosted reviewer claim lease expired without settlement; settlement authority fenced and operator reconciliation required before any replacement trigger.',
                 revision = revision + 1,
                 updated_at = ?
           where id = ? and revision = ?
        `).run(nowIso, inv.id, inv.revision);
        decisions.push({
          invocationId: inv.id,
          action: "fenced_uncertain",
          reason: "Hosted reviewer claim lease expired; fenced settlement authority without blindly launching a duplicate execution.",
        });
      } else if (canRetry) {
        const nextPickupDeadline = new Date(
          now.getTime() + WATCHDOG_DEFAULTS.scheduledPickupDeadlineMs,
        ).toISOString();
        deps.db.sqlite.prepare(`
          update reviewer_invocations
             set state = 'pending',
                 claimed_by_principal_id = null,
                 claimed_by_enrollment_id = null,
                 claimed_enrollment_generation = null,
                 claim_lease_expires_at = null,
                 claim_fencing_token = null,
                 claim_generation = claim_generation + 1,
                 recovery_attempts = recovery_attempts + 1,
                 pickup_deadline_at = ?,
                 blocker_code = null,
                 blocker_reason = null,
                 revision = revision + 1,
                 updated_at = ?
           where id = ? and revision = ?
        `).run(nextPickupDeadline, nowIso, inv.id, inv.revision);

        decisions.push({
          invocationId: inv.id,
          action: "released_claim_for_retry",
          reason: "Scheduled reviewer claim lease expired without settlement; released claim and requeued for pickup.",
        });
      } else {
        deps.db.sqlite.prepare(`
          update reviewer_invocations
             set state = 'blocked_confirmation',
                 claimed_by_principal_id = null,
                 claimed_by_enrollment_id = null,
                 claimed_enrollment_generation = null,
                 claim_lease_expires_at = null,
                 claim_fencing_token = null,
                 claim_generation = claim_generation + 1,
                 blocker_code = 'claim_recovery_budget_exhausted',
                 blocker_reason = 'Claim lease expired and recovery budget or invocation lifetime is exhausted; operator intervention required.',
                 revision = revision + 1,
                 updated_at = ?
           where id = ? and revision = ?
        `).run(nowIso, inv.id, inv.revision);
        expiredIds.push(inv.id);
        decisions.push({
          invocationId: inv.id,
          action: "escalated_to_operator",
          reason: "Claim lease expired and recovery budget exhausted; escalated to operator.",
        });
      }
    })();
  }

  // 2. Expired unclaimed pickup deadlines
  const expiredPickups = deps.db.sqlite.prepare(`
    select id from reviewer_invocations
     where state in ('pending', 'dispatched', 'accepted')
       and pickup_deadline_at is not null
       and pickup_deadline_at <= ?
  `).all(nowIso) as Array<{ id: string }>;

  for (const row of expiredPickups) {
    deps.db.sqlite.transaction(() => {
      const inv = invocations.get(row.id);
      if (!inv || !["pending", "dispatched", "accepted"].includes(inv.state)) return;

      const latestAttempt = invocations.getLatestDispatchAttempt(inv.id);
      const isPushAcceptedUnobserved =
        inv.invocationMode === "event_push"
        && (inv.state === "accepted" || inv.state === "dispatched" || latestAttempt?.state === "accepted");
      if (
        isPushAcceptedUnobserved
        || (latestAttempt && (latestAttempt.state === "uncertain" || latestAttempt.state === "dispatch_boundary_crossed"))
      ) {
        // K-WAKE-R3-021: Provider accepted trigger (or crossed boundary) without MCP pickup
        // does NOT prove non-execution; fence as uncertain instead of launching duplicate hosted runs!
        deps.db.sqlite.prepare(`
          update reviewer_invocations
             set state = 'uncertain',
                 blocker_code = 'pickup_timeout_with_external_dispatch',
                 blocker_reason = 'Pickup deadline exceeded after external trigger was dispatched/accepted; reconcile external execution before retrying.',
                 revision = revision + 1,
                 updated_at = ?
           where id = ? and revision = ?
        `).run(nowIso, inv.id, inv.revision);
        decisions.push({
          invocationId: inv.id,
          action: "fenced_uncertain",
          reason: "External trigger was accepted/ambiguous without observed MCP pickup; fenced for operator reconciliation.",
        });
        return;
      }

      const withinLifetime = !inv.maxLifetimeAt || Date.parse(inv.maxLifetimeAt) > now.getTime();
      const canRetry = withinLifetime && inv.recoveryAttempts < MAX_RECOVERY_ATTEMPTS;

      if (canRetry) {
        const nextPickupDeadline = new Date(
          now.getTime() + (inv.invocationMode === "scheduled_pull"
            ? WATCHDOG_DEFAULTS.scheduledPickupDeadlineMs
            : WATCHDOG_DEFAULTS.eventPickupDeadlineMs),
        ).toISOString();
        deps.db.sqlite.prepare(`
          update reviewer_invocations
             set state = 'pending',
                 recovery_attempts = recovery_attempts + 1,
                 pickup_deadline_at = ?,
                 revision = revision + 1,
                 updated_at = ?
           where id = ? and revision = ?
        `).run(nextPickupDeadline, nowIso, inv.id, inv.revision);

        if ((inv.transport === "mcp_events" || inv.transport === "https_webhook" || inv.transport === "email_relay") && deps.outbox) {
          deps.outbox.enqueue({
            eventType: "reviewer.invocation.ready",
            aggregateId: inv.id,
            aggregateRevision: inv.revision + 1,
            payload: {
              invocationId: inv.id,
              transport: inv.transport,
              protocol: inv.protocol,
              routeId: inv.routeId,
              routeEpoch: inv.routeEpoch,
              workspaceSessionId: inv.workspaceSessionId,
              recoveryAttempt: inv.recoveryAttempts + 1,
            },
          });
        }
        decisions.push({
          invocationId: inv.id,
          action: "requeued_pickup_retry",
          reason: "Pickup deadline exceeded without ambiguous dispatch; scheduled bounded retry.",
        });
      } else {
        deps.db.sqlite.prepare(`
          update reviewer_invocations
             set state = 'blocked_confirmation',
                 blocker_code = 'pickup_deadline_exceeded',
                 blocker_reason = 'External reviewer did not pick up invocation within configured deadline and retry budget; operator intervention or fallback required.',
                 revision = revision + 1,
                 updated_at = ?
           where id = ? and revision = ?
        `).run(nowIso, inv.id, inv.revision);
        expiredIds.push(inv.id);
        decisions.push({
          invocationId: inv.id,
          action: "escalated_to_operator",
          reason: "Pickup deadline exceeded and retry budget exhausted; escalated to operator.",
        });
      }
    })();
  }

  for (const decision of decisions) {
    deps.eventStore?.appendEvent({
      type: "reviewer.invocation.watchdog_recovery",
      sessionId: "system",
      payload: decision as unknown as Record<string, unknown>,
    });
  }

  return { decisions, expiredIds };
}

export function reconcileInvocationForOperator(deps: {
  db: DatabaseHandle;
  outbox?: Pick<DispatchOutbox, "enqueue">;
  eventStore?: Pick<EventStore, "appendEvent">;
  invocationId: string;
  operatorPrincipalId: string;
  globalRecoveryCapability?: boolean;
  action: "requeue" | "cancel" | "confirm_absent_and_retry";
  note?: string;
  now?: Date;
}): { ok: true; invocation: ReviewerInvocation } | { ok: false; code: string; message: string } {
  const now = deps.now ?? new Date();
  const nowIso = now.toISOString();
  const invocations = new ReviewerInvocationStore(deps.db);
  const inv = invocations.get(deps.invocationId);
  if (!inv) {
    return { ok: false, code: "invocation_not_found", message: `Unknown invocation: ${deps.invocationId}` };
  }
  // K-WAKE-R3-026: Resource-scoped operator governance check.
  const gov = authorizeInvocationGovernance({
    db: deps.db,
    operatorPrincipalId: deps.operatorPrincipalId,
    globalRecoveryCapability: deps.globalRecoveryCapability,
    invocation: inv,
  });
  if (!gov.allowed) {
    return { ok: false, code: gov.code, message: gov.message };
  }
  if (inv.state === "settled" || inv.state === "cancelled" || inv.state === "superseded") {
    return { ok: false, code: "invocation_terminal", message: `Invocation ${inv.id} is already terminal (${inv.state}).` };
  }
  if (inv.state === "uncertain" && deps.action === "requeue") {
    return {
      ok: false,
      code: "uncertain_requires_absence_confirmation",
      message: "Uncertain invocations require action='confirm_absent_and_retry' after confirming no external execution is running.",
    };
  }

  const updated = deps.db.sqlite.transaction(() => {
    if (deps.action === "cancel") {
      deps.db.sqlite.prepare(`
        update reviewer_invocations
           set state = 'cancelled',
               claimed_by_principal_id = null,
               claimed_by_enrollment_id = null,
               claimed_enrollment_generation = null,
               claim_lease_expires_at = null,
               claim_fencing_token = null,
               blocker_code = 'operator_cancelled',
               blocker_reason = ?,
               revision = revision + 1,
               updated_at = ?
         where id = ? and revision = ?
      `).run(deps.note ?? `Cancelled by ${deps.operatorPrincipalId}`, nowIso, inv.id, inv.revision);
      // K-WAKE-R3-027: Release any canonical handoff claim held by this cancelled invocation.
      if (inv.handoffId && inv.claimedByEnrollmentId) {
        deps.db.sqlite.prepare(`
          update review_handoffs
             set status = 'ready',
                 claimed_by_principal_id = null,
                 claimed_by_owner_context_id = null,
                 claimed_at = null,
                 claim_expires_at = null,
                 revision = revision + 1
           where id = ? and status = 'claimed' and claimed_by_owner_context_id = ?
        `).run(inv.handoffId, `enrollment:${inv.claimedByEnrollmentId}`);
      }
      return invocations.get(inv.id)!;
    }

    const nextPickupDeadline = new Date(
      now.getTime() + (inv.invocationMode === "scheduled_pull"
        ? WATCHDOG_DEFAULTS.scheduledPickupDeadlineMs
        : WATCHDOG_DEFAULTS.eventPickupDeadlineMs),
    ).toISOString();
    deps.db.sqlite.prepare(`
      update reviewer_invocations
         set state = 'pending',
             claimed_by_principal_id = null,
             claimed_by_enrollment_id = null,
             claimed_enrollment_generation = null,
             claim_lease_expires_at = null,
             claim_fencing_token = null,
             claim_generation = claim_generation + 1,
             pickup_deadline_at = ?,
             blocker_code = null,
             blocker_reason = null,
             revision = revision + 1,
             updated_at = ?
       where id = ? and revision = ?
    `).run(nextPickupDeadline, nowIso, inv.id, inv.revision);

    // K20-OBS-2.7: Durably resolve the exact prior unresolved dispatch attempt
    // when confirming absence so the broker's prior-attempt fence does not
    // immediately bounce the reconciled invocation back to `uncertain`.
    if (deps.action === "confirm_absent_and_retry") {
      deps.db.sqlite.prepare(`
        update reviewer_dispatch_attempts
           set reconciled_at = ?,
               reconciled_by = ?,
               reconciliation_action = 'confirm_absent_and_retry',
               reconciliation_note = ?,
               updated_at = ?
         where invocation_id = ?
           and state in ('uncertain', 'dispatch_boundary_crossed')
           and reconciled_at is null
      `).run(
        nowIso,
        deps.operatorPrincipalId,
        deps.note ?? "Operator confirmed absence of prior external execution.",
        nowIso,
        inv.id,
      );
    }

    if (inv.handoffId && inv.claimedByEnrollmentId) {
      deps.db.sqlite.prepare(`
        update review_handoffs
           set status = 'ready',
               claimed_by_principal_id = null,
               claimed_by_owner_context_id = null,
               claimed_at = null,
               claim_expires_at = null,
               revision = revision + 1
         where id = ? and status = 'claimed' and claimed_by_owner_context_id = ?
      `).run(inv.handoffId, `enrollment:${inv.claimedByEnrollmentId}`);
    }

    if ((inv.transport === "mcp_events" || inv.transport === "https_webhook" || inv.transport === "email_relay") && deps.outbox) {
      deps.outbox.enqueue({
        eventType: "reviewer.invocation.ready",
        aggregateId: inv.id,
        aggregateRevision: inv.revision + 1,
        payload: {
          invocationId: inv.id,
          transport: inv.transport,
          protocol: inv.protocol,
          routeId: inv.routeId,
          routeEpoch: inv.routeEpoch,
          workspaceSessionId: inv.workspaceSessionId,
          operatorReconciledBy: deps.operatorPrincipalId,
        },
      });
    }
    return invocations.get(inv.id)!;
  })();

  deps.eventStore?.appendEvent({
    type: "reviewer.invocation.operator_reconciled",
    sessionId: inv.workSessionId,
    payload: {
      invocationId: inv.id,
      operatorPrincipalId: deps.operatorPrincipalId,
      action: deps.action,
      note: deps.note,
      nextState: updated.state,
    },
  });

  return { ok: true, invocation: updated };
}

export type RecipientRecoveryAction =
  | "confirm_delivery"
  | "confirm_not_delivered"
  | "retry_verified_absent"
  | "retire_subscription";

const VALID_RECIPIENT_RECOVERY_ACTIONS = new Set<RecipientRecoveryAction>([
  "confirm_delivery",
  "confirm_not_delivered",
  "retry_verified_absent",
  "retire_subscription",
]);

/**
 * K20-OBS-2.7 / R21-005 / R21-006 / R21-007: Narrow, recipient-specific
 * reconciliation for MCP Events.
 *
 * Security & correctness invariants:
 * - Validates `action` against the explicit allowlist inside the canonical function.
 * - Independently authorizes BOTH the target subscription and any referenced
 *   invocation (including for `retire_subscription`).
 * - Requires an existing delivery row (`requireExisting: true`) and exact
 *   revision CAS (`expectation: { kind: "existing", revision }`) — reconciliation
 *   NEVER creates delivery evidence for an unobserved event.
 * - `confirm_delivery` records `deliveryEvidenceClass` (`receiver_acknowledged`
 *   vs `operator_reconciled`) and never manufactures a transport `acceptedAt`.
 * - `retry_verified_absent` ONLY transitions the exact recipient delivery row and
 *   enqueues `reviewer.event_recipient.retry` — it NEVER clears unrelated
 *   `reviewer_dispatch_attempts` rows!
 * - Retiring a subscription preserves all historical delivery uncertainty rows.
 */
export function reconcileEventRecipient(deps: {
  db: DatabaseHandle;
  stateDir?: string;
  outbox?: Pick<DispatchOutbox, "enqueue">;
  eventStore?: Pick<EventStore, "appendEvent">;
  invocationId?: string;
  subscriptionId: string;
  eventId?: string;
  deliveryId?: string;
  expectedRevision?: number;
  expectedSubscriptionRevision?: number;
  actorPrincipalId: string;
  actorKind: "operator" | "reviewer_installation";
  connectorIdentity?: string;
  enrollmentId?: string;
  globalRecoveryCapability?: boolean;
  action: RecipientRecoveryAction;
  receiverObservedAt?: string;
  note?: string;
  now?: Date;
}):
  | {
      ok: true;
      action: RecipientRecoveryAction;
      subscriptionId: string;
      delivery?: RecipientDispatchState;
      subscriptionRetired?: boolean;
      requeued?: boolean;
    }
  | {
      ok: false;
      code: string;
      message: string;
      currentProjection?: Record<string, unknown>;
    } {
  if (!VALID_RECIPIENT_RECOVERY_ACTIONS.has(deps.action)) {
    return {
      ok: false,
      code: "invalid_reconciliation_action",
      message: `Unsupported recipient reconciliation action: ${String(deps.action)}`,
    };
  }
  const now = deps.now ?? new Date();
  const nowIso = now.toISOString();
  const enrollments = new ExternalReviewerEnrollmentStore(deps.db);
  const secrets = new SubscriptionSecretStore(deps.stateDir);
  const subscriptions = new ReviewerEventSubscriptionStore(deps.db, enrollments, secrets);
  const invocations = new ReviewerInvocationStore(deps.db);

  const sub = subscriptions.getSubscription(deps.subscriptionId);
  if (!sub) {
    return { ok: false, code: "subscription_not_found", message: `Unknown subscription: ${deps.subscriptionId}` };
  }

  const inv = deps.invocationId ? invocations.get(deps.invocationId) : undefined;
  if (deps.action !== "retire_subscription") {
    if (!deps.invocationId || !inv) {
      return { ok: false, code: "invocation_not_found", message: `Unknown invocation: ${deps.invocationId ?? "(missing)"}` };
    }
  } else if (deps.invocationId && !inv) {
    return { ok: false, code: "invocation_not_found", message: `Unknown invocation: ${deps.invocationId}` };
  }

  // R21-007: Authorize BOTH the target subscription and any referenced invocation independently.
  const subEnrollment = enrollments.get(sub.enrollmentId);
  if (deps.actorKind === "reviewer_installation") {
    if (
      sub.principalId !== deps.actorPrincipalId.trim()
      || !deps.connectorIdentity?.trim()
      || sub.connectorIdentity !== deps.connectorIdentity.trim()
      || !deps.enrollmentId?.trim()
      || sub.enrollmentId !== deps.enrollmentId.trim()
    ) {
      return {
        ok: false,
        code: "forbidden_subscription_owner",
        message: "Forbidden: reviewer installation may only reconcile its own subscription.",
      };
    }
    if (deps.action === "retry_verified_absent") {
      return {
        ok: false,
        code: "operator_authority_required",
        message: "Action 'retry_verified_absent' requires operator governance authority.",
      };
    }
    if (inv && inv.enrollmentId && inv.enrollmentId !== sub.enrollmentId) {
      return {
        ok: false,
        code: "forbidden_invocation_scope",
        message: "Forbidden: invocation does not belong to this subscription's enrollment.",
      };
    }
  } else {
    // Operator MUST own the subscription's enrollment (or hold global recovery capability)...
    if (!subEnrollment || (subEnrollment.ownerPrincipalId !== deps.actorPrincipalId && !deps.globalRecoveryCapability)) {
      return {
        ok: false,
        code: "forbidden_operator_governance",
        message: "Forbidden: operator does not own the enrollment for this subscription.",
      };
    }
    // ...AND when an invocation is referenced, MUST also have governance authority over it.
    if (inv) {
      const gov = authorizeInvocationGovernance({
        db: deps.db,
        operatorPrincipalId: deps.actorPrincipalId,
        globalRecoveryCapability: deps.globalRecoveryCapability,
        invocation: inv,
      });
      if (!gov.allowed) {
        return { ok: false, code: gov.code, message: gov.message };
      }
    }
  }

  if (deps.action === "retire_subscription") {
    // R22-007: Require exact caller-observed subscription revision for retirement!
    if (typeof deps.expectedSubscriptionRevision !== "number" || !Number.isInteger(deps.expectedSubscriptionRevision)) {
      return {
        ok: false,
        code: "subscription_revision_required",
        message: "Action 'retire_subscription' requires exact caller-observed expectedSubscriptionRevision.",
        currentProjection: {
          subscriptionId: sub.id,
          status: sub.status,
          revision: sub.revision,
          callbackGeneration: sub.callbackGeneration,
          health: sub.health.health,
        },
      };
    }
    if (sub.revision !== deps.expectedSubscriptionRevision) {
      return {
        ok: false,
        code: "subscription_state_conflict",
        message: `Expected subscription revision ${deps.expectedSubscriptionRevision}, but current revision is ${sub.revision}.`,
        currentProjection: {
          subscriptionId: sub.id,
          status: sub.status,
          revision: sub.revision,
          callbackGeneration: sub.callbackGeneration,
          health: sub.health.health,
        },
      };
    }
    // Retiring a subscription NEVER erases historical uncertainty in reviewer_event_deliveries!
    const unsub = subscriptions.unsubscribe({
      subscriptionId: sub.id,
      principalId: sub.principalId,
      connectorIdentity: sub.connectorIdentity,
      enrollmentId: sub.enrollmentId,
      now,
    });
    if (!unsub.ok) {
      return { ok: false, code: "retire_subscription_failed", message: unsub.error };
    }
    deps.eventStore?.appendEvent({
      type: "reviewer.event_recipient.reconciled",
      sessionId: inv?.workSessionId ?? "system",
      payload: {
        subscriptionId: sub.id,
        invocationId: inv?.id,
        expectedSubscriptionRevision: deps.expectedSubscriptionRevision,
        actorPrincipalId: deps.actorPrincipalId,
        actorKind: deps.actorKind,
        action: deps.action,
        note: deps.note,
      },
    });
    return {
      ok: true,
      action: deps.action,
      subscriptionId: sub.id,
      subscriptionRetired: true,
    };
  }

  const targetInv = inv!;
  // R21-006: Delivery reconciliation applies strictly to MCP Events invocations.
  if (targetInv.transport !== "mcp_events") {
    return {
      ok: false,
      code: "invalid_transport_for_recipient_reconciliation",
      message: `Invocation ${targetInv.id} uses transport "${targetInv.transport}", not "mcp_events".`,
    };
  }

  const eventType = eventTypeForProtocol(targetInv.protocol);
  const canonicalEventId = `evt_${targetInv.id}_e${targetInv.routeEpoch}`;
  const eventId = deps.eventId?.trim() || canonicalEventId;
  if (eventId !== canonicalEventId) {
    return {
      ok: false,
      code: "event_id_mismatch",
      message: `Provided eventId "${eventId}" does not match canonical invocation eventId "${canonicalEventId}".`,
    };
  }

  // Validate active route & epoch, enrollment generation, and subscription scope.
  const routeRow = deps.db.sqlite.prepare(
    "select status, route_epoch as routeEpoch, enrollment_id as enrollmentId from review_routes where id = ? limit 1",
  ).get(targetInv.routeId) as { status?: string; routeEpoch?: number; enrollmentId?: string | null } | undefined;
  if (
    !routeRow
    || routeRow.status !== "active"
    || routeRow.routeEpoch !== targetInv.routeEpoch
    || (targetInv.enrollmentId && routeRow.enrollmentId !== targetInv.enrollmentId)
  ) {
    return {
      ok: false,
      code: "route_epoch_mismatch",
      message: `Invocation route ${targetInv.routeId} (epoch ${targetInv.routeEpoch}) is no longer active or epoch-matched.`,
    };
  }
  if (!subEnrollment || subEnrollment.generation !== sub.enrollmentGeneration) {
    return {
      ok: false,
      code: "enrollment_generation_mismatch",
      message: "Subscription enrollment generation does not match current enrollment.",
    };
  }
  if (sub.eventType !== eventType) {
    return {
      ok: false,
      code: "subscription_event_type_mismatch",
      message: `Subscription eventType "${sub.eventType}" does not match invocation eventType "${eventType}".`,
    };
  }
  if (sub.filter.routeIds?.length && !sub.filter.routeIds.includes(targetInv.routeId)) {
    return {
      ok: false,
      code: "subscription_filter_mismatch",
      message: `Subscription filter routeIds does not include route "${targetInv.routeId}".`,
    };
  }
  if (sub.filter.workspaceIds?.length && !sub.filter.workspaceIds.includes(targetInv.workspaceSessionId)) {
    return {
      ok: false,
      code: "subscription_filter_mismatch",
      message: `Subscription filter workspaceIds does not include workspace "${targetInv.workspaceSessionId}".`,
    };
  }

  // R21-005 & R22-007: Require an EXISTING delivery record AND mandatory exact
  // caller-observed `deliveryId` and `expectedRevision` so stale callers cannot
  // silently operate on a newer record they did not inspect!
  const currentDelivery = subscriptions.getRecipientDispatchState(targetInv.id, sub.id, eventId);
  if (!currentDelivery) {
    return {
      ok: false,
      code: "recipient_delivery_not_found",
      message: `No recorded recipient delivery exists for invocation ${targetInv.id}, subscription ${sub.id}, event ${eventId}.`,
    };
  }
  const safeDeliveryProjection = {
    deliveryId: currentDelivery.deliveryId,
    invocationId: targetInv.id,
    subscriptionId: sub.id,
    eventId,
    state: currentDelivery.state,
    revision: currentDelivery.revision,
    callbackGeneration: currentDelivery.callbackGeneration,
    attemptCount: currentDelivery.attemptCount,
    ...(currentDelivery.lastErrorCode ? { lastErrorCode: currentDelivery.lastErrorCode } : {}),
    ...(currentDelivery.reconciledAt ? { reconciledAt: currentDelivery.reconciledAt } : {}),
  };
  if (!deps.deliveryId?.trim()) {
    return {
      ok: false,
      code: "delivery_identity_required",
      message: `Action '${deps.action}' requires exact caller-observed deliveryId.`,
      currentProjection: safeDeliveryProjection,
    };
  }
  if (currentDelivery.deliveryId !== deps.deliveryId.trim()) {
    return {
      ok: false,
      code: "delivery_id_mismatch",
      message: `Provided deliveryId "${deps.deliveryId}" does not match recorded delivery "${currentDelivery.deliveryId}".`,
      currentProjection: safeDeliveryProjection,
    };
  }
  if (typeof deps.expectedRevision !== "number" || !Number.isInteger(deps.expectedRevision)) {
    return {
      ok: false,
      code: "expected_revision_required",
      message: `Action '${deps.action}' requires exact caller-observed expectedRevision.`,
      currentProjection: safeDeliveryProjection,
    };
  }
  if (currentDelivery.revision !== deps.expectedRevision) {
    return {
      ok: false,
      code: "delivery_state_conflict",
      message: `Expected delivery revision ${deps.expectedRevision}, but current revision is ${currentDelivery.revision}.`,
      currentProjection: safeDeliveryProjection,
    };
  }

  if (deps.action === "confirm_delivery") {
    const evidenceClass = deps.actorKind === "reviewer_installation"
      ? "receiver_acknowledged"
      : "operator_reconciled";
    const observedAt = deps.receiverObservedAt
      ?? (deps.actorKind === "reviewer_installation" ? nowIso : undefined);
    const rec = subscriptions.recordRecipientDelivery({
      invocationId: targetInv.id,
      subscriptionId: sub.id,
      eventId,
      eventType,
      state: "accepted",
      expectation: { kind: "existing", revision: currentDelivery.revision },
      requireExisting: true,
      callbackGeneration: currentDelivery.callbackGeneration,
      deliveryEvidenceClass: evidenceClass,
      // R21-005: Preserve existing transport acceptedAt only; never manufacture one.
      ...(currentDelivery.acceptedAt ? { acceptedAt: currentDelivery.acceptedAt } : {}),
      ...(observedAt ? { receiverObservedAt: observedAt } : {}),
      reconciledBy: deps.actorPrincipalId,
      reconciledAt: nowIso,
      reconciliationAction: "confirm_delivery",
      reconciliationNote: deps.note ?? "Delivery confirmed via recipient reconciliation.",
      now,
    });
    if (!rec.updated) {
      return {
        ok: false,
        code: "delivery_state_conflict",
        message: `Recipient delivery state changed concurrently (state="${rec.state}", rev=${rec.revision}); confirmation rejected.`,
        currentProjection: safeDeliveryProjection,
      };
    }
    subscriptions.recordSubscriptionDeliverySuccess(sub.id, {
      now,
      expectedCallbackGeneration: currentDelivery.callbackGeneration,
    });
    const updated = subscriptions.getRecipientDispatchState(targetInv.id, sub.id, eventId);
    deps.eventStore?.appendEvent({
      type: "reviewer.event_recipient.reconciled",
      sessionId: targetInv.workSessionId,
      payload: {
        subscriptionId: sub.id,
        invocationId: targetInv.id,
        eventId,
        deliveryId: currentDelivery.deliveryId,
        deliveryEvidenceClass: evidenceClass,
        actorPrincipalId: deps.actorPrincipalId,
        actorKind: deps.actorKind,
        action: deps.action,
        note: deps.note,
      },
    });
    return {
      ok: true,
      action: deps.action,
      subscriptionId: sub.id,
      delivery: updated,
    };
  }

  if (deps.action === "confirm_not_delivered") {
    const rec = subscriptions.recordRecipientDelivery({
      invocationId: targetInv.id,
      subscriptionId: sub.id,
      eventId,
      eventType,
      state: "failed",
      expectation: { kind: "existing", revision: currentDelivery.revision },
      requireExisting: true,
      callbackGeneration: currentDelivery.callbackGeneration,
      errorCode: "reconciled_not_delivered",
      errorReason: deps.note ?? "Recipient confirmed event was not delivered.",
      nextEligibleAt: null,
      reconciledBy: deps.actorPrincipalId,
      reconciledAt: nowIso,
      reconciliationAction: "confirm_not_delivered",
      reconciliationNote: deps.note,
      now,
    });
    if (!rec.updated) {
      return {
        ok: false,
        code: "delivery_state_conflict",
        message: `Recipient delivery is already "${rec.state}" (rev=${rec.revision}) and cannot be overwritten as not delivered.`,
      };
    }
    // Clear any transient backoff on this subscription so an authorized retry is not blocked.
    deps.db.sqlite.prepare(`
      update reviewer_event_subscriptions
         set retry_eligible_at = null
       where id = ? and health != 'quarantined'
    `).run(sub.id);
    const updated = subscriptions.getRecipientDispatchState(targetInv.id, sub.id, eventId);
    deps.eventStore?.appendEvent({
      type: "reviewer.event_recipient.reconciled",
      sessionId: targetInv.workSessionId,
      payload: {
        subscriptionId: sub.id,
        invocationId: targetInv.id,
        eventId,
        deliveryId: currentDelivery.deliveryId,
        actorPrincipalId: deps.actorPrincipalId,
        actorKind: deps.actorKind,
        action: deps.action,
        note: deps.note,
      },
    });
    return {
      ok: true,
      action: deps.action,
      subscriptionId: sub.id,
      delivery: updated,
    };
  }

  // retry_verified_absent (operator-only)
  // R21-006: Never mutate `reviewer_dispatch_attempts` here — recipient recovery
  // only transitions the exact recipient delivery row and enqueues a targeted
  // `reviewer.event_recipient.retry` obligation.
  const reconciliationId = `rec_${randomUUID().slice(0, 12)}`;
  const result = deps.db.sqlite.transaction(() => {
    const rec = subscriptions.recordRecipientDelivery({
      invocationId: targetInv.id,
      subscriptionId: sub.id,
      eventId,
      eventType,
      state: "failed",
      expectation: { kind: "existing", revision: currentDelivery.revision },
      requireExisting: true,
      callbackGeneration: currentDelivery.callbackGeneration,
      errorCode: "reconciled_absent_for_retry",
      errorReason: deps.note ?? "Operator confirmed recipient absence and authorized targeted retry.",
      nextEligibleAt: null,
      reconciledBy: deps.actorPrincipalId,
      reconciledAt: nowIso,
      reconciliationAction: "retry_verified_absent",
      reconciliationNote: deps.note,
      now,
    });
    if (!rec.updated) {
      return { ok: false as const, code: "delivery_state_conflict", message: `Recipient delivery is already "${rec.state}" and cannot be reset for retry.` };
    }

    // Clear any transient backoff on this subscription so the operator-authorized retry runs immediately.
    deps.db.sqlite.prepare(`
      update reviewer_event_subscriptions
         set retry_eligible_at = null
       where id = ? and health != 'quarantined'
    `).run(sub.id);

    const canEnqueue = Boolean(
      deps.outbox
      && ["pending", "dispatched", "accepted"].includes(targetInv.state)
      && sub.status === "active"
      && sub.health.health !== "quarantined",
    );
    if (canEnqueue && deps.outbox) {
      deps.outbox.enqueue({
        eventType: "reviewer.event_recipient.retry",
        aggregateId: `${targetInv.id}:${sub.id}`,
        aggregateRevision: rec.revision,
        payload: {
          deliveryId: currentDelivery.deliveryId,
          invocationId: targetInv.id,
          eventId,
          subscriptionId: sub.id,
          expectedDeliveryRevision: rec.revision,
          expectedCallbackGeneration: currentDelivery.callbackGeneration,
          reconciliationId,
        },
      });
    }
    return {
      ok: true as const,
      delivery: subscriptions.getRecipientDispatchState(targetInv.id, sub.id, eventId),
      requeued: canEnqueue,
    };
  })();

  if (!result.ok) {
    return result;
  }

  deps.eventStore?.appendEvent({
    type: "reviewer.event_recipient.reconciled",
    sessionId: targetInv.workSessionId,
    payload: {
      subscriptionId: sub.id,
      invocationId: targetInv.id,
      eventId,
      deliveryId: currentDelivery.deliveryId,
      reconciliationId,
      actorPrincipalId: deps.actorPrincipalId,
      actorKind: deps.actorKind,
      action: deps.action,
      note: deps.note,
      requeued: result.requeued,
    },
  });

  return {
    ok: true,
    action: deps.action,
    subscriptionId: sub.id,
    delivery: result.delivery,
    requeued: result.requeued,
  };
}

export function buildInvocationOperatorProjections(
  db: DatabaseHandle,
  filter?: {
    workSessionId?: string;
    limit?: number;
    operatorPrincipalId?: string;
    globalRecoveryCapability?: boolean;
  },
): InvocationOperatorProjection[] {
  const invocations = new ReviewerInvocationStore(db);
  const rawList = filter?.workSessionId
    ? invocations.listByWorkSession(filter.workSessionId)
    : invocations.listRecent(filter?.limit ?? 50);

  // K-WAKE-R3-026: Filter projections strictly to operator-owned invocations unless global recovery is authorized.
  const list = filter?.operatorPrincipalId
    ? rawList.filter((inv) =>
        authorizeInvocationGovernance({
          db,
          operatorPrincipalId: filter.operatorPrincipalId!,
          globalRecoveryCapability: filter.globalRecoveryCapability,
          invocation: inv,
        }).allowed,
      )
    : rawList;

  return list.map((inv) => {
    const attempt = invocations.getLatestDispatchAttempt(inv.id);
    const inspRow = db.sqlite.prepare(`
      select count(*) as cnt, max(omitted) as hasOmitted
        from reviewer_invocation_inspections
       where invocation_id = ? and claim_generation = ?
    `).get(inv.id, inv.claimGeneration) as { cnt?: number; hasOmitted?: number } | undefined;
    const settlement = invocations.getSettlementReceipt(inv.id);

    const pickupStatus: InvocationOperatorProjection["pickupStatus"] =
      inv.state === "settled" ? "settled"
        : inv.state === "inspecting" ? "inspecting"
          : inv.state === "picked_up" ? "claimed"
            : (inv.state === "blocked_auth" || inv.state === "blocked_confirmation" || inv.state === "blocked_quota" || inv.state === "uncertain") ? "blocked"
              : (inv.state === "cancelled" || inv.state === "superseded" || inv.state === "expired") ? "terminal"
                : "unclaimed";

    const availableRecoveryActions: string[] = [];
    if (inv.state === "uncertain") {
      availableRecoveryActions.push("confirm_absent_and_retry", "cancel");
    } else if (inv.state === "blocked_auth" || inv.state === "blocked_confirmation" || inv.state === "blocked_quota") {
      availableRecoveryActions.push("requeue", "cancel");
    } else if (["pending", "dispatched", "accepted", "picked_up", "inspecting"].includes(inv.state)) {
      availableRecoveryActions.push("cancel");
    }

    return {
      invocationId: inv.id,
      workSessionId: inv.workSessionId,
      workspaceSessionId: inv.workspaceSessionId,
      routeId: inv.routeId,
      routeEpoch: inv.routeEpoch,
      protocol: inv.protocol,
      resourceKind: inv.resourceKind,
      ...(inv.resourceId ? { resourceId: inv.resourceId } : {}),
      ...(inv.enrollmentId ? { assignedEnrollmentId: inv.enrollmentId } : {}),
      invocationMode: inv.invocationMode,
      transport: inv.transport,
      state: inv.state,
      pickupStatus,
      claimGeneration: inv.claimGeneration,
      ...(inv.claimedByPrincipalId ? { claimedByPrincipalId: inv.claimedByPrincipalId } : {}),
      ...(inv.claimedByEnrollmentId ? { claimedByEnrollmentId: inv.claimedByEnrollmentId } : {}),
      nextDeadlineAt: inv.state === "picked_up" || inv.state === "inspecting"
        ? inv.claimLeaseExpiresAt
        : inv.pickupDeadlineAt,
      recoveryAttempts: inv.recoveryAttempts,
      ...(attempt ? {
        deliveryAttempt: {
          attemptNumber: attempt.attemptNumber,
          state: attempt.state,
          ...(attempt.httpStatus !== undefined ? { httpStatus: attempt.httpStatus } : {}),
          ...(attempt.externalExecutionId ? { externalExecutionId: attempt.externalExecutionId } : {}),
          ...(attempt.errorCode ? { errorCode: attempt.errorCode } : {}),
        },
      } : {}),
      inspectionCount: Number(inspRow?.cnt ?? 0),
      hasProtectedOmission: Boolean(inspRow?.hasOmitted),
      settled: Boolean(settlement),
      ...(inv.blockerCode ? { blockerCode: inv.blockerCode } : {}),
      ...(inv.blockerReason ? { blockerReason: inv.blockerReason } : {}),
      availableRecoveryActions,
    };
  });
}
