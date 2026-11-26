/**
 * Outbox-backed external reviewer invocation dispatcher & watchdog loop
 * (K-WAKE-003, K-WAKE-004, K-WAKE-005).
 *
 * Drains `reviewer.invocation.ready` entries from Kontrol's existing
 * `dispatch_outbox`, invokes the configured transport adapter, updates
 * `reviewer_invocations` receipts, and runs periodic watchdog sweeps.
 */
import type { ServerConfig } from "../config.js";
import type { DatabaseHandle } from "../db/client.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import { createReviewerInvocationBroker } from "./broker.js";
import { ExternalReviewerEnrollmentStore } from "./enrollment-store.js";
import {
  ReviewerEventSubscriptionStore,
  SubscriptionSecretStore,
} from "./event-subscriptions.js";
import { ReviewerInvocationStore } from "./invocation-store.js";
import {
  createMcpEventsTransport,
  createScheduledPullTransport,
  type ReviewerTransportAdapter,
} from "./transports.js";
import type { ReviewerTransport } from "./types.js";

export interface ReviewerInvocationDispatcher {
  start(): void;
  stop(): Promise<void>;
  tick(): Promise<{ processed: number; expired: number }>;
}

export function createReviewerInvocationDispatcher(deps: {
  db: DatabaseHandle;
  outbox: DispatchOutbox;
  config: Pick<ServerConfig, "stateDir" | "webhookAllowedHosts">;
  extraTransports?: Partial<Record<ReviewerTransport, ReviewerTransportAdapter>>;
  pollIntervalMs?: number;
}): ReviewerInvocationDispatcher {
  const enrollments = new ExternalReviewerEnrollmentStore(deps.db);
  const invocations = new ReviewerInvocationStore(deps.db);
  const secrets = new SubscriptionSecretStore(deps.config.stateDir);
  const subscriptions = new ReviewerEventSubscriptionStore(deps.db, enrollments, secrets, {
    allowedCallbackHosts: deps.config.webhookAllowedHosts ?? [],
  });
  const broker = createReviewerInvocationBroker({
    invocations,
    dispatchOutbox: deps.outbox,
    transports: {
      scheduled_pull: createScheduledPullTransport(),
      mcp_events: createMcpEventsTransport({ subscriptions }),
      ...deps.extraTransports,
    },
  });

  const pollMs = deps.pollIntervalMs ?? 5_000;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<unknown> | undefined;
  let stopped = false;

  const workerId = `reviewer-invocation-dispatcher:${process.pid}`;
  const leaseMs = 60_000;

  async function tick(): Promise<{ processed: number; expired: number }> {
    if (stopped) return { processed: 0, expired: 0 };
    deps.outbox.reapExpiredClaims(leaseMs);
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
        const { outcome } = await broker.dispatch(invocationId);
        processed++;
        if (outcome.status === "accepted" || outcome.status === "dispatched" || outcome.status === "no_op_pull") {
          deps.outbox.markCompleted(claim);
        } else if (outcome.status === "blocked_quota" || outcome.status === "blocked_auth" || outcome.status === "uncertain") {
          deps.outbox.markSuspended(claim, `${outcome.status}:${outcome.code}`);
        } else if (outcome.status === "failed" && outcome.retryable) {
          const delayMs = Math.min(300_000, 5_000 * Math.pow(2, Math.min(6, item.failureCount)));
          deps.outbox.markFailed(claim, outcome.reason, delayMs);
        } else {
          deps.outbox.markCompleted(claim);
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        deps.outbox.markFailed(claim, msg, 15_000);
      }
    }
    const { expiredIds } = broker.sweepWatchdogs();
    return { processed, expired: expiredIds.length };
  }

  return {
    start() {
      if (timer || stopped) return;
      timer = setInterval(() => {
        if (inFlight || stopped) return;
        inFlight = tick().catch(() => undefined).finally(() => { inFlight = undefined; });
      }, pollMs);
      timer.unref();
    },
    async stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      if (inFlight) {
        await inFlight.catch(() => undefined);
      }
    },
    tick,
  };
}
