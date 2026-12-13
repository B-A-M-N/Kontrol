/**
 * Dispatch reservation replay, rollback, uncertainty reconciliation, and
 * pull-transport participant execution binding helpers (R-007 / F-001).
 */
import { createParticipantStore } from "../../participants/store.js";
import { requiresReviewerApproval } from "../../work-sessions/types.js";
import type { SupervisorStatus } from "../../supervisor-runs.js";
import type { BridgeConfig } from "../context.js";
import { checkDispatchReplay } from "../dispatch-identity.js";
import {
  canonicalIntentFingerprint,
  type DurableDispatchInput,
  type DurableDispatchResult,
} from "./intent.js";
import { admitWorkSessionForDispatch } from "./session-admission.js";

export type SupervisorRunLike = {
  id: string;
  status: SupervisorStatus;
  revision: number;
};

export async function dispatchToPullParticipant(
  config: BridgeConfig,
  input: DurableDispatchInput,
  participant: { participantId: string; displayName: string },
): Promise<DurableDispatchResult> {
  const { task, workspaceSessionId } = input;
  const effectiveCompletionPolicy = input.mission
    ? "reviewer_approval_required"
    : input.completionPolicy ?? "reviewer_approval_required";
  const effectiveWorkflowMode: "direct" | "kontrol_enforced" | undefined =
    input.workflowMode
    ?? input.mission?.workflowMode
    ?? (requiresReviewerApproval(effectiveCompletionPolicy) ? "kontrol_enforced" : undefined);
  const { intentFingerprint } = canonicalIntentFingerprint({
    task,
    agentName: participant.displayName,
    completionPolicy: effectiveCompletionPolicy,
    workflowMode: effectiveWorkflowMode,
    taskKind: input.taskKind,
    review: input.review,
  });
  const admitted = await admitWorkSessionForDispatch(config, {
    input,
    workspaceSessionId,
    effectiveCompletionPolicy,
    effectiveWorkflowMode,
    intentFingerprint,
  });
  if (!admitted.ok) return admitted.result;
  const wsId = admitted.workSessionId;
  const run = config.agentRegistry.createRun({
    agentId: participant.participantId,
    agentName: participant.displayName,
    workSessionId: wsId,
    workspaceSessionId,
    inputPreview: task.slice(0, 160),
    inputTask: task,
  });
  const dispatchAttemptId = input.clientMutationId
    ? `pdisp_${input.clientMutationId}`
    : `pdisp_${run.runId}`;
  config.agentRegistry.beginDispatchAttempt({
    key: dispatchAttemptId,
    runId: run.runId,
    agentId: participant.participantId,
    attemptNumber: 1,
  });
  const pStore = createParticipantStore(config.db!);
  const claim = pStore.assignWorkSession({
    workSessionId: wsId,
    participantId: participant.participantId,
    runId: run.runId,
    dispatchAttemptId,
    idempotencyKey: input.clientMutationId,
  });
  return {
    status: "accepted",
    runId: run.runId,
    workSessionId: wsId,
    workspaceSessionId,
    agentName: participant.displayName,
    agentId: participant.participantId,
    participantId: participant.participantId,
    assignmentId: claim.assignmentId,
    text: `Assigned work session ${wsId} (assignment ${claim.assignmentId}) to pull-transport participant ${participant.displayName} (${participant.participantId}).`,
  };
}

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
    if (params.createdSessionForDispatch) {
      config.workSessions.updateStatus(params.workSessionId, "failed");
    } else if (params.activePreviousLease && params.dispatchLease) {
      config.workSessions.restoreWorkspaceLeaseForSession(params.activePreviousLease, params.dispatchLease.leaseNonce);
    } else {
      config.workSessions.releaseUnfencedWorkspaceLeasesForSession(params.workSessionId);
    }
    const supervisorRun = params.getSupervisorRun();
    if (supervisorRun && config.supervisorRuns) {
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
      type: params.createdSessionForDispatch ? "agent.run.failed" : "agent.dispatch.failed",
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
    const status = latestAttempt?.status === "accepted" ? correlatedRun?.status ?? "running" : "uncertain";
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
