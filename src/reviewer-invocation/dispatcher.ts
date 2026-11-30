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
import { createReviewerInvocationBroker } from "./broker.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import {
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
} from "./event-subscriptions.js";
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
import type { ReviewerTransport } from "./types.js";

export interface ReviewerInvocationDispatcher {
  start(): void;
  stop(): Promise<void>;
  wake(): void;
  tick(): Promise<{ processed: number; expired: number }>;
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
  onError?: (error: unknown) => void;
}): ReviewerInvocationDispatcher {
  const enrollments = new ExternalReviewerEnrollmentStore(deps.db);
  const invocations = new ReviewerInvocationStore(deps.db);
  const transportConfigs = new ReviewerTransportConfigRegistry(deps.db);
  const secrets = new SubscriptionSecretStore(deps.config.stateDir);
  const allowedHosts = deps.config.webhookAllowedHosts ?? [];

  const subscriptions = new ReviewerEventSubscriptionStore(deps.db, enrollments, secrets, {
    allowedCallbackHosts: allowedHosts,
    allowLoopbackHttp: false,
  });

  const transportCredentials = new ScopedTransportCredentialStore(deps.config.stateDir);

  // K-WAKE-R4-006: Scoped, owner-authorized, destination-bound credential resolution.
  // Unrestricted `process.env[ref]` lookup is FORBIDDEN.
  const httpsWebhookTransport = createHttpsWebhookTransport({
    allowedHosts,
    allowLoopbackHttp: false,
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
      let credential: string | undefined;
      let credentialGeneration: number | undefined;
      if (deps.resolveSecret) {
        credential = deps.resolveSecret(stored.config.credentialRef);
      } else {
        const scoped = transportCredentials.resolveForDispatch({
          credentialRef: stored.config.credentialRef,
          ownerPrincipalId: stored.ownerPrincipalId,
          transportConfigId: stored.id,
          providerAdapterId: stored.config.providerAdapterId,
          targetUrl: stored.config.endpointRef,
        });
        if (!scoped.ok) return undefined;
        credential = scoped.secretValue;
        credentialGeneration = scoped.reference.generation;
      }
      if (!credential) return undefined;
      // K17-011: Slack installations carry their validated channel/thread
      // binding into provider request preparation; other providers keep an
      // empty installation configuration.
      const installationConfiguration = stored.config.providerAdapterId === "slack_notification"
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
        providerAdapterId: stored.config.providerAdapterId,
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
    transports: {
      scheduled_pull: createScheduledPullTransport(),
      mcp_events: createMcpEventsTransport({ subscriptions }),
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

  function scheduleNextDeadline(overrideDelayMs?: number): void {
    if (stopped) return;
    if (nextTimer) {
      clearTimeout(nextTimer);
      nextTimer = undefined;
    }
    // T-006: one timer at the EARLIEST authoritative deadline across a
    // caller-provided override, the next eligible outbox retry, the
    // invocation watchdog, and the next due quota-suspension (K17-014).
    // A later watchdog can never overwrite (or erase) an earlier retry.
    let earliestMs: number | undefined = overrideDelayMs !== undefined
      ? Date.now() + overrideDelayMs
      : undefined;
    const retryAtMs = deps.outbox.earliestPendingAvailableAtMs(["reviewer.invocation.ready"]);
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
    if (earliestMs === undefined) return;
    const delayMs = Math.max(MIN_TIMER_MS, Math.min(earliestMs - Date.now(), MAX_IDLE_TIMER_MS));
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

  async function tick(): Promise<{ processed: number; expired: number }> {
    if (stopped) return { processed: 0, expired: 0 };
    // K17-014: before claiming, move quota-suspended rows whose provider
    // deadline elapsed back to pending so they rejoin this drain.
    try {
      deps.outbox.resumeSuspendedDue("reviewer.invocation.ready", new Date().toISOString());
    } catch (error) {
      reportError(error);
    }
    let processed = 0;
    for (let i = 0; i < 10; i++) {
      if (stopped) break;
      const item = deps.outbox.claimNext(workerId, leaseMs, ["reviewer.invocation.ready"]);
      if (!item || !item.claimToken) break;
      const claim = { eventId: item.id, claimOwner: workerId, claimToken: item.claimToken };
      const invocationId = typeof item.payload?.invocationId === "string"
        ? item.payload.invocationId
        : item.aggregateId;
      try {
        const { outcome } = await broker.dispatch(invocationId, new Date(), item.claimToken);
        processed++;
        if (outcome.status === "accepted" || outcome.status === "dispatched" || outcome.status === "no_op_pull") {
          deps.outbox.markCompleted(claim);
        } else if (outcome.status === "blocked_quota") {
          // K17-014: durable quota recovery — suspend until the
          // provider-instructed deadline (bounded to 1h) instead of leaving
          // the invocation to an operator. Authority and installation are
          // revalidated at the next dispatch.
          const quotaRetryAt = outcome.retryAt ?? new Date(Date.now() + 5 * 60_000).toISOString();
          const capped = Date.parse(quotaRetryAt) <= Date.now() + 60 * 60_000
            ? quotaRetryAt
            : new Date(Date.now() + 60 * 60_000).toISOString();
          deps.outbox.markSuspendedUntil(claim, `blocked_quota:${outcome.code}`, capped);
        } else if (outcome.status === "blocked_auth" || outcome.status === "uncertain") {
          deps.outbox.markSuspended(claim, `${outcome.status}:${outcome.code}`);
        } else if (outcome.status === "failed" && outcome.retryable) {
          const delayMs = Math.min(300_000, 5_000 * Math.pow(2, Math.min(6, item.failureCount)));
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
    const { expiredIds } = broker.sweepWatchdogs();
    scheduleNextDeadline();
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
        }, ["reviewer.invocation.ready"]);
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
