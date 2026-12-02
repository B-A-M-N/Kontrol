/**
 * Handoff reconciliation: quiesce sources and reconcile durable handoff state.
 */
import { hasConfirmedWorkerAttemptExit } from "../acp-registry.js";
import { lookupPeerDispatch } from "../acp-gateway.js";
import type { DispatchContext } from "./dispatch-context.js";
import { handoffForRun, markTransferredFeedbackConsumed, recordHandoffState } from "./dispatch-context.js";

import type { Continuation } from "../continuation.js";
import type { DispatchOutboxEvent } from "../dispatch-outbox.js";

/** Handoff & ordinary continuation reconciliation: quiesce sources and reconcile durable state. */

  export async function reconcileHandoffContinuations(ctx: DispatchContext): Promise<void> {
    for (const continuation of ctx.config.continuationManager.listReconciliationRequired()) {
      const session = ctx.config.workSessions.get(continuation.sessionId);
      const run = continuation.target ? ctx.config.agentRegistry.getRun(continuation.target) : undefined;
      if (!session || !run) continue;
      const handoff = continuation.target ? handoffForRun(ctx.config, continuation.sessionId, continuation.target) : undefined;
      const handoffPayload = handoff?.payload as Record<string, unknown> | undefined;
      const isHandoff = Boolean(handoff && typeof handoffPayload?.transferId === "string");

      if (!isHandoff) {
        // O24-004 & O24-003: Ordinary same-agent continuation reconciliation.
        // Case 1: Accepted execution with failed markDelivered CAS (persisted
        // exact accepted attempt identity / remoteRunId). Recover by inspecting
        // that exact attempt and resolving the continuation without spawning another.
        const recordedDispatchKey = continuation.reconciliationDispatchKey;
        const recordedAttempt = recordedDispatchKey
          ? ctx.config.agentRegistry.getDispatchAttemptByIdempotencyKey?.(recordedDispatchKey)
          : undefined;
        const latestAttempt = recordedAttempt ?? ctx.config.agentRegistry.getLatestDispatchAttemptForRun(run.runId);
        const hasAcceptedCasRecord = Boolean(
          recordedDispatchKey
          || continuation.reconciliationRemoteRunId
          || continuation.reconciliationAttemptNumber !== undefined,
        );
        if (hasAcceptedCasRecord) {
          const acceptedRemoteRunId = recordedAttempt?.remoteRunId ?? continuation.reconciliationRemoteRunId ?? run.remoteRunId;
          const acceptedAttemptNumber = recordedAttempt?.attemptNumber ?? continuation.reconciliationAttemptNumber ?? run.attemptNumber;
          if (
            (recordedAttempt && (recordedAttempt.status === "accepted" || recordedAttempt.status === "running" || recordedAttempt.status === "completed"))
            || Boolean(acceptedRemoteRunId)
          ) {
            if (acceptedRemoteRunId && run.remoteRunId !== acceptedRemoteRunId) {
              ctx.config.agentRegistry.updateRun(run.runId, {
                status: run.status === "failed" ? "running" : run.status,
                remoteRunId: acceptedRemoteRunId,
                attemptNumber: acceptedAttemptNumber,
                lastHeartbeatAt: new Date().toISOString(),
              });
            }
            if (ctx.config.continuationManager.resolveReconciliation({
              id: continuation.id,
              targetRunId: run.runId,
              outcome: "dispatched",
            })) {
              ctx.config.eventStore.appendEvent({
                type: "continuation.delivered",
                sessionId: continuation.sessionId,
                payload: {
                  continuationId: continuation.id,
                  runId: run.runId,
                  remoteRunId: acceptedRemoteRunId,
                  attemptNumber: acceptedAttemptNumber,
                  ...(recordedDispatchKey ? { dispatchIdempotencyKey: recordedDispatchKey } : {}),
                  reconciled: true,
                },
              });
            }
            continue;
          }
        }
        // Case 2: Uncertain dispatch attempt -> query exact peer dispatch status.
        if (latestAttempt?.status === "uncertain" && latestAttempt.agentId) {
          const agent = ctx.config.agentRegistry.get(latestAttempt.agentId);
          if (!agent || !agent.alive) continue;
          const lookup = await lookupPeerDispatch({
            agentUrl: agent.url,
            adapterSecret: ctx.config.adapterSecret,
            dispatchIdempotencyKey: latestAttempt.dispatchIdempotencyKey,
            expectedAgentId: latestAttempt.agentId,
          }).catch(() => ({ status: "unknown" as const }));
          if (lookup.status === "unknown") continue;
          if (lookup.status === "unstarted") {
            ctx.config.agentRegistry.updateDispatchAttempt(latestAttempt.dispatchIdempotencyKey, { status: "unstarted" });
            ctx.config.continuationManager.resolveReconciliation({
              id: continuation.id,
              targetRunId: run.runId,
              outcome: "retry_safe",
            });
            continue;
          }
          const remoteRunId = lookup.remoteRunId ?? latestAttempt.remoteRunId;
          if (!remoteRunId) continue;
          ctx.config.agentRegistry.updateDispatchAttempt(latestAttempt.dispatchIdempotencyKey, {
            status: "accepted",
            remoteRunId,
            ...(lookup.executionIdentityJson && lookup.executionIdentitySha256 ? {
              executionIdentityJson: lookup.executionIdentityJson,
              executionIdentitySha256: lookup.executionIdentitySha256,
              executionIdentitySource: lookup.executionIdentitySource ?? "peer_replay",
            } : {}),
          });
          ctx.config.agentRegistry.updateRun(run.runId, {
            status: "running",
            remoteRunId,
            attemptNumber: latestAttempt.attemptNumber,
            lastHeartbeatAt: new Date().toISOString(),
            finishedAt: undefined,
            errorMessage: undefined,
          });
          if (ctx.config.continuationManager.resolveReconciliation({
            id: continuation.id,
            targetRunId: run.runId,
            outcome: "dispatched",
          })) {
            ctx.config.eventStore.appendEvent({
              type: "continuation.delivered",
              sessionId: continuation.sessionId,
              payload: {
                continuationId: continuation.id,
                runId: run.runId,
                remoteRunId,
                attemptNumber: latestAttempt.attemptNumber,
                reconciled: true,
              },
            });
          }
          continue;
        }
        // Case 3: O24-003 source quiescence unestablished (expired/missing lease).
        // Only unlock back to retry_safe once confirmed exit or authoritative
        // unstarted status is observed.
        const confirmedExit = latestAttempt
          ? (hasConfirmedWorkerAttemptExit(run, latestAttempt)
            || (Boolean(run.finishedAt)
              && Number.isFinite(Date.parse(run.finishedAt!))
              && Number.isFinite(Date.parse(latestAttempt.createdAt))
              && Date.parse(run.finishedAt!) >= Date.parse(latestAttempt.createdAt)))
          : Boolean(run.finishedAt);
        if (confirmedExit || latestAttempt?.status === "unstarted") {
          ctx.config.continuationManager.resolveReconciliation({
            id: continuation.id,
            targetRunId: run.runId,
            outcome: "retry_safe",
          });
        }
        continue;
      }

      if (!handoff || typeof handoffPayload?.transferId !== "string") continue;
      const attempt = ctx.config.agentRegistry.getLatestDispatchAttemptForRun(run.runId);
      if (!attempt || !attempt.agentId || attempt.attemptNumber !== run.attemptNumber) continue;
      const destinationId = typeof handoffPayload.toAgentId === "string" ? handoffPayload.toAgentId : undefined;
      if (!destinationId || attempt.agentId !== destinationId) continue;
      let accepted = attempt.status === "accepted" && Boolean(attempt.remoteRunId);
      let remoteRunId = attempt.remoteRunId;
      if (!accepted) {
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
          ctx.config.agentRegistry.updateDispatchAttempt(attempt.dispatchIdempotencyKey, { status: "unstarted" });
          if (ctx.config.continuationManager.resolveReconciliation({
            id: continuation.id,
            targetRunId: run.runId,
            outcome: "retry_safe",
          })) {
            recordHandoffState(ctx.config, continuation.sessionId, handoff, "retry_safe", "The destination adapter confirmed this attempt never started; a fresh attempt is safe.");
          }
          continue;
        }
        accepted = true;
        remoteRunId = lookup.remoteRunId;
        if (remoteRunId) {
          ctx.config.agentRegistry.updateDispatchAttempt(attempt.dispatchIdempotencyKey, {
            status: "accepted",
            remoteRunId,
            ...(lookup.executionIdentityJson && lookup.executionIdentitySha256 ? {
              executionIdentityJson: lookup.executionIdentityJson,
              executionIdentitySha256: lookup.executionIdentitySha256,
              executionIdentitySource: lookup.executionIdentitySource ?? "peer_replay",
            } : {}),
          });
        }
      }
      if (!accepted || !remoteRunId) continue;
      ctx.config.agentRegistry.updateRun(run.runId, {
        status: "running",
        remoteRunId,
        attemptNumber: attempt.attemptNumber,
        lastHeartbeatAt: new Date().toISOString(),
        finishedAt: undefined,
        errorMessage: undefined,
      });
      if (!ctx.config.continuationManager.resolveReconciliation({
        id: continuation.id,
        targetRunId: run.runId,
        outcome: "dispatched",
      })) continue;
      recordHandoffState(ctx.config, continuation.sessionId, handoff, "destination_ready");
      recordHandoffState(ctx.config, continuation.sessionId, handoff, "committed");
      const transferId = handoffPayload.transferId;
      const latestTransferContext = ctx.config.eventStore.getLatestEventForSession(
        continuation.sessionId,
        "session.handoff.context",
        { field: "transferId", value: String(transferId) },
      );
      markTransferredFeedbackConsumed(ctx.config, 
        continuation.sessionId,
        (latestTransferContext?.payload as { contextTransferPacket?: unknown } | undefined)?.contextTransferPacket
          ?? handoffPayload.contextTransferPacket,
      );
      ctx.config.eventStore.appendEvent({
        type: "continuation.delivered",
        sessionId: continuation.sessionId,
        payload: { continuationId: continuation.id, runId: run.runId, remoteRunId, attemptNumber: attempt.attemptNumber, reconciled: true },
      });
    }
  }
