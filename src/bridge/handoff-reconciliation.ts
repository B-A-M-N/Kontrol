/**
 * Handoff reconciliation: quiesce sources and reconcile durable handoff &
 * ordinary continuation state with exact attempt identity and atomic fencing.
 */
import { hasConfirmedWorkerAttemptExit } from "../acp-registry.js";
import { lookupPeerDispatch } from "../acp-gateway.js";
import type { DispatchContext, HandoffEvent } from "./dispatch-context.js";
import { handoffForRun, latestHandoff, markTransferredFeedbackConsumed, recordHandoffState } from "./dispatch-context.js";
import { transitionBindingAfterCommittedHandoff } from "./execution-affinity.js";
import type { Continuation } from "../continuation.js";

const TERMINAL_OR_BLOCKED_SESSION_STATUSES = new Set([
  "approved",
  "rejected",
  "cancelled",
  "cancelling",
  "failed",
  "failed_protocol",
  "completed",
]);

const NON_RESURRECTABLE_RUN_STATUSES = new Set([
  "cancelling",
  "approved",
  "rejected",
  "cancelled",
  "completed",
  "failed_protocol",
]);

const ACCEPTED_ATTEMPT_STATUSES = new Set([
  "accepted",
  "running",
  "completed",
]);

interface ReconciliationAttemptIdentity {
  continuationId: string;
  workSessionId: string;
  runId: string;
  attemptNumber: number;
  dispatchIdempotencyKey: string;
  agentId: string;
  remoteRunId?: string;
  expectedAttemptNumber: number | null;
  expectedDispatchKey: string | null;
  expectedRemoteRunId: string | null;
}

interface RecoveryReceipt {
  status: "accepted" | "unstarted";
  remoteRunId?: string;
  executionIdentityJson?: string;
  executionIdentitySha256?: string;
  executionIdentitySource?: "peer_acceptance" | "peer_replay" | "registry_snapshot" | "legacy";
}

function runAtomic<T>(ctx: DispatchContext, fn: () => T): T {
  if (ctx.config.db) {
    return ctx.config.db.sqlite.transaction(fn)();
  }
  return ctx.config.continuationManager.runInTransaction(fn);
}

function expectedReconciliationFence(continuation: Continuation): {
  expectedAttemptNumber: number | null;
  expectedDispatchKey: string | null;
  expectedRemoteRunId: string | null;
} {
  return {
    expectedAttemptNumber: continuation.reconciliationAttemptNumber ?? null,
    expectedDispatchKey: continuation.reconciliationDispatchKey ?? null,
    expectedRemoteRunId: continuation.reconciliationRemoteRunId ?? null,
  };
}

class RunCasRollbackError extends Error {
  constructor() {
    super("Logical run CAS failed during atomic recovery; rolling back projection updates.");
    this.name = "RunCasRollbackError";
  }
}

/**
 * O25-004, O26-007 & O26-008: Atomic post-lookup / post-verification recovery commit.
 *
 * Step 1 (Operation A): Persist exact attempt evidence independently so it
 * survives any downstream projection CAS failure.
 * Step 2 (Operation B): Inside a single SQLite transaction, reload authoritative
 * attempt, session, run, continuation, and handoff state; derive the recovery
 * decision from the RELOADED authoritative attempt disposition (O26-007 — a
 * delayed `unstarted` lookup can NEVER override an already-accepted attempt);
 * verify the `updateRunIfCurrent` CAS return value and roll back continuation
 * and handoff mutations if it fails (O26-008).
 */
function commitAtomicRecovery(
  ctx: DispatchContext,
  identity: ReconciliationAttemptIdentity,
  receipt: RecoveryReceipt,
  handoffContext?: {
    handoff: NonNullable<HandoffEvent>;
    transferId: string;
    toAgentId: string;
  },
): boolean {
  // Operation A: Persist exact attempt evidence unconditionally when the
  // dispatch-attempt row matches exact (runId, attemptNumber, agentId).
  // Kept outside the projection rollback boundary so recorded execution
  // evidence is never lost if Operation B rolls back.
  const preAttempt = ctx.config.agentRegistry.getDispatchAttemptByIdempotencyKey(identity.dispatchIdempotencyKey);
  if (
    preAttempt
    && preAttempt.runId === identity.runId
    && preAttempt.attemptNumber === identity.attemptNumber
    && (!preAttempt.agentId || !identity.agentId || preAttempt.agentId === identity.agentId)
  ) {
    if (receipt.status === "unstarted") {
      if (preAttempt.status === "uncertain" || preAttempt.status === "dispatching") {
        ctx.config.agentRegistry.updateDispatchAttempt(identity.dispatchIdempotencyKey, {
          status: "unstarted",
        });
      }
    } else if (receipt.status === "accepted" && receipt.remoteRunId) {
      if (
        preAttempt.status === "uncertain"
        || preAttempt.status === "dispatching"
        || preAttempt.status === "accepted"
      ) {
        ctx.config.agentRegistry.updateDispatchAttempt(identity.dispatchIdempotencyKey, {
          status: "accepted",
          remoteRunId: receipt.remoteRunId,
          ...(receipt.executionIdentityJson && receipt.executionIdentitySha256 ? {
            executionIdentityJson: receipt.executionIdentityJson,
            executionIdentitySha256: receipt.executionIdentitySha256,
            executionIdentitySource: receipt.executionIdentitySource ?? "peer_replay",
          } : {}),
        });
      }
    }
  }

  try {
    return runAtomic(ctx, () => {
      // O26-007: Reload authoritative attempt state AFTER evidence persistence
      // and derive the recovery decision from the authoritative disposition.
      const authoritativeAttempt = ctx.config.agentRegistry.getDispatchAttemptByIdempotencyKey(identity.dispatchIdempotencyKey);
      if (
        !authoritativeAttempt
        || authoritativeAttempt.runId !== identity.runId
        || authoritativeAttempt.attemptNumber !== identity.attemptNumber
      ) {
        return false;
      }

      // Contradictory observation check: if lookup returned `unstarted` while
      // the authoritative attempt is already accepted/running/completed, NEVER
      // authorize `retry_safe`; record both observations and stay fenced.
      if (
        receipt.status === "unstarted"
        && (ACCEPTED_ATTEMPT_STATUSES.has(authoritativeAttempt.status) || Boolean(authoritativeAttempt.remoteRunId))
      ) {
        ctx.config.eventStore.appendEvent({
          type: "continuation.reconciliation_conflict",
          sessionId: identity.workSessionId,
          payload: {
            continuationId: identity.continuationId,
            runId: identity.runId,
            attemptNumber: identity.attemptNumber,
            dispatchIdempotencyKey: identity.dispatchIdempotencyKey,
            authoritativeAttemptStatus: authoritativeAttempt.status,
            authoritativeRemoteRunId: authoritativeAttempt.remoteRunId ?? null,
            incomingLookupStatus: receipt.status,
            reason: "Delayed unstarted lookup contradicted an already-started/accepted authoritative attempt; retry blocked.",
          },
        });
        return false;
      }

      // Reload all authoritative projection state after any awaited network I/O.
      const currentSession = ctx.config.workSessions.get(identity.workSessionId);
      const currentRun = ctx.config.agentRegistry.getRun(identity.runId);
      const currentContinuation = ctx.config.continuationManager.get(identity.continuationId);
      if (!currentSession || !currentRun || !currentContinuation) return false;
      if (TERMINAL_OR_BLOCKED_SESSION_STATUSES.has(currentSession.status)) return false;
      if (NON_RESURRECTABLE_RUN_STATUSES.has(currentRun.status)) return false;

      // Execution-generation fence: never regress a run whose attempt advanced.
      if (currentRun.attemptNumber !== identity.attemptNumber) return false;

      // Continuation state & exact reconciliation-identity fence.
      if (
        currentContinuation.status !== "reconciliation_required"
        || currentContinuation.target !== identity.runId
        || (currentContinuation.reconciliationAttemptNumber ?? null) !== identity.expectedAttemptNumber
        || (currentContinuation.reconciliationDispatchKey ?? null) !== identity.expectedDispatchKey
        || (currentContinuation.reconciliationRemoteRunId ?? null) !== identity.expectedRemoteRunId
      ) {
        return false;
      }

      // Handoff destination fence: reject if a newer handoff superseded destination.
      if (handoffContext) {
        const currentHandoff = latestHandoff(ctx.config, identity.workSessionId);
        const currentPayload = currentHandoff?.payload as Record<string, unknown> | undefined;
        if (
          !currentHandoff
          || currentPayload?.transferId !== handoffContext.transferId
          || currentPayload?.toAgentId !== handoffContext.toAgentId
        ) {
          return false;
        }
      }

      // Derive outcome strictly from the revalidated authoritative attempt disposition.
      let outcome: "dispatched" | "retry_safe";
      let effectiveRemoteRunId: string | undefined;
      if (
        receipt.status === "accepted"
        && ACCEPTED_ATTEMPT_STATUSES.has(authoritativeAttempt.status)
        && Boolean(authoritativeAttempt.remoteRunId)
      ) {
        outcome = "dispatched";
        effectiveRemoteRunId = authoritativeAttempt.remoteRunId!;
      } else if (
        receipt.status === "unstarted"
        && (authoritativeAttempt.status === "unstarted" || (authoritativeAttempt.status === "rejected" && !authoritativeAttempt.remoteRunId))
      ) {
        outcome = "retry_safe";
      } else {
        return false;
      }

      // Operation B: Fenced continuation transition FIRST so a failed fence never
      // mutates the logical run or appends a duplicate event.
      const resolved = ctx.config.continuationManager.resolveReconciliation({
        id: identity.continuationId,
        targetRunId: identity.runId,
        expectedAttemptNumber: identity.expectedAttemptNumber,
        expectedDispatchKey: identity.expectedDispatchKey,
        expectedRemoteRunId: identity.expectedRemoteRunId,
        outcome,
      });
      if (!resolved) return false;

      if (outcome === "retry_safe") {
        if (handoffContext) {
          recordHandoffState(
            ctx.config,
            identity.workSessionId,
            handoffContext.handoff,
            "retry_safe",
            "The destination adapter confirmed this attempt never started; a fresh attempt is safe.",
          );
        }
        return true;
      }

      const remoteRunId = effectiveRemoteRunId!;
      const nextRunStatus = currentRun.status === "awaiting_review" ? "awaiting_review" : "running";
      // O26-008: Inspect updateRunIfCurrent return value; roll back continuation
      // and handoff projection mutations on a failed logical run CAS.
      const runUpdated = ctx.config.agentRegistry.updateRunIfCurrent(
        currentRun.runId,
        { status: currentRun.status, attemptNumber: identity.attemptNumber },
        {
          status: nextRunStatus,
          remoteRunId,
          attemptNumber: identity.attemptNumber,
          lastHeartbeatAt: new Date().toISOString(),
          finishedAt: undefined,
          errorMessage: undefined,
        },
      );
      if (!runUpdated) {
        throw new RunCasRollbackError();
      }

      if (handoffContext) {
        const handoffPayload = handoffContext.handoff.payload as Record<string, unknown>;
        recordHandoffState(ctx.config, identity.workSessionId, handoffContext.handoff, "destination_ready");
        recordHandoffState(ctx.config, identity.workSessionId, handoffContext.handoff, "committed");
        transitionBindingAfterCommittedHandoff(ctx.config, {
          workSessionId: identity.workSessionId,
          handoffTransferId: handoffContext.transferId,
          dispatchIdempotencyKey: identity.dispatchIdempotencyKey,
          runId: identity.runId,
          attemptNumber: identity.attemptNumber,
        });
        const latestTransferContext = ctx.config.eventStore.getLatestEventForSession(
          identity.workSessionId,
          "session.handoff.context",
          { field: "transferId", value: handoffContext.transferId },
        );
        markTransferredFeedbackConsumed(
          ctx.config,
          identity.workSessionId,
          (latestTransferContext?.payload as { contextTransferPacket?: unknown } | undefined)?.contextTransferPacket
            ?? handoffPayload.contextTransferPacket,
        );
      }

      ctx.config.eventStore.appendEvent({
        type: "continuation.delivered",
        sessionId: identity.workSessionId,
        payload: {
          continuationId: identity.continuationId,
          runId: identity.runId,
          remoteRunId,
          attemptNumber: identity.attemptNumber,
          dispatchIdempotencyKey: identity.dispatchIdempotencyKey,
          ...(identity.agentId ? { agentId: identity.agentId } : {}),
          reconciled: true,
        },
      });
      return true;
    });
  } catch (error) {
    if (error instanceof RunCasRollbackError) {
      return false;
    }
    throw error;
  }
}

/** Handoff & ordinary continuation reconciliation: quiesce sources and reconcile durable state. */
export async function reconcileHandoffContinuations(ctx: DispatchContext): Promise<void> {
  for (const continuation of ctx.config.continuationManager.listReconciliationRequired()) {
    const session = ctx.config.workSessions.get(continuation.sessionId);
    const run = continuation.target ? ctx.config.agentRegistry.getRun(continuation.target) : undefined;
    if (!session || !run) continue;
    if (TERMINAL_OR_BLOCKED_SESSION_STATUSES.has(session.status)) continue;
    if (NON_RESURRECTABLE_RUN_STATUSES.has(run.status)) continue;

    const handoff = continuation.target ? handoffForRun(ctx.config, continuation.sessionId, continuation.target) : undefined;
    const handoffPayload = handoff?.payload as Record<string, unknown> | undefined;
    const isHandoff = Boolean(handoff && typeof handoffPayload?.transferId === "string");
    const fence = expectedReconciliationFence(continuation);

    if (!isHandoff) {
      // O25-001: Ordinary same-agent continuation reconciliation.
      // Never use run.remoteRunId as acceptance authority and never treat
      // remoteRunId presence without an accepted disposition as acceptance.
      const recordedDispatchKey = continuation.reconciliationDispatchKey;
      const hasExplicitReconciliationRecord = Boolean(
        recordedDispatchKey
        || continuation.reconciliationRemoteRunId
        || continuation.reconciliationAttemptNumber !== undefined,
      );

      if (hasExplicitReconciliationRecord) {
        // Require exact persisted dispatch key to resolve the producing attempt.
        if (!recordedDispatchKey) continue;
        const recordedAttempt = ctx.config.agentRegistry.getDispatchAttemptByIdempotencyKey(recordedDispatchKey);
        if (!recordedAttempt) continue;

        // Exact identity validation: run, attemptNumber, and remoteRunId must match.
        if (recordedAttempt.runId !== run.runId) continue;
        if (
          continuation.reconciliationAttemptNumber !== undefined
          && recordedAttempt.attemptNumber !== continuation.reconciliationAttemptNumber
        ) {
          continue;
        }
        if (
          continuation.reconciliationRemoteRunId
          && recordedAttempt.remoteRunId
          && recordedAttempt.remoteRunId !== continuation.reconciliationRemoteRunId
        ) {
          continue;
        }

        const identity: ReconciliationAttemptIdentity = {
          continuationId: continuation.id,
          workSessionId: continuation.sessionId,
          runId: run.runId,
          attemptNumber: recordedAttempt.attemptNumber,
          dispatchIdempotencyKey: recordedAttempt.dispatchIdempotencyKey,
          agentId: recordedAttempt.agentId ?? run.agentId ?? "",
          remoteRunId: recordedAttempt.remoteRunId,
          ...fence,
        };

        // Case 1a: Authoritative acceptance confirmed on exact attempt.
        if (ACCEPTED_ATTEMPT_STATUSES.has(recordedAttempt.status) && Boolean(recordedAttempt.remoteRunId)) {
          commitAtomicRecovery(ctx, identity, {
            status: "accepted",
            remoteRunId: recordedAttempt.remoteRunId!,
          });
          continue;
        }

        // Case 1b: Authoritative non-start confirmed on exact attempt.
        if (recordedAttempt.status === "unstarted" || (recordedAttempt.status === "rejected" && !recordedAttempt.remoteRunId)) {
          commitAtomicRecovery(ctx, identity, { status: "unstarted" });
          continue;
        }

        // Case 1c: Attempt is uncertain/dispatching -> query authenticated adapter.
        if ((recordedAttempt.status === "uncertain" || recordedAttempt.status === "dispatching") && recordedAttempt.agentId) {
          const agent = ctx.config.agentRegistry.get(recordedAttempt.agentId);
          if (!agent || !agent.alive) continue;
          const lookup = await lookupPeerDispatch({
            agentUrl: agent.url,
            adapterSecret: ctx.config.adapterSecret,
            dispatchIdempotencyKey: recordedAttempt.dispatchIdempotencyKey,
            expectedAgentId: recordedAttempt.agentId,
          }).catch(() => ({ status: "unknown" as const }));
          if (lookup.status === "unknown") continue;
          if (lookup.status === "unstarted") {
            commitAtomicRecovery(ctx, identity, { status: "unstarted" });
            continue;
          }
          if (!lookup.remoteRunId) continue;
          commitAtomicRecovery(ctx, identity, {
            status: "accepted",
            remoteRunId: lookup.remoteRunId,
            executionIdentityJson: lookup.executionIdentityJson,
            executionIdentitySha256: lookup.executionIdentitySha256,
            executionIdentitySource: lookup.executionIdentitySource ?? "peer_replay",
          });
          continue;
        }

        // Any other status (e.g., remoteRunId without accepted disposition): preserve uncertainty.
        continue;
      }

      // No explicit reconciliation dispatch key: inspect exact current attempt for run.
      const latestAttempt = ctx.config.agentRegistry.getLatestDispatchAttemptForRun(run.runId);
      if (
        latestAttempt
        && latestAttempt.attemptNumber === run.attemptNumber
        && latestAttempt.status === "uncertain"
        && latestAttempt.agentId
      ) {
        const agent = ctx.config.agentRegistry.get(latestAttempt.agentId);
        if (!agent || !agent.alive) continue;
        const identity: ReconciliationAttemptIdentity = {
          continuationId: continuation.id,
          workSessionId: continuation.sessionId,
          runId: run.runId,
          attemptNumber: latestAttempt.attemptNumber,
          dispatchIdempotencyKey: latestAttempt.dispatchIdempotencyKey,
          agentId: latestAttempt.agentId,
          remoteRunId: latestAttempt.remoteRunId,
          ...fence,
        };
        const lookup = await lookupPeerDispatch({
          agentUrl: agent.url,
          adapterSecret: ctx.config.adapterSecret,
          dispatchIdempotencyKey: latestAttempt.dispatchIdempotencyKey,
          expectedAgentId: latestAttempt.agentId,
        }).catch(() => ({ status: "unknown" as const }));
        if (lookup.status === "unknown") continue;
        if (lookup.status === "unstarted") {
          commitAtomicRecovery(ctx, identity, { status: "unstarted" });
          continue;
        }
        if (!lookup.remoteRunId) continue;
        commitAtomicRecovery(ctx, identity, {
          status: "accepted",
          remoteRunId: lookup.remoteRunId,
          executionIdentityJson: lookup.executionIdentityJson,
          executionIdentitySha256: lookup.executionIdentitySha256,
          executionIdentitySource: lookup.executionIdentitySource ?? "peer_replay",
        });
        continue;
      }

      // Case 3 (O25-006): Source quiescence unestablished (expired/missing lease).
      // Require canonical attempt-bound exit or authoritative non-start; never
      // unlock on timestamp (>=) or historical run.finishedAt alone.
      if (
        latestAttempt
        && latestAttempt.attemptNumber === run.attemptNumber
        && (latestAttempt.status === "unstarted" || hasConfirmedWorkerAttemptExit(run, latestAttempt))
      ) {
        runAtomic(ctx, () => {
          const curSession = ctx.config.workSessions.get(continuation.sessionId);
          const curRun = ctx.config.agentRegistry.getRun(run.runId);
          if (!curSession || !curRun) return;
          if (TERMINAL_OR_BLOCKED_SESSION_STATUSES.has(curSession.status)) return;
          if (NON_RESURRECTABLE_RUN_STATUSES.has(curRun.status)) return;
          if (curRun.attemptNumber !== latestAttempt.attemptNumber) return;
          ctx.config.continuationManager.resolveReconciliation({
            id: continuation.id,
            targetRunId: run.runId,
            expectedAttemptNumber: fence.expectedAttemptNumber,
            expectedDispatchKey: fence.expectedDispatchKey,
            expectedRemoteRunId: fence.expectedRemoteRunId,
            outcome: "retry_safe",
          });
        });
      }
      continue;
    }

    // Cross-agent handoff reconciliation (O25-001, O25-004).
    if (!handoff || typeof handoffPayload?.transferId !== "string") continue;
    const transferId = handoffPayload.transferId;
    const destinationId = typeof handoffPayload.toAgentId === "string" ? handoffPayload.toAgentId : undefined;
    if (!destinationId) continue;

    // Resolve exact attempt by persisted reconciliationDispatchKey when present;
    // never fall back to a different attempt if the explicit key is missing/mismatched.
    const attempt = continuation.reconciliationDispatchKey
      ? ctx.config.agentRegistry.getDispatchAttemptByIdempotencyKey(continuation.reconciliationDispatchKey)
      : ctx.config.agentRegistry.getLatestDispatchAttemptForRun(run.runId);
    if (!attempt || !attempt.agentId) continue;
    if (attempt.runId !== run.runId || attempt.attemptNumber !== run.attemptNumber) continue;
    if (
      continuation.reconciliationAttemptNumber !== undefined
      && attempt.attemptNumber !== continuation.reconciliationAttemptNumber
    ) {
      continue;
    }
    if (attempt.agentId !== destinationId) continue;

    const identity: ReconciliationAttemptIdentity = {
      continuationId: continuation.id,
      workSessionId: continuation.sessionId,
      runId: run.runId,
      attemptNumber: attempt.attemptNumber,
      dispatchIdempotencyKey: attempt.dispatchIdempotencyKey,
      agentId: attempt.agentId,
      remoteRunId: attempt.remoteRunId,
      ...fence,
    };
    const handoffContext = { handoff, transferId, toAgentId: destinationId };

    if (ACCEPTED_ATTEMPT_STATUSES.has(attempt.status) && Boolean(attempt.remoteRunId)) {
      commitAtomicRecovery(ctx, identity, {
        status: "accepted",
        remoteRunId: attempt.remoteRunId!,
      }, handoffContext);
      continue;
    }

    if (attempt.status === "unstarted") {
      commitAtomicRecovery(ctx, identity, { status: "unstarted" }, handoffContext);
      continue;
    }

    const agent = ctx.config.agentRegistry.get(attempt.agentId);
    if (!agent || !agent.alive) continue;
    const lookup = await lookupPeerDispatch({
      agentUrl: agent.url,
      adapterSecret: ctx.config.adapterSecret,
      dispatchIdempotencyKey: attempt.dispatchIdempotencyKey,
      expectedAgentId: attempt.agentId,
    }).catch(() => ({ status: "unknown" as const }));
    if (lookup.status === "unknown") continue;
    if (lookup.status === "unstarted") {
      commitAtomicRecovery(ctx, identity, { status: "unstarted" }, handoffContext);
      continue;
    }
    if (!lookup.remoteRunId) continue;
    commitAtomicRecovery(ctx, identity, {
      status: "accepted",
      remoteRunId: lookup.remoteRunId,
      executionIdentityJson: lookup.executionIdentityJson,
      executionIdentitySha256: lookup.executionIdentitySha256,
      executionIdentitySource: lookup.executionIdentitySource ?? "peer_replay",
    }, handoffContext);
  }
}
