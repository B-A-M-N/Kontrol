import { planDispatchMission, dispatchQualificationGate, guardedRouteConflict, pinDispatchBaseline, verifyInitialDispatchSnapshot, assertInitialDispatchBoundary, pinReviewAuthority } from "./preflight.js";
import { createLeasedMissionState } from "../../mission-control/leased-state.js";
import { attachMissionSupervisorTransport } from "../../mission-control/supervisor-transport.js";
/**
 * Durable dispatch execution coordinator (R-007): composes target resolution,
 * review-route & mission preflight, session admission, lease acquisition,
 * replay/reconciliation, and ACP launch.
 */
import { callRemoteAgent } from "../../acp-gateway.js";
import { requiresReviewerApproval, workSessionDispatchBlockReason } from "../../work-sessions/types.js";
import type { BridgeConfig } from "../context.js";
import { deriveStableDispatchKey } from "../dispatch-identity.js";
import {
  acquireCheckoutModifyLease,
  checkoutLeaseMetadata,
  renderMissionPrompt,
  requireWorkSessionRead,
  requireWorkSessionMutation,
  reviewedProxyCapabilityDenial,
  usesProxyManagedTransport,
  workSessionInstructions,
} from "../shared.js";
import {
  canonicalIntentFingerprint,
  resolveDispatchPolicy,
  type DurableDispatchInput,
  type DurableDispatchResult,
} from "./intent.js";
import {
  createRollbackHandler,
  reconcileDispatchException,
  resolveReplayResult,
  recoverInitialReservation, recordInitialDispatchReceipt, recordInitialNonStart,
  type SupervisorRunLike,
} from "./reservation-reconciler.js";
import { attachReviewRoute } from "./review-route-attacher.js";
import { prepareReviewRoute } from "./review-route-planner.js";
import { admitWorkSessionForDispatch, boundSessionInitialDispatchKey, initialDispatchReservationKey } from "./session-admission.js";
import { resolveDispatchTarget } from "./transport-resolution.js";

export async function dispatchToRegisteredAgent(
  config: BridgeConfig,
  input: DurableDispatchInput,
): Promise<DurableDispatchResult> {
  const { task, workspaceSessionId, agentName } = input;
  const blockedWindow = dispatchQualificationGate(config, input);
  if (blockedWindow) return blockedWindow;
  const existing = input.workSessionId ? config.workSessions.get(input.workSessionId) : undefined;
  if (input.workSessionId) {
    const denied = requireWorkSessionRead(config, input.workSessionId);
    if (denied || !existing || existing.workspaceSessionId !== workspaceSessionId) {
      const text = denied?.content?.[0]?.text ?? "The work session does not belong to this workspace.";
      return { status: "failed", workspaceSessionId, error: text, isError: true, text };
    }
  }
  const policy = resolveDispatchPolicy(input, existing);
  if (!policy.ok) {
    return { status: "failed", workspaceSessionId, error: policy.message, isError: true, text: policy.message };
  }
  const { completionPolicy: effectiveCompletionPolicy, workflowMode: effectiveWorkflowMode } = policy;
  // This digest describes only immutable caller intent. An accepted reservation
  // is inspected before target selection, checkout capture, or lease takeover.
  const callerIntent = canonicalIntentFingerprint({
    task, agentName: input.agentName,
    completionPolicy: effectiveCompletionPolicy, workflowMode: effectiveWorkflowMode,
    taskKind: input.taskKind, reportDepth: input.reportDepth, review: input.review,
    mission: input.mission ? { ...input.mission, decisionMode: input.mission.decisionMode
      ?? config.serverConfig?.supervisorDecisionMode ?? "deterministic" } : undefined,
  });
  const routeConflict = guardedRouteConflict(config, input, callerIntent.intent.review);
  if (routeConflict) return routeConflict;
  const earlyKey = input.workSessionId ? boundSessionInitialDispatchKey(workspaceSessionId, input.workSessionId)
    : input.clientMutationId ? initialDispatchReservationKey(config, workspaceSessionId, input.clientMutationId) : undefined;
  if (earlyKey) {
    const key = earlyKey;
    const recorded = config.agentRegistry.getInitialDispatchReservation(key);
    if (recorded) {
      return recoverInitialReservation(
        config,
        workspaceSessionId,
        recorded,
        callerIntent.intentFingerprint,
        callerIntent.legacyV3IntentFingerprint,
      );
    }
  }

  const target = await resolveDispatchTarget(config, { agentName });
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

  const peer = target.peer;
  const selectedAgentName = peer.name;
  const metadataIdentity = JSON.stringify(config.agentRegistry.getAgentAdapterMetadata?.(peer.id));

  const capabilityDenial = reviewedProxyCapabilityDenial(peer, effectiveCompletionPolicy, effectiveWorkflowMode);
  if (capabilityDenial) return { status: "failed", workspaceSessionId, error: capabilityDenial, isError: true, text: capabilityDenial };

  const reviewRouteRequired =
    !input.mission
    && requiresReviewerApproval(effectiveCompletionPolicy)
    && (effectiveWorkflowMode === "kontrol_enforced" || usesProxyManagedTransport(peer));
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

  let missionPlan: Awaited<ReturnType<typeof planDispatchMission>>;
  try {
    missionPlan = await planDispatchMission(config, input);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return { status: "failed", workspaceSessionId, error: text, isError: true, text };
  }
  const { plannedMission, missionBaseline, supervisorTransport, supervisorTransportPorts } = missionPlan;
  const { canonicalIntent, intentFingerprint } = canonicalIntentFingerprint({
    task,
    agentName: input.agentName,
    completionPolicy: effectiveCompletionPolicy,
    workflowMode: effectiveWorkflowMode,
    taskKind: input.taskKind,
    reportDepth: input.reportDepth,
    review: input.review,
    mission: plannedMission,
    missionBaseline,
  });

  const admitted = await admitWorkSessionForDispatch(config, {
    input,
    workspaceSessionId,
    effectiveCompletionPolicy,
    effectiveWorkflowMode,
    intentFingerprint: earlyKey ? callerIntent.intentFingerprint : intentFingerprint,
  });
  if (!admitted.ok) return admitted.result;
  const { workSessionId: wsId, createdSessionForDispatch } = admitted;
  if (admitted.adoptedViaReservation) {
    return recoverInitialReservation(
      config,
      workspaceSessionId,
      { workSessionId: wsId, taskFingerprint: callerIntent.intentFingerprint },
      callerIntent.intentFingerprint,
      callerIntent.legacyV3IntentFingerprint,
    );
  }
  let attachedReviewRoute: Awaited<ReturnType<typeof attachReviewRoute>>;
  let pinnedReviewRoute: ReturnType<typeof pinReviewAuthority> | undefined;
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
    task: `${canonicalIntent}\n\n${workSessionInstructions(wsId, peer, { task, taskKind: wsForIdentity?.taskKind, taskContract: wsForIdentity?.taskContract, auditCoverage: wsForIdentity?.auditCoverage, completionPolicy: effectiveCompletionPolicy })}`,
  });
  const replayResult = resolveReplayResult(config, {
    stableDispatchKey,
    workSessionId: wsId,
    workspaceSessionId,
    agentName: selectedAgentName,
    agentId: peer.id,
  });
  if (replayResult) return replayResult;

  const previousLease = !createdSessionForDispatch ? config.workSessions.getWorkspaceLeaseForSession(wsId) : undefined;
  const activePreviousLease =
    previousLease && Date.parse(previousLease.expiresAt) > Date.now() ? previousLease : undefined;
  const leaseError = await acquireCheckoutModifyLease(config, workspaceSessionId, wsId, {
    takeover: !createdSessionForDispatch,
    validateBeforeAcquire: () => {
      const current = config.workSessions.get(wsId);
      if (!current || current.workspaceSessionId !== workspaceSessionId) return "Dispatch session is no longer bound to this workspace.";
      const denied = requireWorkSessionMutation(config, wsId);
      return denied?.content?.[0]?.text ?? workSessionDispatchBlockReason(current.status) ?? null;
    },
  });
  if (leaseError) {
    const current = config.workSessions.get(wsId);
    if (createdSessionForDispatch && current && !workSessionDispatchBlockReason(current.status)) {
      config.workSessions.updateStatus(wsId, "cancelled");
    }
    const text = (leaseError.content?.[0]?.text as string) ?? "Workspace lease conflict.";
    if (!runBeforeDispatch) recordInitialNonStart(config, wsId, stableDispatchKey, text);
    return { status: "failed", workspaceSessionId, workSessionId: wsId, error: text, isError: true, text };
  }

  const dispatchLease = config.workSessions.getWorkspaceLeaseForSession(wsId);
  let supervisorRun: SupervisorRunLike | undefined;
  const rollbackDispatch = createRollbackHandler(config, {
    workSessionId: wsId,
    createdSessionForDispatch,
    activePreviousLease,
    dispatchLease,
    getSupervisorRun: () => supervisorRun,
  });

  let gatewayEntered = false;
  try {
    const current = config.workSessions.get(wsId);
    const dispatchBlock = current ? workSessionDispatchBlockReason(current.status) : "Work session no longer exists.";
    if (dispatchBlock) throw new Error(dispatchBlock);
    if (reviewRoutePlan) {
      attachedReviewRoute = await attachReviewRoute(config, wsId, reviewRoutePlan);
      const route = config.reviewRoutes?.getRouteBySession(wsId);
      if (!route || route.status !== "active") throw new Error("Review route is not active after attachment.");
      pinnedReviewRoute = pinReviewAuthority(config, route);
      const afterAttach = config.workSessions.get(wsId);
      const routeBlock = afterAttach ? workSessionDispatchBlockReason(afterAttach.status) : "Work session no longer exists.";
      if (routeBlock) throw new Error(routeBlock);
    }
    const dispatchSnapshot = !runBeforeDispatch ? await pinDispatchBaseline(config, {
      workspaceSessionId, workSessionId: wsId, missionBaseline, reviewed: requiresReviewerApproval(effectiveCompletionPolicy),
    }) : undefined;
    const beforeWorker = config.workSessions.get(wsId);
    const beforeWorkerBlock = beforeWorker ? workSessionDispatchBlockReason(beforeWorker.status) : "Work session no longer exists.";
    if (beforeWorkerBlock) throw new Error(beforeWorkerBlock);
    let dispatchTask = task;
    if (plannedMission && config.missionLedger && missionBaseline) {
      createLeasedMissionState({
        ...plannedMission, workSessionId: wsId, workspaceSessionId, baseline: missionBaseline, fallbackWorkOrder: task,
      }, { missionLedger: config.missionLedger, supervisorRuns: config.supervisorRuns }, {
        supervisor: (value) => { supervisorRun = value; },
      });
      if (supervisorTransport) {
        await attachMissionSupervisorTransport(wsId, supervisorTransport, plannedMission?.webuiSettlementMode, supervisorTransportPorts);
        const route = config.reviewRoutes?.getRouteBySession(wsId);
        if (!route || route.status !== "active") throw new Error("Supervisor review route is not active after attachment.");
        pinnedReviewRoute = pinReviewAuthority(config, route);
        attachedReviewRoute = { reviewRouteId: route.id, reviewDeliveryTransport: route.deliveryTransport, reviewSettlementMode: route.settlementMode,
          reviewReturnPathPrincipalId: route.expectedReturnPathPrincipalId, reviewConnectorIdentity: route.expectedConnectorIdentity,
          reviewThreadId: config.reviewThreads?.getForRoute(route.id, route.routeEpoch)?.id, webuiProvider: route.webuiProvider,
          webuiProjectBindingId: route.webuiProjectBindingId, webuiProjectBindingRevision: route.webuiProjectBindingRevision };
        const session = config.workSessions.get(wsId);
        const block = session ? workSessionDispatchBlockReason(session.status) : "Work session no longer exists.";
        if (block) throw new Error(block);
      }
      dispatchTask = renderMissionPrompt(config, wsId, task);
    }

    const boundary = { workspaceSessionId, workSessionId: wsId, peer, snapshot: dispatchSnapshot,
      leaseNonce: dispatchLease?.leaseNonce, initialRunId: runBeforeDispatch?.runId, metadataIdentity, reviewRoute: pinnedReviewRoute };
    await verifyInitialDispatchSnapshot(config, boundary);
    assertInitialDispatchBoundary(config, boundary);
    gatewayEntered = true;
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
        task: `${dispatchTask}\n\n${workSessionInstructions(wsId, peer, { task, taskKind: wsForIdentity?.taskKind, taskContract: wsForIdentity?.taskContract, auditCoverage: wsForIdentity?.auditCoverage, completionPolicy: effectiveCompletionPolicy })}`,
        workspaceSessionId,
        workSessionId: wsId,
        dispatchIdempotencyKey: stableDispatchKey,
        onAcpAttemptAllocated: runBeforeDispatch ? undefined : (identity) => recordInitialDispatchReceipt(
          config, wsId, identity.runId, identity.dispatchIdempotencyKey, attachedReviewRoute,
          { agentName: selectedAgentName, agentId: peer.id, attemptNumber: identity.attemptNumber }),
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
    if (!gatewayEntered && !runBeforeDispatch) recordInitialNonStart(config, wsId, stableDispatchKey, error instanceof Error ? error.message : String(error));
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
