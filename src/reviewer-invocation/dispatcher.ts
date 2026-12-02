/**
 * Event-Driven External Reviewer Invocation Dispatcher (K-WAKE-R2-009, K-WAKE-R2-012, K-WAKE-R2-016).
 *
 * Lifecycle (mirrors Kontrol's browser dispatcher — NO permanent setInterval polling):
 *   1. Startup reconciliation (`reconcileInterruptedDispatchAttempts`)
 *   2. Subscribe to post-commit `dispatch_outbox` notifications (`reviewer.invocation.ready`)
 *   3. Single-flight drain of eligible outbox entries
 *   4. Schedule ONE next-deadline timer for the earliest upcoming watchdog or retry deadline
 *   5. Structured bounded diagnostics on errors (never silently swallowed)
 *
 * Composes `scheduled_pull`, `mcp_events`, `https_webhook` (per-installation registry),
 * and `email_relay` (per-installation registry) into the production runtime.
 */
import type { ServerConfig } from "../config.js";
import type { DatabaseHandle } from "../db/client.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type { EventStore } from "../event-log.js";
import {
  createNotificationDispatchAuthority,
  createReviewerInvocationBroker,
} from "./broker.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import {
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
} from "./event-subscriptions.js";
import { isIsolatedQualificationLoopbackAllowed } from "./outbound-http-policy.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import { ScopedTransportCredentialStore } from "./transport-credentials.js";
import {
  ReviewerTransportConfigRegistry,
  createEmailRelayTransport,
  createHttpEmailSender,
  createHttpsWebhookTransport,
  createMcpEventsTransport,
  createScheduledPullTransport,
  type ReviewerTransportAdapter,
} from "./transports.js";
import { deliverExternalWorkflowEvent, deliverSingleMcpEventRecipient } from "./transports/mcp-events.js";
import { parseExternalWorkflowEvent } from "./external-events.js";
import { buildMetadataOnlyEventPayload } from "./event-subscriptions.js";
import { providerAdapterRegistry } from "./providers/registry.js";
import { EXTERNAL_WORKFLOW_EVENT_OUTBOX_TYPE, eventTypeForProtocol, type ReviewerTransport } from "./types.js";

export interface DispatcherClock {
  now(): Date;
}

export interface ReviewerInvocationDispatcher {
  start(): void;
  stop(): Promise<void>;
  wake(): void;
  tick(now?: Date): Promise<{ processed: number; expired: number }>;
}

const MAX_IDLE_TIMER_MS = 10 * 60_000;
const MIN_TIMER_MS = 250;

export function createReviewerInvocationDispatcher(deps: {
  db: DatabaseHandle;
  outbox: DispatchOutbox;
  config: Pick<ServerConfig, "stateDir" | "webhookAllowedHosts">;
  eventStore?: Pick<EventStore, "appendEvent">;
  extraTransports?: Partial<Record<ReviewerTransport, ReviewerTransportAdapter>>;
  resolveSecret?: (ref: string) => string | undefined;
  /**
   * K18-008: controlled network dependency for production-composition
   * testing. Production never supplies this (real fetch); tests may inject
   * a mock so the REAL dispatcher/broker/outbox/credential path is exercised
   * with only the external network boundary simulated.
   */
  fetchImpl?: typeof fetch;
  /**
   * R23-001: Injectable clock for deterministic testing. Production defaults
   * to live wall-clock evaluation (`() => new Date()`), never freezing a
   * single tick timestamp across asynchronous authority checks.
   */
  clock?: DispatcherClock;
  onError?: (error: unknown) => void;
  /** K19-003: controlled-qualification execution context for the inner
   * broker — supplied only by an authoritative qualification harness,
   * never from remote request data. Production leaves this undefined. */
  qualificationMode?: boolean;
  /** O26-005: Current runtime build identity for promotion subject binding. */
  currentBuildId?: string;
}): ReviewerInvocationDispatcher {
  const clock: DispatcherClock = deps.clock ?? {
    now: () => new Date(),
  };
  const enrollments = new ExternalReviewerEnrollmentStore(deps.db);
  const invocations = new ReviewerInvocationStore(deps.db);
  const transportConfigs = new ReviewerTransportConfigRegistry(deps.db);
  const secrets = new SubscriptionSecretStore(deps.config.stateDir);
  const allowedHosts = deps.config.webhookAllowedHosts ?? [];

  const subscriptions = new ReviewerEventSubscriptionStore(deps.db, enrollments, secrets, {
    allowedCallbackHosts: allowedHosts,
    // Production strictly requires HTTPS. Isolated qualification must declare
    // KONTROL_QUALIFICATION_PROFILE + KONTROL_MCP_EVENTS_ALLOW_LOOPBACK_HTTP=1
    // AND explicitly allowlist the loopback destination in webhookAllowedHosts.
    allowLoopbackHttp: isIsolatedQualificationLoopbackAllowed(allowedHosts),
  });

  const transportCredentials = new ScopedTransportCredentialStore(deps.config.stateDir);

  // K-WAKE-R4-006: Scoped, owner-authorized, destination-bound credential resolution.
  // Unrestricted `process.env[ref]` lookup is FORBIDDEN.
  //
  // K18-004: credential authorization binds to the ADAPTER-DECLARED outbound
  // destination, not the installation's endpointRef. The Slack adapter posts
  // to https://slack.com/api/chat.postMessage, so a Slack installation MUST
  // provision its credential for that origin; the scoped credential store
  // rejects an origin mismatch before any transmission. The webhook
  // transport additionally enforces the deployment egress allowlist against
  // the declared destination (no implicit expansion).
  const httpsWebhookTransport = createHttpsWebhookTransport({
    allowedHosts,
    allowLoopbackHttp: false,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    resolveTarget: (invocation) => {
      if (!invocation.enrollmentId) return undefined;
      const enrollment = enrollments.get(invocation.enrollmentId);
      if (!enrollment?.transportConfigId || enrollment.status !== "active") return undefined;
      const stored = transportConfigs.get(enrollment.transportConfigId);
      if (
        !stored
        || stored.status !== "active"
        || stored.config.kind !== "https_webhook"
        || stored.ownerPrincipalId !== enrollment.ownerPrincipalId
      ) {
        return undefined;
      }
      const providerAdapterId = stored.config.providerAdapterId;
      // K18-004: ask the adapter for its canonical destination BEFORE
      // credential resolution so the authorization origin is the real
      // transmission origin.
      const adapter = providerAdapterRegistry.get(providerAdapterId ?? "generic_webhook");
      const declaredDestination = adapter?.capabilityDestination?.();
      const authorizationTargetUrl = declaredDestination ?? stored.config.endpointRef;
      let credential: string | undefined;
      let credentialGeneration: number | undefined;
      if (deps.resolveSecret) {
        credential = deps.resolveSecret(stored.config.credentialRef);
      } else {
        const scoped = transportCredentials.resolveForDispatch({
          credentialRef: stored.config.credentialRef,
          ownerPrincipalId: stored.ownerPrincipalId,
          transportConfigId: stored.id,
          providerAdapterId,
          targetUrl: authorizationTargetUrl,
        });
        if (!scoped.ok) return undefined;
        credential = scoped.secretValue;
        credentialGeneration = scoped.reference.generation;
      }
      if (!credential) return undefined;
      // K17-011: Slack installations carry their validated channel/thread
      // binding into provider request preparation; other providers keep an
      // empty installation configuration.
      const installationConfiguration = providerAdapterId === "slack_notification"
        ? (() => {
          const slackConfig = stored.config as unknown as Record<string, unknown>;
          const cfg: Record<string, unknown> = {
            slackTeamId: slackConfig.slackTeamId,
            channelId: slackConfig.channelId,
            credentialRef: stored.config.credentialRef,
            triggerMode: slackConfig.triggerMode,
          };
          if (typeof slackConfig.threadTs === "string") cfg.threadTs = slackConfig.threadTs;
          return cfg;
        })()
        : {};
      return {
        endpointUrl: stored.config.endpointRef,
        authHeader: credential.startsWith("Bearer ") ? credential : `Bearer ${credential}`,
        providerAdapterId,
        credentialRefId: stored.config.credentialRef,
        installationConfiguration,
        ...(credentialGeneration !== undefined ? { credentialGeneration } : {}),
      };
    },
  });

  // Production Email relay adapter (K-WAKE-R5-015: explicitly supports the single
  // global relay profile `"global"` / `"default"` and fails closed on unknown profile IDs).
  const emailRelayTransport = createEmailRelayTransport({
    sendEmail: async (message) => {
      const apiUrl = process.env.KONTROL_EMAIL_RELAY_API_URL?.trim();
      const fromAddress = process.env.KONTROL_EMAIL_RELAY_FROM?.trim() || "kontrol@localhost";
      if (!apiUrl) {
        return {
          ok: false,
          ambiguous: false,
          retryable: false,
          reason: "Email relay API endpoint (KONTROL_EMAIL_RELAY_API_URL) is not configured.",
        };
      }
      const sender = createHttpEmailSender({
        apiUrl,
        allowedHosts,
        allowLoopbackHttp: false,
        resolveApiKey: () => process.env.KONTROL_EMAIL_RELAY_API_KEY?.trim(),
        fromAddress,
        defaultRecipient: message.to ?? "",
      });
      return sender(message);
    },
    resolveRecipient: (invocation) => {
      if (!invocation.enrollmentId) return undefined;
      const enrollment = enrollments.get(invocation.enrollmentId);
      if (!enrollment?.transportConfigId) return undefined;
      const stored = transportConfigs.get(enrollment.transportConfigId);
      if (!stored || stored.status !== "active" || stored.config.kind !== "email_relay") return undefined;
      // K-WAKE-R6-015: Fail closed if an unsupported deliveryProfileId is configured.
      if (stored.config.deliveryProfileId !== "global") return undefined;
      return stored.config.recipientRef;
    },
  });

  const broker = createReviewerInvocationBroker({
    db: deps.db,
    invocations,
    dispatchOutbox: deps.outbox,
    eventStore: deps.eventStore,
    resolveCredentialGeneration: (refId) => transportCredentials.getReference(refId)?.generation,
    ...(deps.currentBuildId ? { currentBuildId: deps.currentBuildId } : {}),
    clock: () => clock.now(),
    qualificationMode: deps.qualificationMode === true ? true : undefined,
    transports: {
      scheduled_pull: createScheduledPullTransport(),
      mcp_events: createMcpEventsTransport({ subscriptions, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) }),
      https_webhook: httpsWebhookTransport,
      email_relay: emailRelayTransport,
      ...deps.extraTransports,
    },
  });

  let nextTimer: NodeJS.Timeout | undefined;
  let unsubscribeOutbox: (() => void) | undefined;
  let inFlight: Promise<unknown> | undefined;
  let drainRequestedWhileInFlight = false;
  let stopped = false;

  const workerId = `reviewer-invocation-dispatcher:${process.pid}`;
  const leaseMs = 60_000;

  const DISPATCHER_OUTBOX_EVENT_TYPES = [
    "reviewer.invocation.ready",
    "reviewer.event_recipient.retry",
    EXTERNAL_WORKFLOW_EVENT_OUTBOX_TYPE,
  ];

  function scheduleNextDeadline(overrideDelayMs?: number, now = clock.now()): void {
    if (stopped) return;
    if (nextTimer) {
      clearTimeout(nextTimer);
      nextTimer = undefined;
    }
    // T-006 & R21-002: one timer at the EARLIEST actionable deadline across a
    // caller-provided override, the next eligible outbox retry, the
    // invocation watchdog, the next due quota-suspension (K17-014), and the
    // next actionable recipient retry deadline (never expired historical rows).
    let earliestMs: number | undefined = overrideDelayMs !== undefined
      ? now.getTime() + overrideDelayMs
      : undefined;
    const retryAtMs = deps.outbox.earliestPendingAvailableAtMs(DISPATCHER_OUTBOX_EVENT_TYPES);
    if (retryAtMs !== undefined && (earliestMs === undefined || retryAtMs < earliestMs)) {
      earliestMs = retryAtMs;
    }
    const watchdogDeadlineMs = invocations.getNextWatchdogDeadlineMs();
    if (watchdogDeadlineMs !== undefined && (earliestMs === undefined || watchdogDeadlineMs < earliestMs)) {
      earliestMs = watchdogDeadlineMs;
    }
    // K17-014: the next quota-suspended eligible retry also arms the timer.
    const quotaEligibleMs = deps.outbox.earliestSuspendedEligibleAtMs?.("reviewer.invocation.ready", "blocked_quota:");
    if (quotaEligibleMs !== undefined && (earliestMs === undefined || quotaEligibleMs < earliestMs)) {
      earliestMs = quotaEligibleMs;
    }
    // R21-002: earliest actionable recipient retry deadline backed by a live invocation & active subscription.
    const subRetryMs = subscriptions.getEarliestRetryEligibleAtMs(now);
    if (subRetryMs !== undefined && (earliestMs === undefined || subRetryMs < earliestMs)) {
      earliestMs = subRetryMs;
    }
    if (earliestMs === undefined) return;
    const delayMs = Math.max(MIN_TIMER_MS, Math.min(earliestMs - now.getTime(), MAX_IDLE_TIMER_MS));
    nextTimer = setTimeout(() => {
      nextTimer = undefined;
      triggerDrain();
    }, Math.max(0, delayMs));
    nextTimer.unref();
  }

  function reportError(error: unknown): void {
    if (deps.onError) {
      deps.onError(error);
      return;
    }
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[kontrol] reviewer-invocation-dispatcher error: ${msg.slice(0, 300)}`);
  }

  /**
   * R23-003: Check `rescheduleRecipientRetry()` CAS result before completing
   * an outbox obligation. Commits successful reschedules atomically with
   * outbox completion; on CAS conflict, reloads authoritative state and proves
   * the obligation is obsolete, superseded, already durably scheduled, or
   * recovers/retains the outbox obligation.
   */
  function completeOrRecoverCooldownReschedule(params: {
    claim: { eventId: string; claimOwner: string; claimToken: string };
    invocationId: string;
    subscriptionId: string;
    eventId: string;
    expectedRevision: number;
    expectedCallbackGeneration: number;
    retryAt: string;
    retryMs: number;
    effectiveLifetimeMs: number;
    reason?: string;
    now: Date;
  }): void {
    const {
      claim,
      invocationId,
      subscriptionId,
      eventId,
      expectedRevision,
      expectedCallbackGeneration,
      retryAt,
      retryMs,
      effectiveLifetimeMs,
      reason,
      now: currentNow,
    } = params;

    if (!Number.isFinite(retryMs) || retryMs >= effectiveLifetimeMs) {
      deps.outbox.markCompleted(claim);
      return;
    }

    const attemptRescheduleAndComplete = (rev: number): boolean => {
      return deps.db.sqlite.transaction(() => {
        const res = subscriptions.rescheduleRecipientRetry({
          invocationId,
          subscriptionId,
          eventId,
          expectedRevision: rev,
          expectedCallbackGeneration,
          retryAt,
          reason,
          now: currentNow,
        });
        if (!res.updated) return false;
        deps.outbox.markCompleted(claim);
        return true;
      })();
    };

    if (attemptRescheduleAndComplete(expectedRevision)) {
      scheduleNextDeadline(Math.max(100, retryMs - currentNow.getTime()), currentNow);
      return;
    }

    // CAS conflict: reload authoritative state and prove disposition before completing.
    const freshInv = invocations.get(invocationId);
    const freshSub = subscriptions.getSubscription(subscriptionId);
    const freshDlv = subscriptions.getRecipientDispatchState(invocationId, subscriptionId, eventId);
    const nowMs = currentNow.getTime();

    const invocationTerminal =
      !freshInv
      || freshInv.transport !== "mcp_events"
      || !["pending", "dispatched", "accepted"].includes(freshInv.state)
      || (freshInv.pickupDeadlineAt !== undefined && nowMs >= Date.parse(freshInv.pickupDeadlineAt))
      || (freshInv.maxLifetimeAt !== undefined && nowMs >= Date.parse(freshInv.maxLifetimeAt));
    if (invocationTerminal) {
      deps.outbox.markCompleted(claim);
      return;
    }

    const recipientTerminal =
      !freshDlv
      || freshDlv.state === "accepted"
      || freshDlv.state === "uncertain"
      || freshDlv.state === "dispatch_boundary_crossed";
    if (recipientTerminal) {
      deps.outbox.markCompleted(claim);
      return;
    }

    const generationOrSubSuperseded =
      !freshSub
      || freshSub.status !== "active"
      || freshSub.health.health === "quarantined"
      || Date.parse(freshSub.expiresAt) <= nowMs
      || freshSub.callbackGeneration !== expectedCallbackGeneration
      || freshDlv.callbackGeneration !== expectedCallbackGeneration;
    if (generationOrSubSuperseded) {
      deps.outbox.markCompleted(claim);
      return;
    }

    const existingDeadlineMs = freshDlv.nextEligibleAt ? Date.parse(freshDlv.nextEligibleAt) : NaN;
    if (Number.isFinite(existingDeadlineMs) && existingDeadlineMs > nowMs) {
      // Another durable retry deadline is already preserved.
      deps.outbox.markCompleted(claim);
      scheduleNextDeadline(Math.max(100, existingDeadlineMs - nowMs), currentNow);
      return;
    }

    // Recipient still requires retry, same callback generation, live invocation/subscription,
    // but no future deadline exists: attempt one recovery CAS against the reloaded revision.
    if (attemptRescheduleAndComplete(freshDlv.revision)) {
      scheduleNextDeadline(Math.max(100, retryMs - nowMs), currentNow);
      return;
    }

    // Could not durably preserve retry deadline: retain the outbox obligation for recovery.
    deps.outbox.markFailed(
      claim,
      "Cooldown reschedule CAS failed without proving obsolescence or existing durable retry deadline.",
      5_000,
    );
    scheduleNextDeadline(5_000, currentNow);
  }

  async function tick(explicitNow?: Date): Promise<{ processed: number; expired: number }> {
    if (stopped) return { processed: 0, expired: 0 };
    // R23-001: Never freeze a single tick timestamp across asynchronous drains
    // in production. When an explicit timestamp is not forced by a legacy test
    // caller, every step evaluates live `clock.now()`.
    const currentNow = (): Date => explicitNow ?? clock.now();
    // K18-001/K18-002: quota recovery is the ONLY automatic timed recovery,
    // and it transitions the INVOCATION (canonical recoverFromBlocker CAS)
    // together with its outbox obligation — never the outbox row alone. A
    // blocked invocation whose outbox outlives it surfaces as a blocked
    // dispatch outcome (K18-001 broker split), never as a completed no-op.
    try {
      const sweepNow = currentNow();
      const nowIso = sweepNow.toISOString();
      // K19-001: reconcile terminal aggregates OUT of the due set first so
      // they cannot obstruct recovery of live work.
      deps.outbox.reconcileTerminalQuotaRows?.("reviewer.invocation.ready", nowIso);
      // K19-001: EXACT per-row atomic recovery — the invocation CAS and its
      // OWN outbox row commit or roll back together. No independent
      // resumeSuspendedDue(limit=1) selection, so recovering invocation B
      // can never resume invocation A's obligation.
      const dueRows = deps.outbox.dueQuotaBlockedRows?.(
        "reviewer.invocation.ready",
        nowIso,
      ) ?? [];
      for (const row of dueRows) {
        try {
          invocations.recoverDueQuotaDispatch({
            invocationId: row.aggregateId,
            outboxId: row.id,
            now: sweepNow,
          });
        } catch (recoveryError) {
          reportError(recoveryError);
        }
      }
      // R22-001: Atomically consume due actionable recipient retry deadlines AND
      // enqueue their durable `reviewer.event_recipient.retry` outbox obligations
      // in the SAME SQLite transaction (if enqueue fails, deadline consumption
      // rolls back so no retry work can be lost).
      subscriptions.consumeDueRecipientRetries({
        now: sweepNow,
        enqueueRecipientRetry: (obligation) => {
          deps.outbox.enqueue({
            eventType: "reviewer.event_recipient.retry",
            aggregateId: `${obligation.invocationId}:${obligation.subscriptionId}`,
            aggregateRevision: obligation.expectedDeliveryRevision,
            payload: {
              deliveryId: obligation.deliveryId,
              invocationId: obligation.invocationId,
              eventId: obligation.eventId,
              subscriptionId: obligation.subscriptionId,
              expectedDeliveryRevision: obligation.expectedDeliveryRevision,
              expectedCallbackGeneration: obligation.expectedCallbackGeneration,
            },
          });
        },
      });
    } catch (error) {
      reportError(error);
    }
    let processed = 0;
    for (let i = 0; i < 10; i++) {
      if (stopped) break;
      const item = deps.outbox.claimNext(workerId, leaseMs, DISPATCHER_OUTBOX_EVENT_TYPES);
      if (!item || !item.claimToken) break;
      const claim = { eventId: item.id, claimOwner: workerId, claimToken: item.claimToken };
      const itemNow = currentNow();

      // O27-002: Deliver typed external workflow event envelopes (lifecycle &
      // exception observations) to matching verified MCP Event subscriptions
      // without creating synthetic reviewer invocations.
      if (item.eventType === EXTERNAL_WORKFLOW_EVENT_OUTBOX_TYPE) {
        try {
          const parsedEvent = parseExternalWorkflowEvent(item.payload);
          if (!parsedEvent) {
            deps.outbox.markCompleted(claim);
            processed++;
            continue;
          }
          const outcome = await deliverExternalWorkflowEvent({
            subscriptions,
            event: parsedEvent,
            now: itemNow,
            fetchImpl: deps.fetchImpl,
          });
          processed++;
          if (outcome.status === "partial_retryable" || outcome.status === "retryable") {
            const delayMs = outcome.earliestRetryAtMs !== undefined
              ? Math.max(1_000, outcome.earliestRetryAtMs - currentNow().getTime())
              : 10_000;
            deps.outbox.markFailed(
              claim,
              outcome.lastError ?? `External workflow event ${parsedEvent.eventType} delivery incomplete`,
              delayMs,
            );
          } else {
            deps.outbox.markCompleted(claim);
          }
        } catch (error) {
          reportError(error);
          deps.outbox.markFailed(claim, error instanceof Error ? error.message : String(error), 15_000);
        }
        continue;
      }

      // R21-003/004 & R22-002/003/004/006: Narrow targeted recipient retry obligation.
      // Uses canonical notification dispatch authority, enforces callback generation
      // and live cooldowns, and never resets the invocation to `pending`.
      if (item.eventType === "reviewer.event_recipient.retry") {
        try {
          const payload = (item.payload ?? {}) as {
            deliveryId?: string;
            invocationId?: string;
            eventId?: string;
            subscriptionId?: string;
            expectedDeliveryRevision?: number;
            expectedCallbackGeneration?: number;
          };
          const invId = typeof payload.invocationId === "string" ? payload.invocationId.trim() : "";
          const subId = typeof payload.subscriptionId === "string" ? payload.subscriptionId.trim() : "";
          const expectedRev = typeof payload.expectedDeliveryRevision === "number" ? payload.expectedDeliveryRevision : undefined;
          const inv = invId ? invocations.get(invId) : undefined;
          const sub = subId ? subscriptions.getSubscription(subId) : undefined;
          const expectedEventId = inv ? `evt_${inv.id}_e${inv.routeEpoch}` : "";
          const eventId = typeof payload.eventId === "string" && payload.eventId.trim() ? payload.eventId.trim() : expectedEventId;

          const invocationEligible = Boolean(
            inv
            && inv.transport === "mcp_events"
            && ["pending", "dispatched", "accepted"].includes(inv.state)
            && eventId === expectedEventId
            && (!inv.pickupDeadlineAt || itemNow.getTime() < Date.parse(inv.pickupDeadlineAt))
            && (!inv.maxLifetimeAt || itemNow.getTime() < Date.parse(inv.maxLifetimeAt)),
          );
          const subEligible = Boolean(
            sub
            && sub.status === "active"
            && sub.health.health !== "quarantined"
            && Date.parse(sub.expiresAt) > itemNow.getTime()
            && (!inv?.enrollmentId || sub.enrollmentId === inv.enrollmentId),
          );

          if (!invocationEligible || !subEligible || expectedRev === undefined || !inv || !sub) {
            deps.outbox.markCompleted(claim);
            processed++;
            continue;
          }

          const currentDelivery = subscriptions.getRecipientDispatchState(inv.id, sub.id, eventId);
          const expectedCallbackGen = typeof payload.expectedCallbackGeneration === "number"
            ? payload.expectedCallbackGeneration
            : (currentDelivery?.callbackGeneration ?? sub.callbackGeneration);

          // R22-006: Never silently migrate an old retry obligation across callback generations.
          if (sub.callbackGeneration !== expectedCallbackGen || (currentDelivery && currentDelivery.callbackGeneration !== expectedCallbackGen)) {
            deps.outbox.markCompleted(claim);
            processed++;
            continue;
          }

          // Compute effective remaining lifetime ceiling for cooldown bounding.
          const lifetimeCeilings = [
            inv.pickupDeadlineAt ? Date.parse(inv.pickupDeadlineAt) : Infinity,
            inv.maxLifetimeAt ? Date.parse(inv.maxLifetimeAt) : Infinity,
          ].filter((t) => Number.isFinite(t));
          const effectiveLifetimeMs = lifetimeCeilings.length > 0 ? Math.min(...lifetimeCeilings) : Infinity;

          // R22-003 & R23-003: Check BOTH subscription and recipient cooldowns BEFORE sending.
          const subCooldownMs = sub.health.retryEligibleAt ? Date.parse(sub.health.retryEligibleAt) : NaN;
          const dlvCooldownMs = currentDelivery?.nextEligibleAt ? Date.parse(currentDelivery.nextEligibleAt) : NaN;
          const activeCooldownMs = Math.max(
            Number.isFinite(subCooldownMs) ? subCooldownMs : -Infinity,
            Number.isFinite(dlvCooldownMs) ? dlvCooldownMs : -Infinity,
          );
          if (Number.isFinite(activeCooldownMs) && activeCooldownMs > itemNow.getTime()) {
            completeOrRecoverCooldownReschedule({
              claim,
              invocationId: inv.id,
              subscriptionId: sub.id,
              eventId,
              expectedRevision: expectedRev,
              expectedCallbackGeneration: expectedCallbackGen,
              retryAt: new Date(activeCooldownMs).toISOString(),
              retryMs: activeCooldownMs,
              effectiveLifetimeMs,
              reason: "Deferred due to active subscription/recipient cooldown.",
              now: itemNow,
            });
            processed++;
            continue;
          }

          // Load live enrollment generation + credential generation for canonical authority fencing.
          const enr = inv.enrollmentId ? enrollments.get(inv.enrollmentId) : undefined;
          const revalidateAuthority = createNotificationDispatchAuthority({
            db: deps.db,
            invocations,
            invocationId: inv.id,
            eventId,
            subscriptionId: sub.id,
            expectedRouteEpoch: inv.routeEpoch,
            expectedEnrollmentGeneration: enr?.generation,
            expectedCredentialGeneration: enr?.credentialGeneration,
            expectedSubscriptionRevision: sub.revision,
            expectedCallbackGeneration: expectedCallbackGen,
            expectedDeliveryRevision: expectedRev,
            outboxClaim: claim,
            nowProvider: () => currentNow(),
          });

          // Initial authority check before constructing network request
          const preAuth = revalidateAuthority();
          if (!preAuth.ok) {
            if (preAuth.code === "recipient_cooldown_active" && preAuth.retryAt) {
              const retryMs = Date.parse(preAuth.retryAt);
              completeOrRecoverCooldownReschedule({
                claim,
                invocationId: inv.id,
                subscriptionId: sub.id,
                eventId,
                expectedRevision: expectedRev,
                expectedCallbackGeneration: expectedCallbackGen,
                retryAt: preAuth.retryAt,
                retryMs,
                effectiveLifetimeMs,
                reason: preAuth.reason,
                now: currentNow(),
              });
            } else {
              deps.outbox.markCompleted(claim);
            }
            processed++;
            continue;
          }

          const eventType = eventTypeForProtocol(inv.protocol);
          const body = JSON.stringify(buildMetadataOnlyEventPayload(eventType, inv, eventId));
          const result = await deliverSingleMcpEventRecipient({
            subscriptions,
            invocation: inv,
            sub,
            eventId,
            body,
            timestamp: currentNow().toISOString(),
            expectation: { kind: "existing", revision: expectedRev, expectedState: "failed" },
            expectedCallbackGeneration: expectedCallbackGen,
            requireAuthorityContext: true,
            nowProvider: () => currentNow(),
            context: {
              attemptId: `rcpt_${item.id}`,
              attemptNumber: (currentDelivery?.attemptCount ?? 0) + 1,
              dispatchIdempotencyKey: `rcpt_${inv.id}_${sub.id}_${expectedRev}`,
              revalidateAuthority,
            },
            fetchImpl: deps.fetchImpl,
          });
          processed++;
          const postSendNow = currentNow();
          if (result.kind === "accepted" && (inv.state === "pending" || inv.state === "dispatched")) {
            invocations.markAccepted(inv.id, {
              transport: "mcp_events",
              attemptedAt: postSendNow.toISOString(),
              httpStatus: result.httpStatus ?? 200,
              detail: `Targeted recipient recovery succeeded for subscription ${sub.id}.`,
            }, postSendNow);
          }

          // R22-003 & R23-003: If a cooldown was imposed between initial check and beforeSend,
          // reschedule the exact durable obligation and verify CAS before completing this outbox item.
          if (result.kind === "cooldown_deferred" && result.retryAt) {
            const retryMs = Date.parse(result.retryAt);
            completeOrRecoverCooldownReschedule({
              claim,
              invocationId: inv.id,
              subscriptionId: sub.id,
              eventId,
              expectedRevision: expectedRev,
              expectedCallbackGeneration: expectedCallbackGen,
              retryAt: result.retryAt,
              retryMs,
              effectiveLifetimeMs,
              reason: result.reason,
              now: postSendNow,
            });
            continue;
          }

          // R22-004: Before completing the consumed outbox obligation, verify it
          // reached a terminal state, explicit configuration blocker, obsolete/fenced
          // authority, OR a retryable failure WITH a persisted future retryAt!
          const hasValidDisposition =
            result.kind === "accepted"
            || result.kind === "failed_quarantined"
            || result.kind === "failed_terminal"
            || result.kind === "blocked_configuration"
            || result.kind === "uncertain"
            || result.kind === "fence_changed"
            || result.kind === "invocation_authority_error"
            || result.kind === "sub_pre_send_error"
            || (result.kind === "failed_retryable" && Boolean(result.retryAt));
          if (hasValidDisposition) {
            deps.outbox.markCompleted(claim);
          } else {
            deps.outbox.markFailed(
              claim,
              `Recipient retry returned retryable disposition without durable retryAt (kind=${result.kind}, code=${result.code ?? "none"}).`,
              15_000,
            );
            scheduleNextDeadline(15_000, postSendNow);
          }
        } catch (error) {
          reportError(error);
          deps.outbox.markFailed(claim, error instanceof Error ? error.message : String(error), 15_000);
          scheduleNextDeadline(15_000, currentNow());
        }
        continue;
      }

      const invocationId = typeof item.payload?.invocationId === "string"
        ? item.payload.invocationId
        : item.aggregateId;
      try {
        // K18-002: a FRESH outbox obligation for an auth-blocked invocation
        // is the correction-driven recovery signal (verified
        // credential/configuration correction followed by an explicit
        // re-drive). Recover the invocation through the canonical CAS before
        // dispatching; the timed sweep NEVER touches blocked_auth rows.
        const preDispatch = invocations.get(invocationId);
        if (preDispatch?.state === "blocked_auth") {
          invocations.recoverFromBlocker(invocationId, "blocked_auth", undefined);
        }
        const { outcome } = await broker.dispatch(invocationId, itemNow, item.claimToken);
        processed++;
        if (outcome.status === "accepted" || outcome.status === "dispatched" || outcome.status === "no_op_pull") {
          deps.outbox.markCompleted(claim);
        } else if (outcome.status === "blocked_quota") {
          // K18-003/K19-002: honor the provider's authoritative cooldown
          // EXACTLY — bounded only by the invocation's OWN effective lifetime
          // (earliest of pickup deadline and max lifetime), never shortened.
          // A cooldown beyond the remaining lifetime does NOT advance the
          // shared watchdog clock: the invocation is dispositioned with a
          // distinct blocker and the ordinary watchdog expires it at the REAL
          // current time — other providers' live work is never touched.
          const invocation = invocations.get(invocationId);
          const deadlines = [invocation?.pickupDeadlineAt, invocation?.maxLifetimeAt]
            .filter((v): v is string => typeof v === "string" && Number.isFinite(Date.parse(v)))
            .map((v) => Date.parse(v));
          const invocationDeadlineMs = deadlines.length > 0 ? Math.min(...deadlines) : undefined;
          let eligibleAtMs = Date.parse(outcome.retryAt ?? new Date(Date.now() + 5 * 60_000).toISOString());
          if (invocationDeadlineMs !== undefined && eligibleAtMs >= invocationDeadlineMs) {
            deps.outbox.markCompleted(claim);
            // K19-002: per-invocation disposition — no shared future-clock
            // sweep. The blocked invocation waits for natural expiry.
            invocations.expireInvocationForQuotaCooldown?.({
              invocationId,
              cooldownEligibleAtMs: eligibleAtMs,
            });
            continue;
          }
          // Minimum delay + bounded jitter prevents repeated immediate
          // quota retries when a provider does not supply Retry-After.
          eligibleAtMs = Math.max(eligibleAtMs, Date.now() + 30_000 + Math.floor(Math.random() * 30_000));
          deps.outbox.markSuspendedUntil(
            claim,
            `blocked_quota:${outcome.code}`,
            new Date(eligibleAtMs).toISOString(),
          );
        } else if (outcome.status === "delivery_uncertain") {
          // K20-OBS-2.1: Wake delivery uncertainty suspends outbox retries
          // without blocking authorized pickup on the invocation itself.
          deps.outbox.markSuspended(claim, `delivery_uncertain:${outcome.code}`);
        } else if (outcome.status === "blocked_auth" || outcome.status === "uncertain") {
          deps.outbox.markSuspended(claim, `${outcome.status}:${outcome.code}`);
        } else if (outcome.status === "failed" && outcome.retryable) {
          const defaultDelayMs = Math.min(300_000, 5_000 * Math.pow(2, Math.min(6, item.failureCount)));
          const parsedRetryAtMs = outcome.retryAt ? Date.parse(outcome.retryAt) : NaN;
          const delayMs = Number.isFinite(parsedRetryAtMs)
            ? Math.max(MIN_TIMER_MS, Math.min(300_000, parsedRetryAtMs - Date.now()))
            : defaultDelayMs;
          deps.outbox.markFailed(claim, outcome.reason, delayMs);
          scheduleNextDeadline(delayMs);
        } else {
          deps.outbox.markCompleted(claim);
        }
      } catch (error) {
        reportError(error);
        const msg = error instanceof Error ? error.message : String(error);
        deps.outbox.markFailed(claim, msg, 15_000);
        scheduleNextDeadline(15_000);
      }
    }
    const endNow = currentNow();
    const { expiredIds } = broker.sweepWatchdogs(endNow);
    scheduleNextDeadline(undefined, endNow);
    return { processed, expired: expiredIds.length };
  }

  function triggerDrain(): void {
    if (stopped) return;
    if (inFlight) {
      drainRequestedWhileInFlight = true;
      return;
    }
    inFlight = tick()
      .catch((err) => reportError(err))
      .finally(() => {
        inFlight = undefined;
        if (drainRequestedWhileInFlight && !stopped) {
          drainRequestedWhileInFlight = false;
          triggerDrain();
        }
      });
  }

  return {
    start() {
      if (stopped || unsubscribeOutbox) return;
      // 1. Startup reconciliation for interrupted dispatch attempts (K-WAKE-R2-009).
      try {
        broker.reconcileStartup();
      } catch (error) {
        reportError(error);
      }
      // 2. Subscribe to post-commit outbox notifications (K-WAKE-R2-016).
      if (typeof deps.outbox.subscribe === "function") {
        unsubscribeOutbox = deps.outbox.subscribe(() => {
          triggerDrain();
        }, DISPATCHER_OUTBOX_EVENT_TYPES);
      }
      // 3. Initial drain + next-deadline scheduling.
      triggerDrain();
    },
    wake() {
      triggerDrain();
    },
    async stop() {
      stopped = true;
      if (unsubscribeOutbox) {
        unsubscribeOutbox();
        unsubscribeOutbox = undefined;
      }
      if (nextTimer) {
        clearTimeout(nextTimer);
        nextTimer = undefined;
      }
      if (inFlight) {
        await inFlight.catch(() => undefined);
      }
    },
    tick,
  };
}
