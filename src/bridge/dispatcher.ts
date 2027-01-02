/**
 * Durable background continuation dispatcher (Ralphie Muntz Loop auto-driver)
 *
 * Extracted verbatim from the original acp-bridge.ts god module (P0 refactor):
 * this capability module owns one semantic slice of the reviewer/worker
 * control-plane API and receives the same typed BridgeConfig context.
 */
import { DEFAULT_CLAIM_LEASE_MS } from "../continuation.js";
import type { Continuation } from "../continuation.js";
import type { DispatchOutboxEvent } from "../dispatch-outbox.js";
import { TERMINAL_STATUSES } from "../review-workflow.js";
import type { BridgeConfig } from "./context.js";
import { defaultLiveWaiters } from "./shared.js";
import type { LiveWaiterRegistry } from "./shared.js";
import type { DispatchContext } from "./dispatch-context.js";
import {
  claimOf,
  handoffState,
  latestHandoff,
  recordHandoffState,
  supersedeContinuation,
} from "./dispatch-context.js";
import { reconcileHandoffContinuations } from "./handoff-reconciliation.js";
import { enqueueReadyContinuations } from "./continuation-claims.js";
import { tryDispatchPeerContinuation } from "./peer-continuation.js";
import { dispatchAcpContinuation } from "./acp-continuation.js";
import { createOriginReturnInboxStore } from "../mcp-origin/return-inbox-store.js";
import { isMigrationConflictBlocked } from "../mcp-origin/migration-conflicts.js";
import { evaluateAdmissionExecutionEligibility } from "../mcp-origin/admission-reservations.js";

const DISPATCH_BLOCKED_SESSION_STATUSES = new Set([...TERMINAL_STATUSES, "cancelling"]);

export interface ContinuationDispatcher {
  start(): void;
  stop(): void;
  /** One deterministic pass over pending continuations. */
  drainOnce(): Promise<void>;
}


export function createContinuationDispatcher(config: BridgeConfig): ContinuationDispatcher {
  const liveWaiters = config.liveWaiters ?? defaultLiveWaiters;
  const dispatcherId = "kontrol-dispatcher";
  let leaseTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let unsub: (() => void) | null = null;

  function scheduleNextLeaseCheck(): void {
    if (leaseTimer) clearTimeout(leaseTimer);
    if (stopped) return;
    // Bound the next scan to the claim-lease window; if nothing is claimed this
    // is just a liveness sweep.
    leaseTimer = setTimeout(() => {
      if (stopped) return;
      void runContinuationTick(config, liveWaiters).then(scheduleNextLeaseCheck);
    }, DEFAULT_CLAIM_LEASE_MS);
  }

  async function drainOnce(): Promise<void> {
    await runContinuationTick(config, liveWaiters);
  }

  function start(): void {
    stopped = false;
    // Immediate drain for anything already pending (e.g. at process startup).
    void drainOnce();
    // React immediately (no periodic poll) when:
    //  - a continuation is committed (reviewer requested changes),
    //  - the LAST live waiter disconnected (redrive without the lease sweep), or
    //  - a worker attempt exited while the review is still open (the durable
    //    review lives on; redrive only if a continuation later exists).
    unsub = config.eventStore.subscribeAll((event) => {
      if (
        event.type === "continuation.created" ||
        event.type === "continuation.redriven" ||
        event.type === "worker.waiter.closed" ||
        event.type === "worker.attempt.exited" ||
        event.type === "worker.attempt.failed"
      ) {
        void drainOnce();
      }
    });
    scheduleNextLeaseCheck();
  }

  function stop(): void {
    stopped = true;
    if (leaseTimer) clearTimeout(leaseTimer);
    leaseTimer = null;
    if (unsub) unsub();
    unsub = null;
  }

  return { start, stop, drainOnce };
}

/**
 * Single dispatcher pass. Exported so integration tests can drive the exact same
 * logic deterministically (instead of waiting on the lease timer).
 */
export async function runContinuationTick(
  config: BridgeConfig,
  liveWaiters: LiveWaiterRegistry = config.liveWaiters ?? defaultLiveWaiters,
): Promise<void> {
  const dispatcherId = "kontrol-dispatcher";
  const ctx: DispatchContext = { config, liveWaiters, dispatcherId };

  // Requeue continuations whose claim lease expired (e.g. a dispatcher crashed
  // mid-dispatch), so they are not stranded forever.
  config.continuationManager.reapExpiredClaims(DEFAULT_CLAIM_LEASE_MS);
  config.dispatchOutbox?.reapExpiredClaims(DEFAULT_CLAIM_LEASE_MS);
  // P0-3 #3: Reconcile actionable MCP-origin continuations, repair any missing
  // durable inbox projection (even if an older outbox event was completed),
  // reap expired origin editing claims, and quarantine legacy_unknown targets.
  const originInbox = config.db ? createOriginReturnInboxStore(config.db) : undefined;
  originInbox?.reconcileActionableContinuations();

  const dispatchContinuation = async (
    cont: Continuation,
    outboxEvent?: DispatchOutboxEvent,
  ): Promise<"completed" | "deferred" | "failed"> => {
      const session = config.workSessions.get(cont.sessionId);
      if (!session) {
        return "completed";
      }
      if (DISPATCH_BLOCKED_SESSION_STATUSES.has(session.status)) {
        supersedeContinuation(config, cont.id, cont.sessionId, `session is ${session.status}`);
        return "completed";
      }

      // K166-09 / K166-33 (NC-22, NC-51): Universal admission quarantine across
      // cleanup_pending, admission_inconsistent, recovery_exhausted, and authority_unverified.
      if (config.db) {
        const admElig = evaluateAdmissionExecutionEligibility(config.db, cont.sessionId);
        if (!admElig.allowed) {
          const alreadyAlerted = config.eventStore.getEventsForSession(cont.sessionId)
            .some((e) => e.type === "continuation.admission_cleanup_pending"
              && (e.payload as { continuationId?: unknown; reasonCode?: unknown }).continuationId === cont.id
              && (e.payload as { reasonCode?: unknown }).reasonCode === admElig.reason);
          if (!alreadyAlerted) {
            config.eventStore.appendEvent({
              type: "continuation.admission_cleanup_pending",
              sessionId: cont.sessionId,
              payload: {
                continuationId: cont.id,
                reasonCode: admElig.reason,
                ...(admElig.reservationId ? { reservationId: admElig.reservationId } : {}),
                reason: admElig.detail,
              },
            });
          }
          if (outboxEvent) {
            config.dispatchOutbox?.markSuspended(
              claimOf(outboxEvent),
              `admission_quarantined:${admElig.reason}: ${admElig.detail}`,
            );
          }
          return "deferred";
        }
      }

      // Corrective Review 95884e88 Item 2: Universal migration-conflict quarantine
      // BEFORE target selection across EVERY dispatcher (MCP, ACP, peer_pull,
      // participant, legacy_unknown). Suspend affected outbox rows (never mark
      // completed!) and emit ONE durable alert per quarantined continuation.
      const conflictBlocked = Boolean(cont.migrationConflictGroup)
        || (config.db ? isMigrationConflictBlocked(config.db, { sessionId: cont.sessionId, continuationId: cont.id }) : false);
      if (conflictBlocked) {
        const alreadyAlerted = config.eventStore.getEventsForSession(cont.sessionId)
          .some((e) => e.type === "continuation.migration_conflict_blocked" && (e.payload as { continuationId?: unknown }).continuationId === cont.id);
        if (!alreadyAlerted) {
          config.eventStore.appendEvent({
            type: "continuation.migration_conflict_blocked",
            sessionId: cont.sessionId,
            payload: {
              continuationId: cont.id,
              reviewId: cont.reviewId,
              conflictGroup: cont.migrationConflictGroup ?? null,
              reason: "Unresolved duplicate-continuation migration conflict; dispatch suspended pending owner_reconcile_migration_conflict.",
            },
          });
        }
        if (outboxEvent) {
          config.dispatchOutbox?.markSuspended(
            claimOf(outboxEvent),
            "migration_conflict_blocked: awaiting owner_reconcile_migration_conflict",
          );
        }
        return "deferred";
      }

      // P0-3 #2 + Corrective Review E: Exhaustive durable target dispatch
      // BEFORE any live-waiter shortcut or ACP fallback.
      //  - `mcp_origin` NEVER queries or invokes `config.agentRegistry`.
      //  - `peer_pull` and `participant` NEVER fall through to ACP.
      //  - `legacy_unknown` without an ACP run quarantines once with an
      //    operator alert and zero retry spam.
      // A legacy_unknown row is reclassified as peer_pull ONLY with positive
      // scheduled-job evidence (peer_pull dispatch target); otherwise it stays
      // quarantined. Never reclassified to ACP/MCP origin.
      const effectiveTargetKind = cont.targetKind === "legacy_unknown"
        ? (config.scheduledJobs?.getByWorkSessionId(cont.sessionId)?.dispatchTarget.kind === "peer_pull"
            ? "peer_pull"
            : "legacy_unknown")
        : cont.targetKind
          ?? (session.activeOriginId && !config.agentRegistry.getRunByWorkSessionId(cont.sessionId)
            ? "mcp_origin"
            : config.scheduledJobs?.getByWorkSessionId(cont.sessionId)?.dispatchTarget.kind === "peer_pull"
              ? "peer_pull"
              : config.agentRegistry.getRunByWorkSessionId(cont.sessionId)
                ? "acp_attempt"
                : "legacy_unknown");

      switch (effectiveTargetKind) {
        case "mcp_origin": {
          const destOriginId = cont.targetOriginId ?? session.activeOriginId ?? session.authorOriginId;
          const destGen = cont.targetOriginGeneration ?? session.activeOriginGeneration ?? 1;
          if (!originInbox || !destOriginId) {
            if (outboxEvent) {
              config.dispatchOutbox?.markFailed(claimOf(outboxEvent), "MCP origin inbox or destination origin unavailable.", 10_000);
            }
            return "failed";
          }
          // Atomically ensure durable inbox item exists BEFORE waking anyone.
          originInbox.enqueueContinuationDelivery({
            workSessionId: cont.sessionId,
            workspaceSessionId: session.workspaceSessionId,
            continuationId: cont.id,
            feedbackId: cont.reviewId,
            sourceSubmissionId: cont.sourceSubmissionId,
            reviewEpoch: cont.reviewEpoch,
            verdict: cont.verdict,
            destinationOriginId: destOriginId,
            destinationGeneration: destGen,
            transferId: cont.transferId,
            allowedNextActions: cont.allowedNextActions,
            requiredActions: cont.requiredActions,
            promptRef: cont.id,
            reviewedDiffHash: cont.reviewedDiffHash,
            summaryText: cont.feedbackSummary,
          });
          // Corrective Review 95884e88 Item 6: Do NOT record a verified external
          // wake success merely because a live waiter is connected; wake receipts
          // belong only to authenticated host wake transport delivery.
          return "completed";
        }

        case "legacy_unknown": {
          const legacyRun = config.agentRegistry.getRunByWorkSessionId(cont.sessionId);
          if (!legacyRun) {
            // Quarantined pre-migration target with no ACP run: NEVER invoke ACP
            // or guess an MCP author from display labels. Emit ONE durable
            // operator alert and settle the outbox without retry spam.
            const alreadyAlerted = config.eventStore.getEventsForSession(cont.sessionId)
              .some((e) => e.type === "continuation.quarantined" && (e.payload as { continuationId?: unknown }).continuationId === cont.id);
            if (!alreadyAlerted) {
              config.eventStore.appendEvent({
                type: "continuation.quarantined",
                sessionId: cont.sessionId,
                payload: {
                  continuationId: cont.id,
                  reviewId: cont.reviewId,
                  reason: "legacy_unknown continuation has no bound ACP run or MCP origin; quarantined for owner reconciliation.",
                },
              });
            }
            return "completed";
          }
          // Pre-v165 continuation that DOES have a correlated ACP run falls
          // through to the explicit ACP dispatch block below.
          break;
        }

        case "participant": {
          // Federated participants pull & acknowledge their own continuations
          // via the participant protocol. NEVER fall through to ACP.
          if (outboxEvent) {
            config.dispatchOutbox?.release(claimOf(outboxEvent), DEFAULT_CLAIM_LEASE_MS, "Participant-targeted continuation awaits participant pull/acknowledgement.");
          }
          return "deferred";
        }

        case "peer_pull": {
          // Scheduled peer-pull continuations NEVER fall through to ACP.
          if (liveWaiters.has(cont.sessionId)) {
            if (outboxEvent) {
              config.dispatchOutbox?.release(claimOf(outboxEvent), 5_000, "Live waiter active; deferring peer_pull outbox.");
            }
            return "deferred";
          }
          const claimedPeer = config.continuationManager.claim(dispatcherId, { id: cont.id });
          if (!claimedPeer) return "deferred";
          const peerSession = config.workSessions.get(claimedPeer.sessionId);
          if (!peerSession || DISPATCH_BLOCKED_SESSION_STATUSES.has(peerSession.status)) {
            const reason = peerSession ? `session is ${peerSession.status}` : "session not found";
            supersedeContinuation(config, claimedPeer.id, claimedPeer.sessionId, reason);
            return "completed";
          }
          if (claimedPeer.verdict !== "changes_requested") {
            config.continuationManager.completeClaimedNonActionable({ id: claimedPeer.id, claimOwner: dispatcherId });
            return "completed";
          }
          const peerAttempt = await tryDispatchPeerContinuation(ctx, claimedPeer, outboxEvent);
          if (peerAttempt.handled) return peerAttempt.outcome;
          // Never fall through to ACP on an unhandled peer_pull target.
          config.continuationManager.release(dispatcherId, { id: claimedPeer.id });
          if (outboxEvent) {
            config.dispatchOutbox?.release(claimOf(outboxEvent), 5_000, "peer_pull target not ready; never falling back to ACP.");
          }
          return "deferred";
        }

        case "acp_attempt":
          break;

        default: {
          const _exhaustive: never = effectiveTargetKind;
          throw new Error(`Unsupported continuation target kind: ${String(_exhaustive)}`);
        }
      }

      // ACP path (acp_attempt, or legacy_unknown WITH a correlated ACP run).
      // A live agent is already parked on await_review_feedback for this session.
      // P0-3 #2: Without a durable inbox materialization, do NOT mark the outbox
      // completed merely because a waiter exists — defer/release the outbox claim
      // so if the waiter disconnects before consuming, the next tick immediately
      // redrives without stranding a pending continuation!
      const handoff = latestHandoff(config, cont.sessionId);
      const handoffPayload = handoff?.payload as Record<string, unknown> | undefined;
      if (liveWaiters.has(cont.sessionId)) {
        if (handoff && handoffPayload?.toAgent && handoffState(config, cont.sessionId, handoffPayload.transferId) !== "committed") {
          recordHandoffState(config, cont.sessionId, handoff, "quiescing_source", "Waiting for the source worker's handoff signal and waiter shutdown.");
          if (outboxEvent) {
            config.dispatchOutbox?.release(claimOf(outboxEvent), 2_000, "Waiting for source handoff quiescence.");
          }
          return "deferred";
        }
        if (outboxEvent) {
          config.dispatchOutbox?.release(claimOf(outboxEvent), 5_000, "Live waiter active; deferring outbox acknowledgement until durable consumption.");
        }
        return "deferred";
      }

      // Atomic claim (CAS): only one dispatcher owns a given continuation.
      const claimed = config.continuationManager.claim(dispatcherId, { id: cont.id });
      if (!claimed) {
        if (outboxEvent) {
          config.dispatchOutbox?.release(claimOf(outboxEvent), 5_000, "Continuation already claimed; deferring outbox.");
        }
        return "deferred";
      }
      const claimedSession = config.workSessions.get(claimed.sessionId);
      if (!claimedSession || DISPATCH_BLOCKED_SESSION_STATUSES.has(claimedSession.status)) {
        const reason = claimedSession ? `session is ${claimedSession.status}` : "session not found";
        supersedeContinuation(config, claimed.id, claimed.sessionId, reason);
        return "completed";
      }

      if (claimed.verdict !== "changes_requested") {
        // Defensive: pending continuations should only be changes_requested.
        config.continuationManager.completeClaimedNonActionable({ id: claimed.id, claimOwner: dispatcherId });
        return "completed";
      }

      return dispatchAcpContinuation(ctx, claimed, cont, handoff, outboxEvent);
  };

  try {
    await reconcileHandoffContinuations(ctx);
    if (config.dispatchOutbox) {
      enqueueReadyContinuations(ctx);

      for (;;) {
        const parentEvent = config.dispatchOutbox.claimNext(dispatcherId, DEFAULT_CLAIM_LEASE_MS, ["work_session.cancellation.reconcile_parent"]);
        if (!parentEvent) break;
        const parentClaim = claimOf(parentEvent);
        try {
          config.reviewWorkflow?.reconcileCancellationIntents?.(parentEvent.aggregateId);
          config.dispatchOutbox.markCompleted(parentClaim);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          config.dispatchOutbox.markFailed(parentClaim, msg, 5_000);
        }
      }

      for (;;) {
        // Claim only events owned by this dispatcher. The outbox is shared
        // with supervisor/scheduled consumers, so an unfiltered claim would
        // steal foreign events and this guard would otherwise acknowledge
        // them without letting their designated owner process them.
        const event = config.dispatchOutbox.claimNext(dispatcherId, DEFAULT_CLAIM_LEASE_MS, ["continuation.ready"]);
        if (!event) break;
        const claim = claimOf(event);
        if (event.eventType !== "continuation.ready") {
          // Defensive invariant: filtered claimNext() must never yield a
          // foreign event. Preserve it for investigation rather than
          // acknowledging a routing violation.
          config.dispatchOutbox.markFailed(claim, `Dispatch routing violation: ${event.eventType}`, 60_000);
          continue;
        }
        const cont = config.continuationManager.get(event.aggregateId);
        if (!cont) {
          config.dispatchOutbox.markCompleted(claim);
          continue;
        }
        // K166-33: Suspend outbox rows for any admission-quarantined session
        // BEFORE checking status so claimed/inconsistent sessions never slip through.
        if (config.db) {
          const admElig = evaluateAdmissionExecutionEligibility(config.db, cont.sessionId);
          if (!admElig.allowed) {
            const alreadyAlerted = config.eventStore.getEventsForSession(cont.sessionId)
              .some((e) => e.type === "continuation.admission_cleanup_pending"
                && (e.payload as { continuationId?: unknown; reasonCode?: unknown }).continuationId === cont.id
                && (e.payload as { reasonCode?: unknown }).reasonCode === admElig.reason);
            if (!alreadyAlerted) {
              config.eventStore.appendEvent({
                type: "continuation.admission_cleanup_pending",
                sessionId: cont.sessionId,
                payload: {
                  continuationId: cont.id,
                  reasonCode: admElig.reason,
                  ...(admElig.reservationId ? { reservationId: admElig.reservationId } : {}),
                  reason: admElig.detail,
                },
              });
            }
            config.dispatchOutbox.markSuspended(claim, `admission_quarantined:${admElig.reason}: ${admElig.detail}`);
            continue;
          }
        }
        // Corrective Review 95884e88 Item 2: Suspend outbox rows for any
        // migration-conflict continuation (whether pending OR previously claimed!)
        // BEFORE checking status so claimed duplicates never slip through.
        if (
          cont.migrationConflictGroup
          || (config.db && isMigrationConflictBlocked(config.db, { sessionId: cont.sessionId, continuationId: cont.id }))
        ) {
          const alreadyAlerted = config.eventStore.getEventsForSession(cont.sessionId)
            .some((e) => e.type === "continuation.migration_conflict_blocked" && (e.payload as { continuationId?: unknown }).continuationId === cont.id);
          if (!alreadyAlerted) {
            config.eventStore.appendEvent({
              type: "continuation.migration_conflict_blocked",
              sessionId: cont.sessionId,
              payload: {
                continuationId: cont.id,
                reviewId: cont.reviewId,
                conflictGroup: cont.migrationConflictGroup ?? null,
                reason: "Unresolved duplicate-continuation migration conflict; dispatch suspended pending owner_reconcile_migration_conflict.",
              },
            });
          }
          config.dispatchOutbox.markSuspended(claim, "migration_conflict_blocked: awaiting owner_reconcile_migration_conflict");
          continue;
        }
        // Corrective Review E: Never mark the outbox row completed merely
        // because the continuation is transiently `claimed` — if that claim
        // expires and is reaped back to `pending`, a completed outbox row would
        // strand the continuation! Release with a short backoff instead.
        if (cont.status === "claimed") {
          config.dispatchOutbox.release(claim, 5_000, "Continuation transiently claimed; keeping outbox runnable until terminal or reaped.");
          continue;
        }
        if (cont.status !== "pending") {
          config.dispatchOutbox.markCompleted(claim);
          continue;
        }
        const result = await dispatchContinuation(cont, event);
        if (result === "completed") config.dispatchOutbox.markCompleted(claim);
      }
      return;
    }

    for (const cont of config.continuationManager.listPending()) {
      await dispatchContinuation(cont);
    }
  } catch (error) {
    // The next bounded tick retries durable, still-pending work. Report only a
    // stable category here: adapter messages can contain host paths or other
    // request data and do not belong in startup/dispatcher diagnostics.
    const reason = error instanceof Error ? error.message : "";
    const category = /SQLITE_BUSY|database is locked/i.test(reason) ? "database_busy"
      : /ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|socket hang up/i.test(reason) ? "transport_unavailable"
        : /timed? ?out|deadline/i.test(reason) ? "timeout"
          : "unexpected";
    console.warn(`[kontrol] continuation dispatcher tick failed (${category}); pending work remains retryable`);
  }
}
