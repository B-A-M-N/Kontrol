/**
 * Singleton continuation dispatcher + supervisor runtime composition. The
 * dispatcher is owned by the Kontrol process, not by an individual MCP client
 * connection, and shares the SAME liveWaiters instance used by every
 * createMcpServer so a parked agent suppresses duplicate dispatch. Extracted
 * verbatim from src/server.ts (P1.2); the createServer closures become an
 * explicit dependency object.
 */
import {
  createContinuationDispatcher,
  type BridgeConfig,
  type ContinuationDispatcher,
  type LiveWaiterRegistry,
} from "../acp-bridge.js";
import { createSupervisorRuntime } from "../supervisor-runtime.js";
import { createReplyDispatcher } from "../bridge/reply-dispatcher.js";
import { createScheduledJobRuntime } from "../scheduling/scheduled-job-runtime.js";
import { dispatchScheduledJob, scheduledPeerJobId } from "../scheduling/scheduled-job-dispatch.js";
import { getPeerJobStore } from "../peer/jobs/store.js";
import { cancelRemoteRun, lookupPeerDispatch } from "../acp-gateway.js";
import { hasConfirmedWorkerAttemptExit } from "../acp-registry.js";
import { verifyMissionSubmission } from "../mission-verifier.js";
import { missionVerificationOptionsFromConfig } from "../bridge/verification-options.js";
import { submissionSnapshotFields } from "../supervisor/decision-engine.js";
import { createWebUiSupervisorCoordinator } from "../supervisor/webui-coordinator.js";
import { createCorrectionService } from "../supervisor/correction-service.js";
import { createApprovalService } from "../supervisor/approval-service.js";
import { createWorkSessionHandoffService } from "../work-session-handoff/service.js";
import { createSupervisorModelDecisionStore } from "../supervisor-model/decision-store.js";
import type { ServerConfig } from "../config.js";

type SupervisorRuntime = ReturnType<typeof createSupervisorRuntime>;
type DispatchOutbox = NonNullable<BridgeConfig["dispatchOutbox"]>;
type MissionLedger = NonNullable<BridgeConfig["missionLedger"]>;
type SupervisorRuns = NonNullable<BridgeConfig["supervisorRuns"]>;
type RecordPhaseTiming = (phase: string, ms: number) => void;

export interface AcpRuntimeDeps {
  readonly config: ServerConfig;
  readonly bridge: Omit<BridgeConfig, "onSupervisorResume" | "knownAgents" | "adapterSecret" | "reviewWorkflow" | "db" | "approvalRequests"> & {
    dispatchOutbox: DispatchOutbox;
    missionLedger: MissionLedger;
    supervisorRuns: SupervisorRuns;
  };
  readonly reviewWorkflow: import("../review-workflow.js").ReviewWorkflowService;
  readonly recordPhaseTiming: RecordPhaseTiming;
  /** Server-owned database handle for the scheduler runtime's durable reads. */
  readonly database?: import("../db/client.js").DatabaseHandle;
}

export interface AcpRuntimeHandles {
  readonly dispatcher: ContinuationDispatcher;
  readonly supervisorRuntime: SupervisorRuntime;
  readonly replyDispatcher: import("../bridge/reply-dispatcher.js").ReplyDispatcher;
  readonly scheduledJobRuntime?: import("../scheduling/scheduled-job-runtime.js").ScheduledJobRuntime;
  readonly reconcileScheduledJob: (jobId: string) => Promise<import("../scheduling/scheduled-job-store.js").ScheduledJob | undefined>;
}

export function createAcpRuntime(deps: AcpRuntimeDeps): AcpRuntimeHandles {
  const { config, bridge, reviewWorkflow, recordPhaseTiming, database } = deps;
  const {
    workspaces,
    workSessions,
    reviewCheckpoints,
    agentRegistry,
    eventStore,
    continuationManager,
    dispatchOutbox,
    missionLedger,
    supervisorRuns,
    agentMessages,
    liveWaiters,
    scheduledJobs,
  } = bridge;
  let supervisorRuntime: SupervisorRuntime | undefined;
  let scheduledJobRuntime: import("../scheduling/scheduled-job-runtime.js").ScheduledJobRuntime | undefined;
  const bridgeBase: BridgeConfig = {
    db: database,
    workspaces,
    workSessions,
    reviewCheckpoints,
    agentRegistry,
    eventStore,
    continuationManager,
    dispatchOutbox,
    reviewWorkflow,
    reviewRoutes: bridge.reviewRoutes,
    reviewThreads: bridge.reviewThreads,
    missionLedger,
    supervisorRuns,
    onSupervisorResume: (workSessionId) => supervisorRuntime?.wake(workSessionId),
    agentMessages,
    knownAgents: config.acpKnownAgents,
    adapterSecret: config.acpAdapterSecret,
    serverConfig: config,
    liveWaiters,
    scheduledJobs,
    reconcileScheduledJob: undefined,
    onScheduledJobCreated: () => scheduledJobRuntime?.wake(),
  };
  const dispatcher = createContinuationDispatcher(bridgeBase);
  dispatcher.start();
  const replyDispatcher = createReplyDispatcher(bridgeBase);
  replyDispatcher.start();
  const modelDecisions = database ? createSupervisorModelDecisionStore(database) : bridge.modelDecisions;
  const handoffService = createWorkSessionHandoffService({
    workSessions,
    agentRegistry,
    eventStore,
    missionLedger,
    adapterSecret: config.acpAdapterSecret,
  });
  const decisionEngine = createWebUiSupervisorCoordinator({
    db: database,
    missionLedger,
    workSessions,
    supervisorRuns,
    agentRegistry,
    decisionStore: modelDecisions,
    reviewRoutes: bridge.reviewRoutes,
    reviewThreads: bridge.reviewThreads,
    reviewBrowserJobs: bridge.reviewBrowserJobs,
    dispatchOutbox,
    maxInputBytes: config.supervisorModelMaxInputBytes,
    webUiTimeoutMs: config.supervisorWebUiTimeoutMs,
  });
  const correctionService = createCorrectionService({
    missionLedger,
    workSessions,
    reviewWorkflow,
    eventStore,
    reviewRoutes: bridge.reviewRoutes,
    handoffService,
  });
  const approvalService = createApprovalService({ missionLedger, workSessions, reviewWorkflow });
  supervisorRuntime = createSupervisorRuntime({
    outbox: dispatchOutbox,
    events: eventStore,
    runs: supervisorRuns,
    // P0.3: config-injected; the env fallback inside supervisor-runtime is
    // then dead for server paths.
    maxInflight: config.supervisorMaxInflight,
    onVerify: async (workSessionId, deadlineAt, submission) => {
      await verifyMissionSubmission({
        workSessionId,
        ...missionVerificationOptionsFromConfig(config),
        missionLedger,
        workSessions,
        workspaces,
        reviewCheckpoints,
        deadlineAtMs: deadlineAt ? Date.parse(deadlineAt) : undefined,
        submissionId: submission?.id,
        reviewEpoch: submission?.reviewEpoch,
      });
    },
    onEvaluate: (workSessionId) => decisionEngine.evaluate(workSessionId),
    onEvaluationWatchdogTimeout: ({ decisionId, reason }) => {
      modelDecisions?.recordFailed(decisionId, {
        category: "timeout_before_response",
        error: reason,
      });
      const abandoned = bridge.reviewBrowserJobs?.abandonSupervisorDecision({
        decisionId,
        reasonCode: "webui_evaluation_timeout",
        reason,
      });
      if (abandoned?.freshTargets.length && bridge.reviewBrowserController) {
        for (const target of abandoned.freshTargets) {
          void bridge.reviewBrowserController
            .closeFreshTurnTarget(target.profileId, target.targetId, {
              attemptId: target.attemptId,
              reason: "supervisor_watchdog_timeout",
            })
            .catch(() => undefined);
        }
      }
    },
    hasCompletedEvaluationDecision: (workSessionId, supervisorRevision) => {
      const latest = modelDecisions?.getLatestForWorkSession(workSessionId);
      return Boolean(
        latest
        && latest.supervisorRevision === supervisorRevision
        && latest.dispatchState === "completed"
        && latest.normalizedDecision,
      );
    },
    onReconcileCommittedDecision: async (workSessionId, supervisorRevision, explicitDecisionId) => {
      const latest = explicitDecisionId
        ? modelDecisions?.getById(explicitDecisionId)
        : modelDecisions?.getLatestForWorkSession(workSessionId);
      if (
        !latest
        || latest.workSessionId !== workSessionId
        || latest.supervisorRevision !== supervisorRevision
        || latest.dispatchState !== "completed"
      ) {
        return;
      }
      const freshTargets = bridge.reviewBrowserJobs?.settleForSupervisorDecision({
        decisionId: latest.id,
      }) ?? [];
      for (const target of freshTargets) {
        await bridge.reviewBrowserController?.closeFreshTurnTarget(target.profileId, target.targetId).catch(() => undefined);
      }
    },
    onTiming: (sample) => {
      recordPhaseTiming(`supervisor.${sample.stage}.event_to_claim`, sample.eventToClaimMs);
      recordPhaseTiming(`supervisor.${sample.stage}.total`, sample.totalMs);
      if (sample.verificationMs !== undefined) recordPhaseTiming("supervisor.verification.duration", sample.verificationMs);
      if (sample.evaluationMs !== undefined) recordPhaseTiming("supervisor.evaluation.duration", sample.evaluationMs);
    },
    getProgressSnapshot: (workSessionId, evaluation) => decisionEngine.getProgressSnapshot(workSessionId, evaluation),
    onCorrect: (workSessionId, reasons, semanticPlan) => correctionService.applyCorrection({
      workSessionId,
      reasons,
      semanticPlan: semanticPlan as import("../supervisor/types.js").SupervisorSemanticPlan | undefined,
    }),
    currentSubmission: (workSessionId) => {
      const session = workSessions.get(workSessionId);
      if (session?.status !== "awaiting_review") return undefined;
      const submission = session.latestSubmission;
      return submission?.id ? { id: submission.id, ...submissionSnapshotFields(submission), reviewEpoch: submission.reviewEpoch } : undefined;
    },
    currentSessionStatus: (workSessionId) => workSessions.get(workSessionId)?.status,
    currentApproval: (workSessionId) => {
      const latest = workSessions.get(workSessionId)?.latestSubmission;
      return missionLedger.canApprove(workSessionId, latest?.id ? { submissionId: latest.id, ...submissionSnapshotFields(latest), reviewEpoch: latest.reviewEpoch } : {});
    },
    onApprove: (workSessionId) => approvalService.approveIfAuthorized(workSessionId),
  });
  supervisorRuntime.start();

  // S02: durable scheduling. The scheduler triggers the canonical ACP dispatch
  // path for due jobs; it never becomes a second supervisor.
  if (scheduledJobs) {
    if (!database) throw new Error("Scheduled-job runtime requires the server database handle.");
    scheduledJobRuntime = createScheduledJobRuntime({
      database,
      jobs: scheduledJobs,
      events: eventStore,
      peerJobs: getPeerJobStore(),
      dispatchOutbox,
      dispatch: async (jobId, attempt) => {
        const job = scheduledJobs.get(jobId);
        if (!job) return { status: "failed" as const, reason: `Unknown scheduled job: ${jobId}` };
        const outcome = await dispatchScheduledJob(bridgeBase, scheduledJobs, job, {
          dispatchId: attempt.dispatchId,
          dispatchAttemptId: attempt.dispatchAttemptId,
          peerJobStore: getPeerJobStore(),
        });
        if (outcome.workSessionId) {
          // The server-owned scheduled lifecycle projection consumes events
          // independently of this dispatch request's lifetime.
        }
        return {
          status: outcome.status,
          workSessionId: outcome.workSessionId,
          runId: outcome.runId,
          remoteRunId: outcome.remoteRunId,
          attemptNumber: outcome.attemptNumber,
          dispatchId: attempt.dispatchId,
          executionReceipt: outcome.executionReceipt,
          reason: outcome.reason,
          failureClass: outcome.failureClass,
          probeResult: outcome.probeResult,
        };
      },
      reconcileDispatch: async (input) => {
        const peerTargetJob = scheduledJobs.get(input.jobId);
        if (peerTargetJob?.dispatchTarget.kind === "peer_pull") {
          const peerJobStore = getPeerJobStore();
          if (!peerJobStore) {
            return { status: "operator_intervention", reason: "Peer-job storage is unavailable while reconciling the scheduled peer dispatch." };
          }
          const initialPeerJob = peerJobStore.getJob(scheduledPeerJobId(input.dispatchId));
          const peerJob = peerTargetJob.workSessionId
            ? peerJobStore.getLatestJobForWorkSession(peerTargetJob.dispatchTarget.peerId, peerTargetJob.workSessionId) ?? initialPeerJob
            : initialPeerJob;
          if (!peerJob) {
            return { status: "unstarted", reason: "The deterministic peer-job identity is absent from the shared durable store; no peer dispatch was committed." };
          }
          if (peerJob.workSessionId !== peerTargetJob.workSessionId || peerJob.workspaceSessionId !== peerTargetJob.projectId
            || peerJob.schedulerDispatchId !== input.dispatchId) {
            return { status: "operator_intervention", reason: "The durable peer job does not match its scheduled work-session or workspace binding." };
          }
          return {
            status: "accepted",
            workSessionId: peerJob.workSessionId,
            dispatchId: input.dispatchId,
            reason: `Durable peer job ${peerJob.jobId} is ${peerJob.status}.`,
          };
        }
        const attempt = agentRegistry.getDispatchAttemptByIdempotencyKey(input.dispatchId);
        if (!attempt) {
          return { status: "operator_intervention", reason: `No durable ACP attempt is bound to dispatch ${input.dispatchId}.` };
        }
        const scheduledJob = scheduledJobs.get(input.jobId);
        const scheduledAttempt = scheduledJobs.getAttempt(input.jobId, input.dispatchAttemptId);
        const readOnlyAudit = scheduledJob?.executionMode === "read_only_audit";
        const boundedFileWrite = scheduledJob?.executionMode === "bounded_file_write";
        const expectedReceipt = readOnlyAudit ? {
          workSessionId: scheduledJob.workSessionId,
          workspaceSessionId: scheduledJob.projectId,
          parentRunId: attempt.runId,
          attemptNumber: attempt.attemptNumber ?? 1,
          dispatchIdempotencyKey: attempt.dispatchIdempotencyKey,
        } : undefined;
        const run = agentRegistry.getRun(attempt.runId);
        if (!run) return { status: "operator_intervention", reason: `ACP run ${attempt.runId} for dispatch ${input.dispatchId} is missing.` };
        const terminalStatus = (status: string): "completed" | "failed" | "cancelled" | undefined => {
          if (status === "approved") return "completed";
          if (status === "rejected" || status === "failed" || status === "failed_protocol") return "failed";
          if (status === "cancelled") return "cancelled";
          return undefined;
        };
        const terminal = terminalStatus(run.status);
        if (terminal) return {
          status: "terminal",
          terminalStatus: terminal,
          workSessionId: run.workSessionId,
          runId: run.runId,
          remoteRunId: attempt.remoteRunId,
          dispatchId: attempt.dispatchIdempotencyKey,
          attemptNumber: attempt.attemptNumber,
          executionReceipt: scheduledAttempt?.executionReceipt as import("../acp-gateway.js").ReadOnlyExecutionReceipt | undefined,
        };
        if (attempt.status === "unstarted") return { status: "unstarted", reason: run.errorMessage };
        if (attempt.status === "rejected") return { status: "terminal", terminalStatus: "failed", workSessionId: run.workSessionId, runId: run.runId, reason: run.errorMessage };
        if (attempt.status === "accepted") {
          if (run.status === "created" || run.status === "dispatch_uncertain" || run.status === "resuming") {
            agentRegistry.updateRun(run.runId, { status: "running", remoteRunId: attempt.remoteRunId });
          }
          if (!readOnlyAudit || scheduledAttempt?.executionReceipt) {
            return { status: "accepted", workSessionId: run.workSessionId, runId: run.runId, remoteRunId: attempt.remoteRunId, dispatchId: attempt.dispatchIdempotencyKey, attemptNumber: attempt.attemptNumber, executionReceipt: scheduledAttempt?.executionReceipt as import("../acp-gateway.js").ReadOnlyExecutionReceipt | undefined };
          }
        }

        const agent = attempt.agentId ? agentRegistry.get(attempt.agentId) : undefined;
        if (!agent) {
          const ageMs = Date.now() - Date.parse(attempt.createdAt);
          return ageMs >= 10 * 60_000
            ? { status: "operator_intervention", reason: `Registered adapter ${attempt.agentId ?? "(unknown)"} is unavailable for dispatch reconciliation.` }
            : { status: "unresolved", reason: `Registered adapter ${attempt.agentId ?? "(unknown)"} is unavailable; dispatch remains uncertain.` };
        }
        const lookup = await lookupPeerDispatch({
          agentUrl: agent.url,
          adapterSecret: config.acpAdapterSecret,
          dispatchIdempotencyKey: input.dispatchId,
          expectedAgentId: attempt.agentId,
          requireExecutionReceipt: readOnlyAudit || boundedFileWrite,
          expectedExecutionMode: readOnlyAudit ? "read_only_audit" : boundedFileWrite ? "bounded_file_write" : undefined,
          expectedNetworkPolicy: readOnlyAudit || boundedFileWrite ? config.readOnlyExecutionNetworkPolicy : undefined,
          expectedReceipt,
        });
        if (lookup.status === "found") {
          agentRegistry.updateDispatchAttempt(input.dispatchId, {
            status: "accepted",
            remoteRunId: lookup.remoteRunId,
            ...(lookup.executionIdentityJson && lookup.executionIdentitySha256 ? {
              executionIdentityJson: lookup.executionIdentityJson,
              executionIdentitySha256: lookup.executionIdentitySha256,
              executionIdentitySource: lookup.executionIdentitySource ?? "peer_replay",
            } : {}),
          });
          if (run.status === "created" || run.status === "dispatch_uncertain" || run.status === "resuming") {
            agentRegistry.updateRun(run.runId, { status: "running", remoteRunId: lookup.remoteRunId });
          }
          return { status: "accepted", workSessionId: run.workSessionId, runId: run.runId, remoteRunId: lookup.remoteRunId, dispatchId: attempt.dispatchIdempotencyKey, attemptNumber: attempt.attemptNumber, executionReceipt: lookup.executionReceipt };
        }
        if (lookup.status === "unstarted") {
          agentRegistry.updateDispatchAttempt(input.dispatchId, { status: "unstarted" });
          return { status: "unstarted", reason: "Adapter lookup authoritatively confirmed no run was accepted." };
        }
        const ageMs = Date.now() - Date.parse(attempt.createdAt);
        return ageMs >= 10 * 60_000
          ? { status: "operator_intervention", reason: "Adapter has no authoritative dispatch record after ten minutes; automatic redelivery remains fenced." }
          : { status: "unresolved", reason: "Adapter lookup has not established whether the dispatch was accepted." };
      },
      reconcileCancellation: async (job) => {
        const requestId = job.cancellationRequestId;
        if (!requestId) return { state: "unknown", reason: "Cancellation has no durable request identity." };
        if (job.dispatchTarget.kind === "peer_pull") {
          const peerJobStore = getPeerJobStore();
          const scheduledAttempt = job.activeDispatchAttemptId
            ? scheduledJobs.getAttempt(job.id, job.activeDispatchAttemptId)
            : undefined;
          if (!peerJobStore || !scheduledAttempt) {
            return { state: "unknown", reason: "Peer-job storage or the exact scheduled dispatch attempt is unavailable; peer shutdown is unproven." };
          }
          const initialPeerJob = peerJobStore.getJob(scheduledPeerJobId(scheduledAttempt.dispatchId));
          const peerJob = job.workSessionId
            ? peerJobStore.getLatestJobForWorkSession(job.dispatchTarget.peerId, job.workSessionId) ?? initialPeerJob
            : initialPeerJob;
          if (!peerJob) {
            return { state: "not_dispatched", reason: "No durable peer job exists for the exact scheduled dispatch attempt." };
          }
          if (peerJob.schedulerDispatchId !== scheduledAttempt.dispatchId) {
            return { state: "unknown", reason: "The latest peer job is not bound to the exact scheduled dispatch attempt." };
          }
          const session = peerJob.workSessionId ? workSessions.get(peerJob.workSessionId) : undefined;
          if (peerJob.status === "cancelled") {
            if (session && session.status !== "cancelled") {
              reviewWorkflow.cancelSession({ sessionId: session.id, reason: "scheduled peer job cancellation confirmed" });
              reviewWorkflow.finalizeCancellation({
                sessionId: session.id,
                reason: "peer confirmed scheduled job cancellation",
                terminalProof: { kind: "peer_cancellation_receipt", peerJobId: peerJob.jobId },
              });
            }
            return { state: "worker_cancelled", reason: "The exact peer job is durably cancelled." };
          }
          if (peerJob.status === "pending") {
            peerJobStore.cancelUnclaimedJob(peerJob.jobId, Date.now());
            if (session && session.status !== "cancelled") {
              reviewWorkflow.cancelSession({ sessionId: session.id, reason: "scheduled peer job cancelled before claim" });
              reviewWorkflow.finalizeCancellation({
                sessionId: session.id,
                reason: "peer job was durably cancelled before claim",
                terminalProof: { kind: "peer_cancellation_receipt", peerJobId: peerJob.jobId },
              });
            }
            return { state: "not_dispatched", reason: "The peer job was still pending and has been durably cancelled before claim." };
          }
          if (["result_received", "staging", "awaiting_review", "review_changes_requested"].includes(peerJob.status)) {
            if (session && session.status !== "cancelling" && session.status !== "cancelled") {
              reviewWorkflow.cancelSession({ sessionId: session.id, reason: "scheduled peer work cancelled after worker result" });
            }
            if (session && session.status !== "cancelled") {
              reviewWorkflow.finalizeCancellation({
                sessionId: session.id,
                reason: "peer worker has stopped; scheduled work cancelled",
                terminalProof: { kind: "peer_cancellation_receipt", peerJobId: peerJob.jobId },
              });
            }
            return { state: "worker_stopped", reason: "The peer worker has stopped and its result is durably linked; the scheduled work session was cancelled." };
          }
          if (["completed", "failed"].includes(peerJob.status)) {
            return { state: "unknown", reason: `Peer job is terminal (${peerJob.status}); the linked review lifecycle remains authoritative.` };
          }
          peerJobStore.requestCancel(peerJob.jobId, Date.now());
          if (session && session.status !== "cancelling" && session.status !== "cancelled") {
            reviewWorkflow.cancelSession({ sessionId: session.id, reason: "scheduled peer job cancellation requested" });
          }
          return { state: "worker_active", reason: `Cancellation is recorded for peer job ${peerJob.jobId}; waiting for an exact peer acknowledgement.` };
        }
        if (!job.workSessionId) {
          return { state: "unknown", reason: "No correlated work session is available; worker absence is unproven." };
        }
        const session = workSessions.get(job.workSessionId);
        const run = agentRegistry.getRunByWorkSessionId(job.workSessionId);
        if (session?.status === "cancelled" || run?.status === "cancelled") {
          return { state: "worker_cancelled", reason: "The correlated work session or run is durably cancelled." };
        }
        if (!session || !run) {
          return { state: "unknown", reason: "The correlated work session or ACP run is missing; worker absence is unproven." };
        }
        if (["approved", "rejected", "failed", "failed_protocol"].includes(run.status)) {
          return { state: "unknown", reason: `The ACP run is already terminal (${run.status}); waiting for lifecycle projection.` };
        }

        if (hasConfirmedWorkerAttemptExit(run, agentRegistry.getLatestDispatchAttemptForRun(run.runId))) {
          reviewWorkflow.cancelSession({ sessionId: session.id, reason: "scheduled job cancellation requested" });
          reviewWorkflow.finalizeCancellation({
            sessionId: session.id,
            reason: "the current worker attempt had already exited",
            terminalProof: { kind: "confirmed_worker_exit", runId: run.runId },
          });
          return { state: "worker_stopped", reason: "The current worker attempt had already exited; the pending review was cancelled." };
        }

        reviewWorkflow.cancelSession({ sessionId: session.id, reason: "scheduled job cancellation requested" });
        if (!run.remoteRunId) {
          const attempt = agentRegistry.getLatestDispatchAttemptForRun(run.runId);
          if (attempt && ["unstarted", "rejected"].includes(attempt.status)) {
            return { state: "not_dispatched", reason: "The durable dispatch attempt confirms the adapter did not accept a run." };
          }
          return { state: "unknown", reason: "Remote run identity is unavailable while dispatch may still be active." };
        }
        const remote = await cancelRemoteRun({
          agentRegistry,
          workspaces,
          workSessions,
          adapterSecret: config.acpAdapterSecret,
        }, run);
        if (remote.status === 404) {
          return {
            state: "unknown",
            reason: "The adapter reports no active run; a durable terminal event is still required to confirm worker shutdown.",
          };
        }
        return remote.acknowledged
          ? { state: "termination_acknowledged", reason: "Adapter acknowledged termination; waiting for the durable worker-cancelled event." }
          : { state: "unknown", reason: `Remote worker state is unknown because termination was not confirmed: ${remote.error ?? "adapter unavailable"}` };
      },
    });
    scheduledJobRuntime.start();
  }

  return {
    dispatcher,
    supervisorRuntime,
    replyDispatcher,
    scheduledJobRuntime,
    reconcileScheduledJob: (jobId) => scheduledJobRuntime?.reconcileJob(jobId) ?? Promise.resolve(undefined),
  };
}
