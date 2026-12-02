/**
 * Hardened MCP Events push transport adapter (K-WAKE-R2-010 D, F, K20-OBS-2, R21-001..004).
 *
 * - Enforces redirect-free outbound HTTP policy (`safeOutboundPost`).
 * - Tracks authoritative per-recipient delivery states (`reviewer_event_deliveries`)
 *   and append-only attempt history keyed by `(invocationId, subscriptionId, eventId)`
 *   so retrying a partially failed fanout NEVER resends to an already-accepted,
 *   uncertain, or boundary-crossed subscriber.
 * - R21-001: Enforces explicit absent-vs-existing recipient CAS BEFORE permitting
 *   outbound I/O and verifies committed CAS outcomes before updating aggregate
 *   counts or subscription health.
 * - R21-003/004: Provides `dispatchSingleMcpEventRecipient` for narrow
 *   `reviewer.event_recipient.retry` obligations so eligible recipients recover
 *   independently of uncertain siblings and already-dispatched invocations.
 * - Separates metadata-only wake delivery health (`EventDeliverySummary`) from
 *   invocation claim authority and direct external execution uncertainty.
 * - Signs payloads with HMAC-SHA256 over `${timestamp}.${eventId}.${body}`.
 */
import {
  buildMetadataOnlyEventPayload,
  signEventWebhookPayload,
  type RecipientDispatchExpectation,
  type ReviewerEventSubscriptionStore,
} from "../event-subscriptions.js";
import { buildMetadataOnlyExternalEventPayload } from "../external-events.js";
import { safeOutboundPost } from "../outbound-http-policy.js";
import {
  eventTypeForProtocol,
  type ExternalWorkflowEvent,
  type ReviewerEventSubscription,
  type ReviewerInvocation,
} from "../types.js";
import {
  retryAfterToRetryAt,
  type EventDeliverySummary,
  type ReviewerTransportAdapter,
  type TransportDispatchContext,
  type TransportDispatchOutcome,
} from "../transports.js";

function isInvocationWideAuthorityError(code: string): boolean {
  if (code === "dispatch_authority_changed") return true;
  if (code === "dispatch_authority_unavailable") return true;
  if (code === "dispatch_credential_rotated") return true;
  if (code === "dispatch_boundary_persist_failed") return true;
  if (code.startsWith("invocation_")) return true;
  if (code.startsWith("enrollment_")) return true;
  if (code.startsWith("route_")) return true;
  if (code.startsWith("transport_config_")) return true;
  if (code.startsWith("outbox_")) return true;
  return false;
}

function isSubscriptionLocalPreSendError(code: string): boolean {
  return (code.startsWith("subscription_") && code.endsWith("_before_dispatch"))
    || code === "recipient_dispatch_fence_changed";
}

function buildDeliverySummary(input: {
  eventId: string;
  matchedRecipients: number;
  acceptedRecipients: number;
  failedRecipients: number;
  uncertainRecipients: number;
  pendingRecipients: number;
  hasRetryableBackoff: boolean;
}): EventDeliverySummary {
  let deliveryHealth: EventDeliverySummary["deliveryHealth"];
  if (input.acceptedRecipients > 0) {
    deliveryHealth =
      input.failedRecipients === 0
      && input.uncertainRecipients === 0
      && input.pendingRecipients === 0
        ? "healthy"
        : "degraded";
  } else if (input.uncertainRecipients > 0) {
    deliveryHealth = "uncertain";
  } else if (input.pendingRecipients > 0 || input.hasRetryableBackoff) {
    deliveryHealth = "degraded";
  } else {
    deliveryHealth = "unavailable";
  }
  return {
    eventId: input.eventId,
    matchedRecipients: input.matchedRecipients,
    acceptedRecipients: input.acceptedRecipients,
    failedRecipients: input.failedRecipients,
    uncertainRecipients: input.uncertainRecipients,
    pendingRecipients: input.pendingRecipients,
    deliveryHealth,
  };
}

export interface SingleRecipientDispatchResult {
  kind:
    | "accepted"
    | "failed_retryable"
    | "failed_quarantined"
    | "blocked_configuration"
    | "failed_terminal"
    | "cooldown_deferred"
    | "uncertain"
    | "fence_changed"
    | "sub_pre_send_error"
    | "invocation_authority_error";
  httpStatus?: number;
  retryAt?: string;
  deliveryRevision?: number;
  code?: string;
  reason?: string;
  authoritativeState?: string;
}

/**
 * R21-001/003/004 & R22-002/004/005/006: Canonical single-recipient outbound
 * delivery with strict pre-send authority revalidation, CAS fencing, callback
 * generation binding, and post-response CAS verification. Shared by both
 * initial fanout (`createMcpEventsTransport`) and targeted recipient recovery
 * (`reviewer.event_recipient.retry` obligations in `dispatcher.ts`).
 */
export async function deliverSingleMcpEventRecipient(input: {
  subscriptions: ReviewerEventSubscriptionStore;
  invocation: ReviewerInvocation;
  sub: ReviewerEventSubscription;
  eventId: string;
  body: string;
  timestamp: string;
  expectation: RecipientDispatchExpectation;
  context?: TransportDispatchContext;
  requireAuthorityContext?: boolean;
  expectedCallbackGeneration?: number;
  nowProvider?: () => Date;
  fetchImpl?: typeof fetch;
}): Promise<SingleRecipientDispatchResult> {
  const {
    subscriptions,
    invocation,
    sub,
    eventId,
    body,
    timestamp,
    expectation,
    context,
    requireAuthorityContext = false,
    expectedCallbackGeneration,
    nowProvider,
    fetchImpl,
  } = input;
  const eventType = eventTypeForProtocol(invocation.protocol);
  const policy = subscriptions.getOutboundPolicy();
  const healthGenGuard = {
    expectedCallbackGeneration: sub.callbackGeneration,
    expectedSigningSecretRef: sub.signingSecretRef,
  };

  // R22-002: When canonical authority context is mandatory (targeted production
  // retries), refuse outbound transmission if no authority revalidator was supplied.
  if (requireAuthorityContext && !context?.revalidateAuthority) {
    return {
      kind: "invocation_authority_error",
      code: "missing_dispatch_authority_context",
      reason: "Targeted notification dispatch requires a canonical TransportDispatchContext.revalidateAuthority.",
    };
  }

  // R22-006: Never silently migrate a retry obligation across callback generations.
  if (expectedCallbackGeneration !== undefined && sub.callbackGeneration !== expectedCallbackGeneration) {
    return {
      kind: "fence_changed",
      code: "callback_generation_superseded",
      reason: `Subscription ${sub.id} callbackGeneration is ${sub.callbackGeneration}, expected ${expectedCallbackGeneration}.`,
    };
  }

  const secret = subscriptions.getSigningSecret(sub.signingSecretRef);
  if (!secret) {
    const rec = subscriptions.recordRecipientDelivery({
      invocationId: invocation.id,
      subscriptionId: sub.id,
      eventId,
      eventType,
      state: "failed",
      expectation,
      callbackGeneration: sub.callbackGeneration,
      errorCode: "signing_secret_missing",
      errorReason: "Signing secret unavailable for subscription.",
      nextEligibleAt: null,
    });
    // R22-004: Missing signing credentials are a configuration blocker, not a
    // silently lost or indefinitely auto-retried obligation.
    return {
      kind: "blocked_configuration",
      code: "signing_secret_missing",
      reason: "Signing secret unavailable for subscription.",
      deliveryRevision: rec.revision,
    };
  }

  const signature = signEventWebhookPayload(secret, timestamp, body, eventId);
  let recipientBoundaryCrossed = false;
  let boundaryRevision: number | undefined;
  let deferredRetryAt: string | undefined;

  const res = await safeOutboundPost({
    url: sub.callbackUrl,
    policy,
    headers: {
      "content-type": "application/json",
      "x-kontrol-event-id": eventId,
      "x-kontrol-event-type": eventType,
      "x-kontrol-subscription-id": sub.id,
      "x-kontrol-timestamp": timestamp,
      "x-kontrol-signature": `sha256=${signature}`,
    },
    body,
    fetchImpl,
    // K-WAKE-R10-010, R10-011, R21-001 & R22-002: Revalidate BOTH live subscription state
    // AND canonical dispatch authority immediately before wire transmission, and REQUIRE a
    // successful durable recipient CAS (`updated === true`) before permitting outbound I/O!
    beforeSend: () => {
      const subCheck = subscriptions.revalidatePreparedRecipient({
        subscriptionId: sub.id,
        enrollmentId: sub.enrollmentId,
        enrollmentGeneration: sub.enrollmentGeneration,
        callbackUrl: sub.callbackUrl,
        signingSecretRef: sub.signingSecretRef,
        verifiedAt: sub.verifiedAt,
        updatedAt: sub.updatedAt,
        workspaceId: invocation.workspaceSessionId,
        routeId: invocation.routeId,
        protocol: invocation.protocol,
      });
      if (!subCheck.ok) return subCheck;
      if (context?.revalidateAuthority) {
        const authCheck = context.revalidateAuthority();
        if (!authCheck.ok) {
          if (authCheck.code === "recipient_cooldown_active" && "retryAt" in authCheck && typeof (authCheck as { retryAt?: unknown }).retryAt === "string") {
            deferredRetryAt = (authCheck as { retryAt: string }).retryAt;
          }
          return authCheck;
        }
      }
      const liveNow = nowProvider ? nowProvider() : new Date();
      const sendBoundaryAt = liveNow.toISOString();
      const boundaryRec = subscriptions.recordRecipientDelivery({
        invocationId: invocation.id,
        subscriptionId: sub.id,
        eventId,
        eventType,
        state: "dispatch_boundary_crossed",
        expectation,
        callbackGeneration: sub.callbackGeneration,
        sendBoundaryAt,
        now: liveNow,
      });
      // R21-001: NEVER transmit if the durable send-boundary CAS was rejected!
      if (!boundaryRec.updated || boundaryRec.state !== "dispatch_boundary_crossed") {
        return {
          ok: false,
          code: "recipient_dispatch_fence_changed",
          reason: `Recipient delivery authority changed before transmission (current state=${boundaryRec.state}, rev=${boundaryRec.revision}).`,
        };
      }
      boundaryRevision = boundaryRec.revision;
      recipientBoundaryCrossed = true;
      return { ok: true };
    },
  });

  const postSendExpectation: RecipientDispatchExpectation | undefined =
    recipientBoundaryCrossed && boundaryRevision !== undefined
      ? { kind: "existing", revision: boundaryRevision, expectedState: "dispatch_boundary_crossed" }
      : expectation;

  if (!res.ok) {
    if (res.code === "recipient_cooldown_active") {
      return {
        kind: "cooldown_deferred",
        code: res.code,
        reason: res.reason,
        retryAt: deferredRetryAt,
      };
    }

    if (res.code === "recipient_dispatch_fence_changed") {
      const fresh = subscriptions.getRecipientDispatchState(invocation.id, sub.id, eventId);
      return {
        kind: "fence_changed",
        code: res.code,
        reason: res.reason,
        authoritativeState: fresh?.state,
      };
    }

    if (isInvocationWideAuthorityError(res.code)) {
      subscriptions.recordRecipientDelivery({
        invocationId: invocation.id,
        subscriptionId: sub.id,
        eventId,
        eventType,
        state: "failed",
        expectation: postSendExpectation,
        callbackGeneration: sub.callbackGeneration,
        errorCode: res.code,
        errorReason: res.reason,
      });
      return {
        kind: "invocation_authority_error",
        code: res.code,
        reason: res.reason,
      };
    }

    if (isSubscriptionLocalPreSendError(res.code)) {
      subscriptions.recordRecipientDelivery({
        invocationId: invocation.id,
        subscriptionId: sub.id,
        eventId,
        eventType,
        state: "failed",
        expectation: postSendExpectation,
        callbackGeneration: sub.callbackGeneration,
        errorCode: res.code,
        errorReason: res.reason,
      });
      return {
        kind: "sub_pre_send_error",
        code: res.code,
        reason: res.reason,
      };
    }

    if (recipientBoundaryCrossed && res.ambiguous) {
      const rec = subscriptions.recordRecipientDelivery({
        invocationId: invocation.id,
        subscriptionId: sub.id,
        eventId,
        eventType,
        state: "uncertain",
        expectation: postSendExpectation,
        callbackGeneration: sub.callbackGeneration,
        errorCode: res.code,
        errorReason: res.reason,
      });
      if (!rec.updated) {
        return { kind: "fence_changed", authoritativeState: rec.state, reason: res.reason };
      }
      subscriptions.recordSubscriptionDeliveryFailure(sub.id, "ambiguous", { reason: res.reason, ...healthGenGuard });
      return { kind: "uncertain", code: res.code, reason: res.reason, deliveryRevision: rec.revision };
    }

    const isInvalidDest =
      res.code === "egress_policy_denied"
      || res.code === "invalid_url"
      || res.code === "redirect_blocked";
    const backoffPreview = isInvalidDest ? null : new Date(Date.now() + 5_000).toISOString();
    const rec = subscriptions.recordRecipientDelivery({
      invocationId: invocation.id,
      subscriptionId: sub.id,
      eventId,
      eventType,
      state: "failed",
      expectation: postSendExpectation,
      callbackGeneration: sub.callbackGeneration,
      errorCode: res.code,
      errorReason: res.reason,
      nextEligibleAt: backoffPreview,
    });
    if (!rec.updated) {
      return { kind: "fence_changed", authoritativeState: rec.state, reason: res.reason };
    }
    const health = subscriptions.recordSubscriptionDeliveryFailure(
      sub.id,
      isInvalidDest ? "invalid_destination" : "connectivity",
      { reason: res.reason, ...healthGenGuard },
    );
    return {
      kind: isInvalidDest || health?.health === "quarantined" ? "failed_quarantined" : "failed_retryable",
      code: res.code,
      reason: res.reason,
      retryAt: health?.retryEligibleAt ?? backoffPreview ?? undefined,
      deliveryRevision: rec.revision,
    };
  }

  if (res.status === 429) {
    const retryAt = retryAfterToRetryAt(res.responseHeaders?.get("retry-after") ?? undefined)
      ?? new Date(Date.now() + 60_000).toISOString();
    const reason = `HTTP 429 for subscription ${sub.id}; provider instructed retry at ${retryAt}`;
    const rec = subscriptions.recordRecipientDelivery({
      invocationId: invocation.id,
      subscriptionId: sub.id,
      eventId,
      eventType,
      state: "failed",
      expectation: postSendExpectation,
      callbackGeneration: sub.callbackGeneration,
      httpStatus: 429,
      errorCode: "provider_rate_limited",
      errorReason: reason,
      nextEligibleAt: retryAt,
    });
    if (!rec.updated) {
      return { kind: "fence_changed", httpStatus: 429, authoritativeState: rec.state, reason };
    }
    subscriptions.recordSubscriptionDeliveryFailure(sub.id, "rate_limited", { retryAt, reason, ...healthGenGuard });
    return {
      kind: "failed_retryable",
      httpStatus: 429,
      retryAt,
      deliveryRevision: rec.revision,
      code: "provider_rate_limited",
      reason,
    };
  }

  if (res.status === 401 || res.status === 403) {
    const reason = `HTTP ${res.status} for subscription ${sub.id}`;
    const rec = subscriptions.recordRecipientDelivery({
      invocationId: invocation.id,
      subscriptionId: sub.id,
      eventId,
      eventType,
      state: "failed",
      expectation: postSendExpectation,
      callbackGeneration: sub.callbackGeneration,
      httpStatus: res.status,
      errorCode: "callback_auth_rejected",
      errorReason: reason,
      nextEligibleAt: null,
    });
    if (!rec.updated) {
      return { kind: "fence_changed", httpStatus: res.status, authoritativeState: rec.state, reason };
    }
    subscriptions.recordSubscriptionDeliveryFailure(sub.id, "auth_rejected", { reason, ...healthGenGuard });
    return {
      kind: "failed_quarantined",
      httpStatus: res.status,
      deliveryRevision: rec.revision,
      code: "callback_auth_rejected",
      reason,
    };
  }

  if (res.status >= 200 && res.status < 300) {
    const acceptedAt = new Date().toISOString();
    const rec = subscriptions.recordRecipientDelivery({
      invocationId: invocation.id,
      subscriptionId: sub.id,
      eventId,
      eventType,
      state: "accepted",
      expectation: postSendExpectation,
      callbackGeneration: sub.callbackGeneration,
      deliveryEvidenceClass: "transport_accepted",
      httpStatus: res.status,
      acceptedAt,
    });
    // R21-001: Only count as accepted and mark healthy when CAS actually committed!
    if (!rec.updated) {
      return {
        kind: "fence_changed",
        httpStatus: res.status,
        authoritativeState: rec.state,
        reason: `Delayed HTTP ${res.status} response discarded because recipient state changed concurrently (state=${rec.state}).`,
      };
    }
    subscriptions.recordSubscriptionDeliverySuccess(sub.id, healthGenGuard);
    return { kind: "accepted", httpStatus: res.status, deliveryRevision: rec.revision };
  }

  if (res.status >= 500) {
    const reason = `Event callback returned HTTP ${res.status}; delivery outcome is uncertain and requires recipient reconciliation.`;
    const rec = subscriptions.recordRecipientDelivery({
      invocationId: invocation.id,
      subscriptionId: sub.id,
      eventId,
      eventType,
      state: "uncertain",
      expectation: postSendExpectation,
      callbackGeneration: sub.callbackGeneration,
      httpStatus: res.status,
      errorCode: `callback_server_error_${res.status}`,
      errorReason: reason,
    });
    if (!rec.updated) {
      return { kind: "fence_changed", httpStatus: res.status, authoritativeState: rec.state, reason };
    }
    subscriptions.recordSubscriptionDeliveryFailure(sub.id, "server_error", { reason: `HTTP ${res.status}`, ...healthGenGuard });
    return { kind: "uncertain", httpStatus: res.status, deliveryRevision: rec.revision, code: `callback_server_error_${res.status}`, reason };
  }

  const reason = `Event callback returned HTTP ${res.status}`;
  const backoffPreview = new Date(Date.now() + 5_000).toISOString();
  const rec = subscriptions.recordRecipientDelivery({
    invocationId: invocation.id,
    subscriptionId: sub.id,
    eventId,
    eventType,
    state: "failed",
    expectation: postSendExpectation,
    callbackGeneration: sub.callbackGeneration,
    httpStatus: res.status,
    errorCode: `http_${res.status}`,
    errorReason: reason,
    nextEligibleAt: backoffPreview,
  });
  if (!rec.updated) {
    return { kind: "fence_changed", httpStatus: res.status, authoritativeState: rec.state, reason };
  }
  const health = subscriptions.recordSubscriptionDeliveryFailure(sub.id, "connectivity", { reason, ...healthGenGuard });
  return {
    kind: health?.health === "quarantined" ? "failed_quarantined" : "failed_retryable",
    httpStatus: res.status,
    retryAt: health?.retryEligibleAt ?? backoffPreview,
    deliveryRevision: rec.revision,
    code: `http_${res.status}`,
    reason,
  };
}

export function createMcpEventsTransport(deps: {
  subscriptions: ReviewerEventSubscriptionStore;
  fetchImpl?: typeof fetch;
}): ReviewerTransportAdapter {
  return {
    transport: "mcp_events",
    async dispatch(invocation, context): Promise<TransportDispatchOutcome> {
      const eventType = eventTypeForProtocol(invocation.protocol);
      const eventId = `evt_${invocation.id}_e${invocation.routeEpoch}`;
      const now = new Date();
      const nowMs = now.getTime();
      const subs = deps.subscriptions.findMatchingSubscriptions(eventType, invocation, now);
      if (subs.length === 0) {
        return {
          status: "failed",
          retryable: true,
          code: "delivery_unavailable",
          reason: `No active verified MCP event subscriptions matched ${eventType} for invocation ${invocation.id}.`,
          deliverySummary: buildDeliverySummary({
            eventId,
            matchedRecipients: 0,
            acceptedRecipients: 0,
            failedRecipients: 0,
            uncertainRecipients: 0,
            pendingRecipients: 0,
            hasRetryableBackoff: false,
          }),
        };
      }

      // K20-OBS-2.2 & R21-001: Query complete authoritative per-recipient delivery state.
      const recipientStates = deps.subscriptions.getRecipientDispatchStates(invocation.id, eventId);
      const payload = buildMetadataOnlyEventPayload(eventType, invocation, eventId);
      const body = JSON.stringify(payload);
      const timestamp = now.toISOString();

      let acceptedCount = 0;
      let failedCount = 0;
      let uncertainCount = 0;
      let pendingCount = 0;
      let quarantinedSkippedCount = 0;
      let earliestRetryAtMs: number | undefined;
      let lastStatus: number | undefined;
      let lastError: string | undefined;
      const subPreSendErrors: Array<{ code: string; reason: string }> = [];

      const noteRetryAt = (iso?: string): void => {
        if (!iso) return;
        const ms = Date.parse(iso);
        if (!Number.isFinite(ms)) return;
        if (earliestRetryAtMs === undefined || ms < earliestRetryAtMs) {
          earliestRetryAtMs = ms;
        }
      };

      for (const sub of subs) {
        const prior = recipientStates.get(sub.id);

        // K20-OBS-2.2: Never blindly resend to accepted, uncertain, or
        // dispatch_boundary_crossed recipients.
        if (prior?.state === "accepted") {
          acceptedCount++;
          continue;
        }
        if (prior?.state === "uncertain" || prior?.state === "dispatch_boundary_crossed") {
          uncertainCount++;
          continue;
        }
        if (prior?.state === "failed" && prior.nextEligibleAt) {
          const eligibleMs = Date.parse(prior.nextEligibleAt);
          if (Number.isFinite(eligibleMs) && eligibleMs > nowMs) {
            pendingCount++;
            noteRetryAt(prior.nextEligibleAt);
            continue;
          }
        }

        // K20-OBS-2.4: Respect per-subscription lifecycle health without
        // blocking healthy siblings or erasing historical uncertainty.
        if (sub.health.health === "quarantined") {
          failedCount++;
          quarantinedSkippedCount++;
          lastError = sub.health.quarantineReason ?? `Subscription ${sub.id} is quarantined.`;
          continue;
        }
        if (
          (sub.health.health === "cooldown" || sub.health.health === "degraded")
          && sub.health.retryEligibleAt
        ) {
          const eligibleMs = Date.parse(sub.health.retryEligibleAt);
          if (Number.isFinite(eligibleMs) && eligibleMs > nowMs) {
            // R23-002: Persist a durable recipient deferral when a new eligible
            // event arrives while the subscription is already cooling down so
            // consumeDueRecipientRetries() recovers this recipient even if a
            // sibling accepts or becomes uncertain. Respect invocation lifetime
            // and never count a deferral as an attempted outbound transmission.
            const lifetimeCeilings = [
              invocation.pickupDeadlineAt ? Date.parse(invocation.pickupDeadlineAt) : Infinity,
              invocation.maxLifetimeAt ? Date.parse(invocation.maxLifetimeAt) : Infinity,
            ].filter((t) => Number.isFinite(t));
            const effectiveLifetimeMs = lifetimeCeilings.length > 0 ? Math.min(...lifetimeCeilings) : Infinity;
            if (eligibleMs < effectiveLifetimeMs) {
              if (!prior) {
                deps.subscriptions.deferRecipientDelivery({
                  invocationId: invocation.id,
                  eventId,
                  eventType,
                  subscriptionId: sub.id,
                  callbackGeneration: sub.callbackGeneration,
                  nextEligibleAt: sub.health.retryEligibleAt,
                  reason: "subscription_cooldown",
                  now,
                });
              } else if (
                prior.state === "failed"
                && prior.callbackGeneration === sub.callbackGeneration
                && (!prior.nextEligibleAt || Date.parse(prior.nextEligibleAt) < eligibleMs)
              ) {
                deps.subscriptions.rescheduleRecipientRetry({
                  invocationId: invocation.id,
                  subscriptionId: sub.id,
                  eventId,
                  expectedRevision: prior.revision,
                  expectedCallbackGeneration: sub.callbackGeneration,
                  retryAt: sub.health.retryEligibleAt,
                  reason: "subscription_cooldown",
                  now,
                });
              }
            }
            pendingCount++;
            noteRetryAt(sub.health.retryEligibleAt);
            continue;
          }
        }

        // R21-001: Explicit absent-vs-existing admission expectation!
        const expectation: RecipientDispatchExpectation = prior
          ? { kind: "existing", revision: prior.revision, expectedState: "failed" }
          : { kind: "absent" };

        const single = await deliverSingleMcpEventRecipient({
          subscriptions: deps.subscriptions,
          invocation,
          sub,
          eventId,
          body,
          timestamp,
          expectation,
          context,
          fetchImpl: deps.fetchImpl,
        });

        if (single.httpStatus !== undefined) lastStatus = single.httpStatus;

        if (single.kind === "invocation_authority_error") {
          return {
            status: "blocked_auth",
            code: single.code ?? "dispatch_authority_changed",
            reason: single.reason ?? "Invocation dispatch authority changed before transmission.",
            deliverySummary: buildDeliverySummary({
              eventId,
              matchedRecipients: subs.length,
              acceptedRecipients: acceptedCount,
              failedRecipients: failedCount + 1,
              uncertainRecipients: uncertainCount,
              pendingRecipients: pendingCount,
              hasRetryableBackoff: earliestRetryAtMs !== undefined,
            }),
          };
        }

        if (single.kind === "accepted") {
          acceptedCount++;
        } else if (single.kind === "uncertain") {
          uncertainCount++;
          lastError = single.reason;
        } else if (single.kind === "sub_pre_send_error") {
          failedCount++;
          lastError = single.reason;
          subPreSendErrors.push({
            code: single.code ?? "subscription_changed_before_dispatch",
            reason: single.reason ?? "Subscription changed before dispatch.",
          });
        } else if (single.kind === "fence_changed") {
          // Derive aggregate count from the authoritative durable state!
          if (single.authoritativeState === "accepted") acceptedCount++;
          else if (single.authoritativeState === "uncertain" || single.authoritativeState === "dispatch_boundary_crossed") uncertainCount++;
          else failedCount++;
          lastError = single.reason;
        } else if (single.kind === "failed_quarantined") {
          failedCount++;
          lastError = single.reason;
        } else {
          failedCount++;
          lastError = single.reason;
          noteRetryAt(single.retryAt);
        }
      }

      const deliverySummary = buildDeliverySummary({
        eventId,
        matchedRecipients: subs.length,
        acceptedRecipients: acceptedCount,
        failedRecipients: failedCount,
        uncertainRecipients: uncertainCount,
        pendingRecipients: pendingCount,
        hasRetryableBackoff: earliestRetryAtMs !== undefined,
      });

      // K20-OBS-2.1: If at least one authorized recipient accepted the wake
      // notification, the invocation remains available for authenticated pickup.
      if (acceptedCount > 0) {
        return {
          status: "accepted",
          receipt: {
            transport: "mcp_events",
            attemptedAt: timestamp,
            httpStatus: lastStatus ?? 200,
            detail: `Delivered metadata-only event to ${acceptedCount}/${subs.length} verified subscription(s) (health=${deliverySummary.deliveryHealth}, failed=${failedCount}, uncertain=${uncertainCount}, pending=${pendingCount}).`,
          },
          deliverySummary,
        };
      }

      // R21-004: All attempted recipients had no acceptance, and at least one is
      // uncertain. Uncertain recipients remain fenced; any definitively retryable
      // sibling with a future `nextEligibleAt` will be independently picked up by
      // `consumeDueRecipientRetries` -> `reviewer.event_recipient.retry` without
      // waiting for the uncertain sibling to be reconciled!
      if (uncertainCount > 0) {
        return {
          status: "delivery_uncertain",
          code: "event_delivery_ambiguous",
          reason: lastError ?? "Ambiguous event delivery failure on one or more subscribers; awaiting authorized pickup or recipient reconciliation.",
          receipt: { transport: "mcp_events", attemptedAt: timestamp },
          deliverySummary,
        };
      }

      if (subPreSendErrors.length > 0 && subPreSendErrors.length === failedCount && pendingCount === 0) {
        return {
          status: "blocked_auth",
          code: subPreSendErrors[0]!.code,
          reason: subPreSendErrors[0]!.reason,
          deliverySummary,
        };
      }

      if (quarantinedSkippedCount === subs.length) {
        return {
          status: "failed",
          retryable: true,
          code: "delivery_unavailable",
          reason: `All ${subs.length} matching MCP event subscription(s) are quarantined pending configuration correction or re-verification.`,
          deliverySummary,
        };
      }

      return {
        status: "failed",
        retryable: true,
        ...(earliestRetryAtMs !== undefined ? { retryAt: new Date(earliestRetryAtMs).toISOString() } : {}),
        reason: `Event delivery incomplete (${acceptedCount}/${subs.length} accepted, ${failedCount} failed, ${pendingCount} cooling down): ${lastError ?? "delivery failed"}`,
        deliverySummary,
      };
    },
  };
}

export interface ExternalEventDispatchOutcome {
  status: "delivered" | "partial_retryable" | "retryable" | "no_subscribers" | "uncertain";
  deliverySummary: EventDeliverySummary;
  earliestRetryAtMs?: number;
  lastError?: string;
}

/**
 * O27-002: Deliver a typed ExternalWorkflowEvent envelope (lifecycle, exception,
 * or action) to all matching verified MCP Event subscriptions without requiring
 * a synthetic reviewer invocation.
 *
 * Uses the exact same signed metadata-only envelope, redirect-free outbound HTTP
 * policy, callback generation fencing, per-recipient delivery receipts
 * (`reviewer_event_deliveries`), and duplicate suppression as invocation-bound
 * events.
 */
export async function deliverExternalWorkflowEvent(input: {
  subscriptions: ReviewerEventSubscriptionStore;
  event: ExternalWorkflowEvent;
  now?: Date;
  fetchImpl?: typeof fetch;
}): Promise<ExternalEventDispatchOutcome> {
  const { subscriptions, event, fetchImpl } = input;
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const timestamp = now.toISOString();
  const correlationId = event.invocationId ?? event.aggregateId;
  const subs = subscriptions.findMatchingSubscriptionsForExternalEvent(event, now);
  if (subs.length === 0) {
    return {
      status: "no_subscribers",
      deliverySummary: buildDeliverySummary({
        eventId: event.eventId,
        matchedRecipients: 0,
        acceptedRecipients: 0,
        failedRecipients: 0,
        uncertainRecipients: 0,
        pendingRecipients: 0,
        hasRetryableBackoff: false,
      }),
    };
  }

  const recipientStates = subscriptions.getRecipientDispatchStates(correlationId, event.eventId);
  const payload = buildMetadataOnlyExternalEventPayload(event);
  const body = JSON.stringify(payload);
  const policy = subscriptions.getOutboundPolicy();

  let acceptedCount = 0;
  let failedCount = 0;
  let uncertainCount = 0;
  let pendingCount = 0;
  let retryableCount = 0;
  let earliestRetryAtMs: number | undefined;
  let lastError: string | undefined;

  const noteRetryAt = (iso?: string): void => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return;
    if (earliestRetryAtMs === undefined || ms < earliestRetryAtMs) {
      earliestRetryAtMs = ms;
    }
  };

  for (const sub of subs) {
    const prior = recipientStates.get(sub.id);
    if (prior?.state === "accepted") {
      acceptedCount++;
      continue;
    }
    if (prior?.state === "uncertain" || prior?.state === "dispatch_boundary_crossed") {
      uncertainCount++;
      continue;
    }
    if (prior?.state === "failed" && prior.nextEligibleAt) {
      const eligibleMs = Date.parse(prior.nextEligibleAt);
      if (Number.isFinite(eligibleMs) && eligibleMs > nowMs) {
        pendingCount++;
        retryableCount++;
        noteRetryAt(prior.nextEligibleAt);
        continue;
      }
    }
    if (sub.health.health === "quarantined") {
      failedCount++;
      lastError = sub.health.quarantineReason ?? `Subscription ${sub.id} is quarantined.`;
      continue;
    }
    if (
      (sub.health.health === "cooldown" || sub.health.health === "degraded")
      && sub.health.retryEligibleAt
    ) {
      const eligibleMs = Date.parse(sub.health.retryEligibleAt);
      if (Number.isFinite(eligibleMs) && eligibleMs > nowMs) {
        pendingCount++;
        retryableCount++;
        noteRetryAt(sub.health.retryEligibleAt);
        continue;
      }
    }

    const secret = subscriptions.getSigningSecret(sub.signingSecretRef);
    const expectation: RecipientDispatchExpectation = prior
      ? { kind: "existing", revision: prior.revision, expectedState: prior.state }
      : { kind: "absent" };
    const healthGenGuard = {
      expectedCallbackGeneration: sub.callbackGeneration,
      expectedSigningSecretRef: sub.signingSecretRef,
    };

    if (!secret) {
      subscriptions.recordRecipientDelivery({
        invocationId: correlationId,
        subscriptionId: sub.id,
        eventId: event.eventId,
        eventType: event.eventType,
        state: "failed",
        expectation,
        callbackGeneration: sub.callbackGeneration,
        errorCode: "signing_secret_missing",
        errorReason: "Signing secret unavailable for subscription.",
        nextEligibleAt: null,
      });
      failedCount++;
      lastError = "Signing secret unavailable for subscription.";
      continue;
    }

    const signature = signEventWebhookPayload(secret, timestamp, body, event.eventId);
    let recipientBoundaryCrossed = false;
    let boundaryRevision: number | undefined;

    const res = await safeOutboundPost({
      url: sub.callbackUrl,
      policy,
      headers: {
        "content-type": "application/json",
        "x-kontrol-event-id": event.eventId,
        "x-kontrol-event-type": event.eventType,
        "x-kontrol-subscription-id": sub.id,
        "x-kontrol-timestamp": timestamp,
        "x-kontrol-signature": `sha256=${signature}`,
      },
      body,
      fetchImpl,
      beforeSend: () => {
        const subCheck = subscriptions.revalidateSubscriptionForExternalEvent(sub, event, now);
        if (!subCheck.ok) return subCheck;
        const boundaryRec = subscriptions.recordRecipientDelivery({
          invocationId: correlationId,
          subscriptionId: sub.id,
          eventId: event.eventId,
          eventType: event.eventType,
          state: "dispatch_boundary_crossed",
          expectation,
          callbackGeneration: sub.callbackGeneration,
          sendBoundaryAt: now.toISOString(),
          now,
        });
        if (!boundaryRec.updated || boundaryRec.state !== "dispatch_boundary_crossed") {
          return {
            ok: false,
            code: "recipient_dispatch_fence_changed",
            reason: `Recipient delivery authority changed before transmission (state=${boundaryRec.state}, rev=${boundaryRec.revision}).`,
          };
        }
        boundaryRevision = boundaryRec.revision;
        recipientBoundaryCrossed = true;
        return { ok: true };
      },
    });

    const postSendExpectation: RecipientDispatchExpectation | undefined =
      recipientBoundaryCrossed && boundaryRevision !== undefined
        ? { kind: "existing", revision: boundaryRevision, expectedState: "dispatch_boundary_crossed" }
        : expectation;

    if (!res.ok) {
      if (res.code === "recipient_dispatch_fence_changed") {
        const fresh = subscriptions.getRecipientDispatchState(correlationId, sub.id, event.eventId);
        if (fresh?.state === "accepted") acceptedCount++;
        else if (fresh?.state === "uncertain" || fresh?.state === "dispatch_boundary_crossed") uncertainCount++;
        else failedCount++;
        continue;
      }
      if (isSubscriptionLocalPreSendError(res.code) || isInvocationWideAuthorityError(res.code)) {
        subscriptions.recordRecipientDelivery({
          invocationId: correlationId,
          subscriptionId: sub.id,
          eventId: event.eventId,
          eventType: event.eventType,
          state: "failed",
          expectation: postSendExpectation,
          callbackGeneration: sub.callbackGeneration,
          errorCode: res.code,
          errorReason: res.reason,
          nextEligibleAt: null,
        });
        failedCount++;
        lastError = res.reason;
        continue;
      }
      if (recipientBoundaryCrossed && (res.code === "timeout" || res.code === "network_error")) {
        subscriptions.recordRecipientDelivery({
          invocationId: correlationId,
          subscriptionId: sub.id,
          eventId: event.eventId,
          eventType: event.eventType,
          state: "uncertain",
          expectation: postSendExpectation,
          callbackGeneration: sub.callbackGeneration,
          errorCode: res.code,
          errorReason: res.reason,
        });
        subscriptions.recordSubscriptionDeliveryFailure(sub.id, "connectivity", { reason: res.reason, ...healthGenGuard });
        uncertainCount++;
        lastError = res.reason;
        continue;
      }
      const backoffPreview = new Date(nowMs + 5_000).toISOString();
      subscriptions.recordRecipientDelivery({
        invocationId: correlationId,
        subscriptionId: sub.id,
        eventId: event.eventId,
        eventType: event.eventType,
        state: "failed",
        expectation: postSendExpectation,
        callbackGeneration: sub.callbackGeneration,
        errorCode: res.code,
        errorReason: res.reason,
        nextEligibleAt: backoffPreview,
      });
      const health = subscriptions.recordSubscriptionDeliveryFailure(sub.id, "connectivity", { reason: res.reason, ...healthGenGuard });
      failedCount++;
      lastError = res.reason;
      if (health?.health !== "quarantined") {
        retryableCount++;
        noteRetryAt(health?.retryEligibleAt ?? backoffPreview);
      }
      continue;
    }

    if (res.status >= 200 && res.status < 300) {
      subscriptions.recordRecipientDelivery({
        invocationId: correlationId,
        subscriptionId: sub.id,
        eventId: event.eventId,
        eventType: event.eventType,
        state: "accepted",
        expectation: postSendExpectation,
        callbackGeneration: sub.callbackGeneration,
        httpStatus: res.status,
        deliveryEvidenceClass: "transport_accepted",
        acceptedAt: now.toISOString(),
        nextEligibleAt: null,
        now,
      });
      subscriptions.recordSubscriptionDeliverySuccess(sub.id, { now, ...healthGenGuard });
      acceptedCount++;
      continue;
    }

    if (res.status === 429) {
      const retryAfter = retryAfterToRetryAt(res.responseHeaders.get("retry-after") ?? undefined);
      const retryAt = retryAfter ?? new Date(nowMs + 15_000).toISOString();
      subscriptions.recordRecipientDelivery({
        invocationId: correlationId,
        subscriptionId: sub.id,
        eventId: event.eventId,
        eventType: event.eventType,
        state: "failed",
        expectation: postSendExpectation,
        callbackGeneration: sub.callbackGeneration,
        httpStatus: 429,
        errorCode: "callback_rate_limited",
        errorReason: `Event callback rate-limited (HTTP 429).`,
        nextEligibleAt: retryAt,
      });
      subscriptions.recordSubscriptionDeliveryFailure(sub.id, "rate_limited", { retryAt, ...healthGenGuard });
      failedCount++;
      retryableCount++;
      noteRetryAt(retryAt);
      lastError = "Event callback rate-limited (HTTP 429).";
      continue;
    }

    if (res.status >= 500) {
      const backoffPreview = new Date(nowMs + 5_000).toISOString();
      subscriptions.recordRecipientDelivery({
        invocationId: correlationId,
        subscriptionId: sub.id,
        eventId: event.eventId,
        eventType: event.eventType,
        state: "failed",
        expectation: postSendExpectation,
        callbackGeneration: sub.callbackGeneration,
        httpStatus: res.status,
        errorCode: `callback_server_error_${res.status}`,
        errorReason: `Event callback returned HTTP ${res.status}.`,
        nextEligibleAt: backoffPreview,
      });
      const health = subscriptions.recordSubscriptionDeliveryFailure(sub.id, "server_error", { reason: `HTTP ${res.status}`, ...healthGenGuard });
      failedCount++;
      lastError = `Event callback returned HTTP ${res.status}.`;
      if (health?.health !== "quarantined") {
        retryableCount++;
        noteRetryAt(health?.retryEligibleAt ?? backoffPreview);
      }
      continue;
    }

    // 4xx non-429: terminal recipient failure
    subscriptions.recordRecipientDelivery({
      invocationId: correlationId,
      subscriptionId: sub.id,
      eventId: event.eventId,
      eventType: event.eventType,
      state: "failed",
      expectation: postSendExpectation,
      callbackGeneration: sub.callbackGeneration,
      httpStatus: res.status,
      errorCode: `http_${res.status}`,
      errorReason: `Event callback rejected with HTTP ${res.status}.`,
      nextEligibleAt: null,
    });
    subscriptions.recordSubscriptionDeliveryFailure(
      sub.id,
      res.status === 401 || res.status === 403 ? "auth_rejected" : "invalid_destination",
      { reason: `HTTP ${res.status}`, ...healthGenGuard },
    );
    failedCount++;
    lastError = `Event callback rejected with HTTP ${res.status}.`;
  }

  const deliverySummary = buildDeliverySummary({
    eventId: event.eventId,
    matchedRecipients: subs.length,
    acceptedRecipients: acceptedCount,
    failedRecipients: failedCount,
    uncertainRecipients: uncertainCount,
    pendingRecipients: pendingCount,
    hasRetryableBackoff: retryableCount > 0,
  });

  if (retryableCount > 0) {
    return {
      status: acceptedCount > 0 ? "partial_retryable" : "retryable",
      deliverySummary,
      ...(earliestRetryAtMs !== undefined ? { earliestRetryAtMs } : {}),
      ...(lastError ? { lastError } : {}),
    };
  }
  if (acceptedCount > 0) {
    return { status: "delivered", deliverySummary };
  }
  if (uncertainCount > 0) {
    return { status: "uncertain", deliverySummary, ...(lastError ? { lastError } : {}) };
  }
  return { status: "delivered", deliverySummary, ...(lastError ? { lastError } : {}) };
}
