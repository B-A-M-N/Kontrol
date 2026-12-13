/**
 * Durable dispatch execution coordinator (R-007): composes target resolution,
 * review-route & mission preflight, session admission, lease acquisition,
 * replay/reconciliation, and ACP launch.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { callRemoteAgent } from "../../acp-gateway.js";
import { checkQualificationWindowDispatchAdmission } from "../../deployment/qualification-window.js";
import { requiresReviewerApproval } from "../../work-sessions/types.js";
import type { BridgeConfig } from "../context.js";
import { deriveStableDispatchKey } from "../dispatch-identity.js";
import {
  acquireCheckoutModifyLease,
  captureMissionBaseline,
  checkoutLeaseMetadata,
  renderMissionPrompt,
  supportsProxyReviewBarrier,
  usesProxyManagedTransport,
  workSessionInstructions,
} from "../shared.js";
import {
  canonicalIntentFingerprint,
  type DurableDispatchInput,
  type DurableDispatchResult,
} from "./intent.js";
import {
  createRollbackHandler,
  dispatchToPullParticipant,
  reconcileDispatchException,
  resolveReplayResult,
  type SupervisorRunLike,
} from "./reservation-reconciler.js";
import { prepareReviewRoute } from "./review-route-planner.js";
import { admitWorkSessionForDispatch } from "./session-admission.js";
import { resolveDispatchTarget } from "./transport-resolution.js";

export async function dispatchToRegisteredAgent(
  config: BridgeConfig,
  input: DurableDispatchInput,
): Promise<DurableDispatchResult> {
  const { task, workspaceSessionId, agentName, participantId } = input;

  const windowAdmission = checkQualificationWindowDispatchAdmission({
    stateDir: config.serverConfig?.stateDir,
    db: config.db,
    serverConfig: config.serverConfig,
    buildMetaPath: join(dirname(fileURLToPath(import.meta.url)), "..", "..", "build-meta.json"),
    qualificationKind: input.qualificationKind,
    isAutonomous: false,
  });
  if (!windowAdmission.allowed) {
    const text = windowAdmission.reason ?? "Dispatch is blocked by the active qualification window.";
    return { status: "failed", workspaceSessionId, error: text, isError: true, text };
  }

  const target = await resolveDispatchTarget(config, {
    workspaceSessionId,
    agentName,
    participantId,
  });
  if (!target.ok) {
    if (input.dispatchIntent === "optional_assist") {
      return {
        status: "unavailable",
        workspaceSessionId,
        retryable: false,
        fallback: "direct_workspace",
        reason: target.reason,
        text: `${target.reason} Continue in the direct workspace; no alternate ACP route was attempted.`,
      };
    }
    return { status: "unavailable", workspaceSessionId, reason: target.reason, isError: true, text: target.reason };
  }

  if (target.mode === "participant_pull") {
    return dispatchToPullParticipant(config, input, target.participant);
  }

  const peer = target.peer;
  const selectedAgentName = peer.name;

  const effectiveCompletionPolicy = input.mission
    ? "reviewer_approval_required"
    : input.completionPolicy ?? "reviewer_approval_required";
  const effectiveWorkflowMode: "direct" | "kontrol_enforced" | undefined =
    input.workflowMode
    ?? input.mission?.workflowMode
    ?? (requiresReviewerApproval(effectiveCompletionPolicy) ? "kontrol_enforced" : undefined);

  if (
    effectiveWorkflowMode === "kontrol_enforced"
    && requiresReviewerApproval(effectiveCompletionPolicy)
    && usesProxyManagedTransport(peer)
    && !supportsProxyReviewBarrier(peer)
  ) {
    const text = `Selected proxy adapter "${peer.name}" advertises native-acp without review-barrier capability; refusing kontrol_enforced reviewed dispatch.`;
    return { status: "failed", workspaceSessionId, error: text, isError: true, text };
  }

  const reviewRouteRequired =
    !input.mission
    && requiresReviewerApproval(effectiveCompletionPolicy)
    && effectiveWorkflowMode === "kontrol_enforced";
  const preparedReviewRoute = await prepareReviewRoute(config, {
    workspaceSessionId,
    existingWorkSessionId: input.workSessionId,
    review: input.review,
    reviewRouteRequired,
  });
  if (!preparedReviewRoute.ok) {
    return {
      status: "failed",
      workspaceSessionId,
      error: preparedReviewRoute.message,
      isError: true,
      text: preparedReviewRoute.message,
    };
  }
  const reviewRoutePlan = preparedReviewRoute.plan;

  if (input.mission) {
    const criteria = (input.mission.acceptanceCriteria as Array<{ priority?: string }> | undefined) ?? [];
    if (criteria.filter((c) => (c.priority ?? "required") === "required").length === 0) {
      const text = "Mission contract requires at least one required acceptance criterion.";
      return { status: "failed", workspaceSessionId, error: text, isError: true, text };
    }
    if (!config.missionLedger) {
      const text = "Mission contract supplied, but mission ledger is unavailable.";
      return { status: "failed", workspaceSessionId, error: text, isError: true, text };
    }
  }

  let missionBaseline: Awaited<ReturnType<typeof captureMissionBaseline>> | undefined;
  if (input.mission && config.missionLedger) {
    try {
      missionBaseline = await captureMissionBaseline(config, workspaceSessionId);
    } catch (error) {
      const text = `Cannot dispatch a supervised mission without a durable workspace baseline: ${error instanceof Error ? error.message : String(error)}`;
      return { status: "failed", workspaceSessionId, error: text, isError: true, text };
    }
  }

  const { canonicalIntent, intentFingerprint } = canonicalIntentFingerprint({
    task,
    agentName: input.agentName,
    completionPolicy: effectiveCompletionPolicy,
    workflowMode: effectiveWorkflowMode,
    taskKind: input.taskKind,
    review: input.review,
    mission: input.mission,
    missionBaseline,
  });

  const admitted = await admitWorkSessionForDispatch(config, {
    input,
    workspaceSessionId,
    effectiveCompletionPolicy,
    effectiveWorkflowMode,
    intentFingerprint,
    reviewRoutePlan,
  });
  if (!admitted.ok) return admitted.result;
  const { workSessionId: wsId, createdSessionForDispatch, attachedReviewRoute } = admitted;

  const previousLease = !createdSessionForDispatch ? config.workSessions.getWorkspaceLeaseForSession(wsId) : undefined;
  const activePreviousLease =
    previousLease && Date.parse(previousLease.expiresAt) > Date.now() ? previousLease : undefined;
  const leaseError = await acquireCheckoutModifyLease(config, workspaceSessionId, wsId, {
    takeover: !createdSessionForDispatch,
  });
  if (leaseError) {
    if (createdSessionForDispatch) config.workSessions.updateStatus(wsId, "cancelled");
    const text = (leaseError.content?.[0]?.text as string) ?? "Workspace lease conflict.";
    return { status: "failed", workspaceSessionId, workSessionId: wsId, error: text, isError: true, text };
  }

  // K-O28-007: Pin the exact pre-dispatch working-tree snapshot for this work
  // session AFTER acquiring the workspace mutation lease and BEFORE launching
  // the worker so pre-existing unrelated workspace changes are preserved and
  // never falsely attributed to the worker's submission diff.
  if (createdSessionForDispatch && config.reviewCheckpoints?.captureWorkSessionBaseline) {
    try {
      const ws = config.workspaces.getWorkspace(workspaceSessionId);
      await config.reviewCheckpoints.captureWorkSessionBaseline({
        workspaceId: workspaceSessionId,
        root: ws.root,
        workSessionId: wsId,
      });
    } catch {
      // Non-fatal fallback only when checkpoint backend is unavailable on a
      // non-capturable root; mission paths already enforce durable baseline above.
    }
  }
  const dispatchLease = config.workSessions.getWorkspaceLeaseForSession(wsId);
  const runBeforeDispatch = config.agentRegistry.getRunByWorkSessionId(wsId);
  const priorAttemptKey = runBeforeDispatch
    ? config.agentRegistry.getLatestDispatchAttemptForRun(runBeforeDispatch.runId)?.dispatchIdempotencyKey
    : undefined;

  const wsForIdentity = config.workSessions.get(wsId);
  const stableDispatchKey = deriveStableDispatchKey(config.agentRegistry, runBeforeDispatch?.runId, {
    workSessionId: wsId,
    intentId: input.clientMutationId ?? (createdSessionForDispatch ? "initial" : (wsForIdentity?.latestFeedback?.id ?? "initial")),
    feedbackEpoch: wsForIdentity?.reviewEpoch ?? 0,
    latestFeedbackId: wsForIdentity?.latestFeedback?.id,
    agentId: peer.id,
    task: `${canonicalIntent}\n\n${workSessionInstructions(wsId, peer, { task, taskKind: wsForIdentity?.taskKind, taskContract: wsForIdentity?.taskContract, auditCoverage: wsForIdentity?.auditCoverage })}`,
  });
  const replayResult = resolveReplayResult(config, {
    stableDispatchKey,
    workSessionId: wsId,
    workspaceSessionId,
    agentName: selectedAgentName,
    agentId: peer.id,
  });
  if (replayResult) return replayResult;

  let supervisorRun: SupervisorRunLike | undefined;
  const rollbackDispatch = createRollbackHandler(config, {
    workSessionId: wsId,
    createdSessionForDispatch,
    activePreviousLease,
    dispatchLease,
    getSupervisorRun: () => supervisorRun,
  });

  try {
    let dispatchTask = task;
    if (input.mission && config.missionLedger) {
      const mission = config.missionLedger.createMission({
        workSessionId: wsId,
        workspaceSessionId,
        objective: input.mission.objective,
        desiredOutcome: input.mission.desiredOutcome,
        constraints: input.mission.constraints,
        nonGoals: input.mission.nonGoals,
        acceptanceCriteria: input.mission.acceptanceCriteria,
        supervisorInstructions: input.mission.supervisorInstructions,
        maxCorrectionRounds: input.mission.maxCorrectionRounds,
        finalVerification: input.mission.finalVerification,
        reviewCoverage: input.mission.reviewCoverage,
        completionClaim: input.mission.completionClaim,
        outcomeEvidence: input.mission.outcomeEvidence,
        outcomeExpectedBehavior: input.mission.outcomeExpectedBehavior,
        ...missionBaseline!,
      });
      supervisorRun = config.supervisorRuns?.create({
        missionId: mission.id,
        workSessionId: wsId,
        workspaceSessionId,
        autonomyMode: input.mission.autonomyMode,
        approvalMode: input.mission.approvalMode,
        decisionMode: input.mission.decisionMode ?? config.serverConfig?.supervisorDecisionMode,
        maxWallTimeMs: input.mission.maxWallTimeMinutes ? input.mission.maxWallTimeMinutes * 60_000 : undefined,
      });
      config.missionLedger.createWorkOrder(mission.id, wsId, input.mission.workOrder ?? { objectiveForThisTurn: task });
      dispatchTask = renderMissionPrompt(config, wsId, task);
    }

    const result = await callRemoteAgent(
      {
        agentRegistry: config.agentRegistry,
        workspaces: config.workspaces,
        workSessions: config.workSessions,
        eventStore: config.eventStore,
        adapterSecret: config.adapterSecret,
      },
      {
        agentUrl: peer.url,
        agentName: selectedAgentName,
        agentId: peer.id,
        task: `${dispatchTask}\n\n${workSessionInstructions(wsId, peer, { task, taskKind: wsForIdentity?.taskKind, taskContract: wsForIdentity?.taskContract, auditCoverage: wsForIdentity?.auditCoverage })}`,
        workspaceSessionId,
        workSessionId: wsId,
        dispatchIdempotencyKey: stableDispatchKey,
        existingRunId: runBeforeDispatch?.runId,
        ...checkoutLeaseMetadata(config, wsId),
        mode: "async",
        fireAndForget: true,
      },
    );

    if (result.status === "uncertain") {
      if (supervisorRun && config.supervisorRuns) {
        try {
          config.supervisorRuns.transition({
            id: supervisorRun.id,
            expectedStatus: "created",
            expectedRevision: supervisorRun.revision,
            nextStatus: "worker_active",
            lastError: result.error ?? "ACP dispatch acceptance is uncertain; reconciliation is pending.",
          });
        } catch { /* reconciliation owns durable state */ }
      }
      config.eventStore.appendEvent({
        type: "agent.dispatch.uncertain",
        sessionId: wsId,
        payload: { runId: result.runId, reason: result.error ?? "ACP dispatch acceptance is uncertain." },
      });
      return {
        status: "uncertain",
        runId: result.runId,
        remoteRunId: result.remoteRunId,
        workSessionId: wsId,
        workspaceSessionId,
        agentName: selectedAgentName,
        agentId: peer.id,
        output: result.output,
        error: result.error,
        retryable: false,
        text: `${selectedAgentName}: dispatch acceptance is uncertain. Run ${result.runId} remains attached to this work session while Kontrol reconciles the original launch.`,
      };
    }
    if (result.status === "failed") {
      rollbackDispatch(result.error ?? "ACP dispatch failed", result.runId);
      const text = result.error ?? "ACP call failed with no error detail.";
      return {
        status: "failed",
        runId: result.runId,
        remoteRunId: result.remoteRunId,
        workSessionId: wsId,
        workspaceSessionId,
        agentName: selectedAgentName,
        agentId: peer.id,
        output: result.output,
        error: result.error,
        isError: true,
        text,
      };
    }
    if (supervisorRun && config.supervisorRuns) {
      try {
        config.supervisorRuns.transition({
          id: supervisorRun.id,
          expectedStatus: "created",
          expectedRevision: supervisorRun.revision,
          nextStatus: "worker_active",
        });
      } catch { /* worker is already accepted */ }
    }
    return {
      status: "accepted",
      runId: result.runId,
      remoteRunId: result.remoteRunId,
      workSessionId: wsId,
      workspaceSessionId,
      agentName: selectedAgentName,
      agentId: peer.id,
      ...attachedReviewRoute,
      output: result.output || "(no output)",
      text: result.output || "(no output)",
    };
  } catch (error) {
    return reconcileDispatchException(config, {
      workSessionId: wsId,
      workspaceSessionId,
      priorAttemptKey,
      supervisorRun,
      error,
      rollbackDispatch,
    });
  }
}
