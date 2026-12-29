import { requireWorkSessionRead } from "../shared.js";
/**
 * Dispatch reservation replay, rollback, uncertainty reconciliation, and
 * durable ACP dispatch coordination (R-007).
 */
import { workSessionDispatchBlockReason } from "../../work-sessions/types.js";
import type { SupervisorStatus } from "../../supervisor-runs.js";
import type { BridgeConfig } from "../context.js";
import { checkDispatchReplay } from "../dispatch-identity.js";
import type { DurableDispatchResult } from "./intent.js";

export type SupervisorRunLike = {
  id: string;
  status: SupervisorStatus;
  revision: number;
};

export function resolveReplayResult(
  config: BridgeConfig,
  params: {
    stableDispatchKey: string;
    workSessionId: string;
    workspaceSessionId: string;
    agentName: string;
    agentId: string;
  },
): DurableDispatchResult | undefined {
  const replay = checkDispatchReplay(config.agentRegistry, params.stableDispatchKey);
  if (replay.kind === "none") return undefined;
  const attempt = replay.attempt!;
  if (replay.kind === "accepted") {
    config.eventStore.appendEvent({
      type: "agent.dispatch.replayed",
      sessionId: params.workSessionId,
      payload: { dispatchIdempotencyKey: params.stableDispatchKey, runId: attempt.runId, remoteRunId: attempt.remoteRunId },
    });
    return {
      status: "accepted",
      runId: attempt.runId,
      remoteRunId: attempt.remoteRunId,
      workSessionId: params.workSessionId,
      workspaceSessionId: params.workspaceSessionId,
      agentName: params.agentName,
      agentId: params.agentId,
      text: "Dispatch intent replayed: the recorded run was returned without a new dispatch.",
    };
  }
  config.eventStore.appendEvent({
    type: "agent.dispatch.uncertain",
    sessionId: params.workSessionId,
    payload: { dispatchIdempotencyKey: params.stableDispatchKey, runId: attempt.runId, reason: "replay_requires_reconciliation" },
  });
  return {
    status: "uncertain",
    runId: attempt.runId,
    workSessionId: params.workSessionId,
    workspaceSessionId: params.workspaceSessionId,
    agentName: params.agentName,
    agentId: params.agentId,
    error: "Dispatch acceptance is uncertain. The recorded intent may already have reached the adapter; reconciliation is required before any retry.",
    text: "Dispatch acceptance is uncertain; reconcile before retrying.",
  };
}

export function createRollbackHandler(
  config: BridgeConfig,
  params: {
    workSessionId: string;
    createdSessionForDispatch: boolean;
    activePreviousLease?: ReturnType<BridgeConfig["workSessions"]["getWorkspaceLeaseForSession"]>;
    dispatchLease?: ReturnType<BridgeConfig["workSessions"]["getWorkspaceLeaseForSession"]>;
    getSupervisorRun: () => SupervisorRunLike | undefined;
  },
) {
  return (reason: string, runId?: string): void => {
    const current = config.workSessions.get(params.workSessionId);
    const liveLease = config.workSessions.getWorkspaceLeaseForSession(params.workSessionId);
    const ownsLease = Boolean(params.dispatchLease && liveLease?.leaseNonce === params.dispatchLease.leaseNonce);
    const canRollback = Boolean(current && !workSessionDispatchBlockReason(current.status) && ownsLease);
    if (canRollback && params.createdSessionForDispatch) {
      config.workSessions.updateStatus(params.workSessionId, "failed");
    } else if (canRollback && params.activePreviousLease && params.dispatchLease) {
      config.workSessions.restoreWorkspaceLeaseForSession(params.activePreviousLease, params.dispatchLease.leaseNonce);
    } else if (canRollback && params.dispatchLease) {
      config.workSessions.releaseWorkspaceLeaseForSession(params.workSessionId, params.dispatchLease.leaseNonce);
    }
    const supervisorRun = params.getSupervisorRun();
    if (canRollback && supervisorRun && config.supervisorRuns) {
      try {
        config.supervisorRuns.transition({
          id: supervisorRun.id,
          expectedStatus: supervisorRun.status,
          expectedRevision: supervisorRun.revision,
          nextStatus: "failed",
          lastError: reason,
        });
      } catch {
        /* supervisor bookkeeping is best-effort on rollback */
      }
    }
    config.eventStore.appendEvent({
      type: canRollback && params.createdSessionForDispatch ? "agent.run.failed" : "agent.dispatch.failed",
      sessionId: params.workSessionId,
      payload: { runId, reason, newSession: params.createdSessionForDispatch },
    });
  };
}

export function reconcileDispatchException(
  config: BridgeConfig,
  params: {
    workSessionId: string;
    workspaceSessionId: string;
    priorAttemptKey?: string;
    supervisorRun?: SupervisorRunLike;
    error: unknown;
    rollbackDispatch: (reason: string, runId?: string) => void;
  },
): DurableDispatchResult {
  const errorMessage = params.error instanceof Error ? params.error.message : String(params.error);
  const correlatedRun = config.agentRegistry.getRunByWorkSessionId(params.workSessionId);
  const latestAttempt = correlatedRun
    ? config.agentRegistry.getLatestDispatchAttemptForRun(correlatedRun.runId)
    : undefined;
  const newAttemptMayHaveReachedPeer = Boolean(
    latestAttempt
    && latestAttempt.dispatchIdempotencyKey !== params.priorAttemptKey
    && ["dispatching", "uncertain", "accepted"].includes(latestAttempt.status),
  );
  if (newAttemptMayHaveReachedPeer || correlatedRun?.status === "dispatch_uncertain") {
    const status = latestAttempt?.status === "accepted" ? "accepted" : "uncertain";
    try {
      if (params.supervisorRun && config.supervisorRuns) {
        config.supervisorRuns.transition({
          id: params.supervisorRun.id,
          expectedStatus: "created",
          expectedRevision: params.supervisorRun.revision,
          nextStatus: "worker_active",
          lastError: errorMessage,
        });
      }
    } catch {
      /* dispatch uncertainty stays durable */
    }
    try {
      config.eventStore.appendEvent({
        type: "agent.dispatch.uncertain",
        sessionId: params.workSessionId,
        payload: { runId: correlatedRun?.runId, reason: errorMessage },
      });
    } catch {
      /* indexed dispatch attempt remains recovery source */
    }
    return {
      status: status as "accepted" | "uncertain",
      runId: correlatedRun?.runId,
      remoteRunId: correlatedRun?.remoteRunId,
      workSessionId: params.workSessionId,
      workspaceSessionId: params.workspaceSessionId,
      output: "",
      error: errorMessage,
      retryable: false,
      text: `Submission follow-up failed after the dispatch may have reached the adapter: ${errorMessage}`,
    };
  }
  params.rollbackDispatch(errorMessage);
  return {
    status: "failed",
    workSessionId: params.workSessionId,
    workspaceSessionId: params.workspaceSessionId,
    output: "",
    error: errorMessage,
    isError: true,
    text: `Submission to coding agent failed: ${errorMessage}`,
  };
}

export function recoverInitialReservation(
  config: BridgeConfig,
  workspaceSessionId: string,
  reservation: { workSessionId: string; taskFingerprint: string },
  fingerprint: string,
  legacyV3Fingerprint?: string,
): DurableDispatchResult {
  const workSessionId = reservation.workSessionId;
  const session = config.workSessions.get(workSessionId);
  const denied = requireWorkSessionRead(config, workSessionId);
  if (denied || session?.workspaceSessionId !== workspaceSessionId || reservation.taskFingerprint !== fingerprint) {
    const isHistoricalV3 = Boolean(legacyV3Fingerprint && reservation.taskFingerprint === legacyV3Fingerprint);
    const text = denied?.content?.[0]?.text ?? (isHistoricalV3
      ? "This reservation uses a historical v3 intent fingerprint (prior to reportDepth versioning); reconcile the recorded reservation instead of launching again."
      : "This reservation was already used with different task content or a historical intent; reconcile it instead of launching again.");
    return { status: "failed", workspaceSessionId, workSessionId, error: text, text, isError: true };
  }
  const run = config.agentRegistry.getRunByWorkSessionId(workSessionId);
  const first = run ? config.agentRegistry.listDispatchAttemptsForRun(run.runId)[0] : undefined;
  // An accepted first attempt is the receipt for this reservation. Later
  // feedback/dispatch generations never replace the initial receipt.
  if (run && first?.status === "accepted") {
    const receipt = config.eventStore.getLatestEventByTypesForSession?.(workSessionId, ["agent.dispatch.initial_receipt"]);
    const payload = receipt?.payload;
    const original = payload?.runId === run.runId && payload.dispatchIdempotencyKey === first.dispatchIdempotencyKey
      ? payload.route as Partial<DurableDispatchResult> | undefined : undefined;
    if (!original) {
      const text = "The original dispatch was accepted, but its original route receipt is unavailable. Reconcile the recorded attempt; no worker was launched.";
      return { status: "uncertain", workSessionId, workspaceSessionId, runId: run.runId, remoteRunId: first.remoteRunId, error: text, text, retryable: false };
    }
    const route = {
      reviewRouteId: original.reviewRouteId, reviewDeliveryTransport: original.reviewDeliveryTransport,
      reviewSettlementMode: original.reviewSettlementMode, reviewReturnPathPrincipalId: original.reviewReturnPathPrincipalId,
      reviewConnectorIdentity: original.reviewConnectorIdentity, reviewThreadId: original.reviewThreadId,
      webuiProvider: original.webuiProvider, webuiProjectBindingId: original.webuiProjectBindingId,
      webuiProjectBindingRevision: original.webuiProjectBindingRevision,
      reviewerTransport: original.reviewerTransport, reviewInvocationMode: original.reviewInvocationMode,
      reviewEnrollmentId: original.reviewEnrollmentId,
    };
    return { ...route, status: "accepted", workspaceSessionId, workSessionId, runId: run.runId,
      remoteRunId: first.remoteRunId, agentName: run.agentName, agentId: first.agentId,
      text: "Original recorded dispatch returned without launching a worker." };
  }
  const nonStart = !run && config.eventStore.getLatestEventByTypesForSession?.(workSessionId, ["agent.dispatch.initial_not_started"]);
  if (nonStart || (first && ["failed", "unstarted", "rejected"].includes(first.status))) {
    const text = "The original dispatch has a definitive non-acceptance receipt. Use an explicitly authorized new intent after recovery; this reservation will never launch another worker.";
    return { status: "failed", workspaceSessionId, workSessionId, runId: run?.runId, error: text, text, retryable: false, isError: true };
  }
  const text = "A prior reserved dispatch has no settled acceptance receipt. Reconcile the original operation; no new worker was launched.";
  return { status: "uncertain", workspaceSessionId, workSessionId, runId: run?.runId, error: text, text };
}

/** Persist original route identity before any adapter send. Failure must
 * prevent launch, not return an accepted receipt synthesized from live state. */
export function recordInitialDispatchReceipt(
  config: BridgeConfig, workSessionId: string, runId: string, dispatchIdempotencyKey: string,
  route: Partial<DurableDispatchResult> | undefined,
  selected: { agentName: string; agentId: string; attemptNumber: number },
): void {
  config.eventStore.appendEvent({ type: "agent.dispatch.initial_receipt", sessionId: workSessionId,
    payload: { runId, dispatchIdempotencyKey, ...selected, route: route ?? {} } }, { publish: false });
}

export function recordInitialNonStart(config: BridgeConfig, workSessionId: string, key: string, reason: string): void {
  config.eventStore.appendEvent({ type: "agent.dispatch.initial_not_started", sessionId: workSessionId,
    payload: { dispatchIdempotencyKey: key, reason } }, { publish: false });
}
