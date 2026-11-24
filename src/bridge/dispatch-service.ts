/**
 * Durable dispatch service — single authority for ChatGPT-to-ACP dispatch.
 *
 * Both `submit_to_coding_agent` (delegation-tools) and `call_acp_agent`
 * (agent-tools) funnel through here. There is exactly one place that:
 *  - selects a healthy registered ACP agent (explicit name honored exactly,
 *    so `muse-code` / `musefi` dispatch as first-class dispatchable agents
 *    on the generic stdio duplex adapter — no allowlist, no second transport)
 *  - creates / validates the work session and acquires the canonical
 *    checkout lease (realpath root), with takeover only on explicit reuse
 *  - persists the dispatch with its idempotency identity via
 *    `callRemoteAgent`
 *  - preserves uncertain acceptance: a transport error after the launch
 *    may have reached the adapter is surfaced as `uncertain`, never as a
 *    failed-and-released lease, so reconciliation can re-lookup the same
 *    idempotency key
 *  - rolls back the lease/session ONLY on a definitive pre-acceptance
 *    failure; an accepted or uncertain launch keeps lease + correlation
 *
 * The service never touches the installed systemd units, tunnel
 * configuration, or any storage system other than the existing
 * work-session / registry / event stores.
 */
import { createHash } from "node:crypto";
import { callRemoteAgent, selectHealthyAgent } from "../acp-gateway.js";
import { checkDispatchReplay, deriveStableDispatchKey } from "./dispatch-identity.js";
import type { BridgeConfig } from "./context.js";
import type { MissionCriterionInput, WorkOrderInput } from "../mission-ledger.js";
import type { ApprovalMode, AutonomyMode, SupervisorStatus } from "../supervisor-runs.js";

import {
  acquireCheckoutModifyLease,
  buildWorkSessionTaskContract,
  captureMissionBaseline,
  checkoutLeaseMetadata,
  classifyWorkSessionTaskKind,
  liveOwnerContextId,
  livePrincipalId,
  requireWorkSessionRead,
  renderMissionPrompt,
  supportsProxyReviewBarrier,
  usesProxyManagedTransport,
  workSessionInstructions,
} from "./shared.js";
import {
  prepareReviewRoute,
  type DispatchReviewOptions,
} from "./dispatch/review-route-planner.js";
import {
  attachReviewRoute,
  type AttachedReviewRouteSummary,
} from "./dispatch/review-route-attacher.js";

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalJsonValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalJsonValue(v);
      }
    }
    return out;
  }
  return value;
}

function normalizeOptionalString(value?: string): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export interface CanonicalDispatchIntentV2 {
  version: 2;
  task: string;
  agentName: string | null;
  completionPolicy: "agent_completion" | "webui_approval_required";
  workflowMode: "direct" | "kontrol_enforced" | null;
  taskKind: "implementation" | "audit" | null;
  review: {
    transport: "mcp_app" | "native_cdp" | "manual" | null;
    provider: string | null;
    conversationMode: "isolated_review" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation" | null;
    settlementMode: "reviewer_only" | "delivery_scoped_client" | null;
    expectedReturnPathPrincipalId: string | null;
    expectedConnectorIdentity: string | null;
    maxRounds: number | null;
    pinnedTargetId: string | null;
  } | null;
  mission: {
    objective: string;
    desiredOutcome: string | null;
    constraints: unknown[];
    nonGoals: string[];
    acceptanceCriteria: unknown[];
    supervisorInstructions: string | null;
    maxCorrectionRounds: number | null;
    finalVerification: string[];
    reviewCoverage: string[];
    completionClaim: "implementation" | "real_world_outcome";
    outcomeEvidence: "implementation_verified" | "integration_verified" | "outcome_verified" | "operationally_stable" | null;
    outcomeExpectedBehavior: string | null;
    autonomyMode: AutonomyMode | null;
    approvalMode: ApprovalMode | null;
    decisionMode: "deterministic" | "webui_guarded";
    workflowMode: "direct" | "kontrol_enforced" | null;
    maxWallTimeMinutes: number | null;
    workOrder: unknown | null;
    baseline: [string, string, string] | null;
  } | null;
}

/**
 * The ONE canonical dispatch intent fingerprint (`CanonicalDispatchIntentV2`):
 * hashes the complete normalized user-declared dispatch intent (task, agent
 * override, completion/workflow policy, taskKind, review options, and ALL
 * mission contract fields + baseline) while intentionally excluding dynamically
 * resolved WebUI Project binding revisions or auto-selected peer names.
 *
 * Used identically by the initial-dispatch reservation and by the stable
 * dispatch identity, so a reused clientMutationId is rejected for ANY material
 * intent change and default-equivalent omitted fields normalize identically.
 */
export function canonicalIntentFingerprint(input: {
  task: string;
  agentName?: string;
  completionPolicy?: "agent_completion" | "webui_approval_required";
  workflowMode?: "direct" | "kontrol_enforced";
  taskKind?: "implementation" | "audit";
  review?: DispatchReviewOptions;
  mission?: {
    objective: string;
    desiredOutcome?: string;
    constraints?: unknown[];
    nonGoals?: string[];
    acceptanceCriteria?: unknown[];
    supervisorInstructions?: string;
    maxCorrectionRounds?: number;
    finalVerification?: string[];
    reviewCoverage?: string[];
    completionClaim?: "implementation" | "real_world_outcome";
    outcomeEvidence?: "implementation_verified" | "integration_verified" | "outcome_verified" | "operationally_stable";
    outcomeExpectedBehavior?: string;
    autonomyMode?: AutonomyMode;
    approvalMode?: ApprovalMode;
    decisionMode?: import("../supervisor-runs.js").SupervisorDecisionMode | "cloud_guarded";
    workflowMode?: "direct" | "kontrol_enforced";
    maxWallTimeMinutes?: number;
    workOrder?: unknown;
  };
  missionBaseline?: { baselineKind: string; baselineRef: string; baselineCommit: string };
}): { canonicalIntent: string; intentFingerprint: string; intent: CanonicalDispatchIntentV2 } {
  const effectiveCompletionPolicy: "agent_completion" | "webui_approval_required" = input.mission
    ? "webui_approval_required"
    : input.completionPolicy ?? "webui_approval_required";
  const effectiveWorkflowMode: "direct" | "kontrol_enforced" | null =
    input.workflowMode
    ?? input.mission?.workflowMode
    ?? (effectiveCompletionPolicy === "webui_approval_required" ? "kontrol_enforced" : null);

  const normalizedReview = input.review
    ? {
      transport: input.review.transport ?? null,
      provider: input.review.provider?.trim().toLowerCase() || null,
      conversationMode: input.review.conversationMode ?? null,
      settlementMode: input.review.settlementMode ?? null,
      expectedReturnPathPrincipalId: normalizeOptionalString(input.review.expectedReturnPathPrincipalId),
      expectedConnectorIdentity: normalizeOptionalString(input.review.expectedConnectorIdentity),
      maxRounds: typeof input.review.maxRounds === "number" && Number.isFinite(input.review.maxRounds)
        ? input.review.maxRounds
        : null,
      pinnedTargetId: normalizeOptionalString(input.review.pinnedTargetId),
    }
    : null;
  const hasAnyReviewField = Boolean(
    normalizedReview
    && (
      normalizedReview.transport !== null
      || normalizedReview.provider !== null
      || normalizedReview.conversationMode !== null
      || normalizedReview.settlementMode !== null
      || normalizedReview.expectedReturnPathPrincipalId !== null
      || normalizedReview.expectedConnectorIdentity !== null
      || normalizedReview.maxRounds !== null
      || normalizedReview.pinnedTargetId !== null
    ),
  );

  const mission = input.mission
    ? {
      objective: input.mission.objective,
      desiredOutcome: input.mission.desiredOutcome ?? null,
      constraints: Array.isArray(input.mission.constraints) ? input.mission.constraints : [],
      nonGoals: Array.isArray(input.mission.nonGoals) ? input.mission.nonGoals : [],
      acceptanceCriteria: Array.isArray(input.mission.acceptanceCriteria) ? input.mission.acceptanceCriteria : [],
      supervisorInstructions: input.mission.supervisorInstructions ?? null,
      maxCorrectionRounds: typeof input.mission.maxCorrectionRounds === "number" && Number.isFinite(input.mission.maxCorrectionRounds)
        ? input.mission.maxCorrectionRounds
        : null,
      finalVerification: Array.isArray(input.mission.finalVerification) ? input.mission.finalVerification : [],
      reviewCoverage: Array.isArray(input.mission.reviewCoverage) ? input.mission.reviewCoverage : [],
      completionClaim: input.mission.completionClaim ?? "implementation",
      outcomeEvidence: input.mission.outcomeEvidence ?? null,
      outcomeExpectedBehavior: normalizeOptionalString(input.mission.outcomeExpectedBehavior),
      autonomyMode: input.mission.autonomyMode ?? null,
      approvalMode: input.mission.approvalMode ?? null,
      decisionMode: (input.mission.decisionMode === "cloud_guarded"
        ? "webui_guarded"
        : (input.mission.decisionMode ?? "deterministic")) as "deterministic" | "webui_guarded",
      workflowMode: input.mission.workflowMode ?? null,
      maxWallTimeMinutes: typeof input.mission.maxWallTimeMinutes === "number" && Number.isFinite(input.mission.maxWallTimeMinutes)
        ? input.mission.maxWallTimeMinutes
        : null,
      workOrder: input.mission.workOrder ?? null,
      baseline: input.missionBaseline
        ? [input.missionBaseline.baselineKind, input.missionBaseline.baselineRef, input.missionBaseline.baselineCommit] as [string, string, string]
        : null,
    }
    : null;

  const intent: CanonicalDispatchIntentV2 = {
    version: 2,
    task: input.task,
    agentName: normalizeOptionalString(input.agentName),
    completionPolicy: effectiveCompletionPolicy,
    workflowMode: effectiveWorkflowMode,
    taskKind: input.taskKind ?? null,
    review: hasAnyReviewField ? normalizedReview : null,
    mission,
  };

  const canonicalIntent = JSON.stringify(canonicalJsonValue(intent));
  return {
    canonicalIntent,
    intentFingerprint: createHash("sha256").update(canonicalIntent).digest("hex"),
    intent,
  };
}

export interface DurableDispatchInput {
  task: string;
  workspaceSessionId: string;
  workspaceId?: string;
  workSessionId?: string;
  agentName?: string;
  dispatchIntent?: "optional_assist" | "required_delegate";
  completionPolicy?: "agent_completion" | "webui_approval_required";
  workflowMode?: "direct" | "kontrol_enforced";
  taskKind?: "implementation" | "audit";
  /** Optional closed-loop WebUI review transport configuration for ordinary delegation. */
  review?: DispatchReviewOptions;
  submittedBy?: string;
  /**
   * When true, an existing session is reused without the strict
   * fresh/changes_requested + webui_approval_required gate (legacy
   * call_acp_agent semantics). Workspace-mismatch and unknown-session
   * checks still apply. Default false (fail closed).
   */
  allowNonReviewSessionReuse?: boolean;
  /** Caller-supplied mutation id (stable per retried request). Becomes the
   * dispatch intent when present; the mutation-receipt store keys on it too. */
  clientMutationId?: string;
  mission?: {
    objective: string;
    desiredOutcome?: string;
    constraints?: unknown[];
    nonGoals?: string[];
    acceptanceCriteria?: MissionCriterionInput[];
    supervisorInstructions?: string;
    maxCorrectionRounds?: number;
    finalVerification?: string[];
    reviewCoverage?: string[];
    completionClaim?: "implementation" | "real_world_outcome";
    outcomeEvidence?: "implementation_verified" | "integration_verified" | "outcome_verified" | "operationally_stable";
    outcomeExpectedBehavior?: string;
    autonomyMode?: AutonomyMode;
    approvalMode?: ApprovalMode;
    decisionMode?: import("../supervisor-runs.js").SupervisorDecisionMode;
    workflowMode?: "direct" | "kontrol_enforced";
    maxWallTimeMinutes?: number;
    workOrder?: WorkOrderInput;
  } | undefined;
}

export interface DurableDispatchResult {
  status: "accepted" | "uncertain" | "failed" | "unavailable";
  runId?: string;
  remoteRunId?: string;
  workSessionId?: string;
  workspaceSessionId: string;
  agentName?: string;
  agentId?: string;
  reviewRouteId?: string;
  reviewDeliveryTransport?: "mcp_app" | "native_cdp" | "manual";
  reviewSettlementMode?: "reviewer_only" | "delivery_scoped_client";
  reviewReturnPathPrincipalId?: string;
  reviewConnectorIdentity?: string;
  reviewThreadId?: string;
  webuiProvider?: string;
  webuiProjectBindingId?: string;
  webuiProjectBindingRevision?: number;
  output?: string;
  error?: string;
  retryable?: boolean;
  fallback?: string;
  reason?: string;
  isError?: boolean;
  text?: string;
}

type SupervisorRunLike = {
  id: string;
  status: SupervisorStatus;
  revision: number;
};

/**
 * Single durable dispatch entry point. `createSessionOnReuse` is always
 * false: an existing session must be validated and reused, never silently
 * recreated.
 */
export async function dispatchToRegisteredAgent(
  config: BridgeConfig,
  input: DurableDispatchInput,
): Promise<DurableDispatchResult> {
  const { task, workspaceSessionId: rawWorkspace, agentName } = input;
  const workspaceSessionId = rawWorkspace;

  // --- Selection (explicit name honored exactly; no silent reroute) ---
  const selection = await selectHealthyAgent(config.agentRegistry.listAlive(), {
    name: agentName,
    role: "agent",
    adapterSecret: config.adapterSecret,
    clientPlatformHint: config.connectionContext?.clientPlatformHint,
  });
  if (!selection.agent) {
    const dead = selection.deadUrls.length
      ? ` Dead/ unhealthy endpoints found: ${selection.deadUrls.join("; ")}.`
      : "";
    const requested = agentName ? ` named ${agentName}` : "";
    const reason = `No healthy dispatchable ACP agent${requested} (role=agent) is registered.${dead}`;
    if (input.dispatchIntent === "optional_assist") {
      return {
        status: "unavailable",
        workspaceSessionId,
        retryable: false,
        fallback: "direct_workspace",
        reason,
        text: `${reason} Continue in the direct workspace; no alternate ACP route was attempted.`,
      };
    }
    return { status: "unavailable", workspaceSessionId, reason, isError: true, text: reason };
  }
  const peer = selection.agent;
  const selectedAgentName = peer.name;

  // --- Workflow mode & proxy review-barrier enforcement ---
  const effectiveCompletionPolicy = input.mission
    ? "webui_approval_required"
    : input.completionPolicy ?? "webui_approval_required";
  const effectiveWorkflowMode: "direct" | "kontrol_enforced" | undefined =
    input.workflowMode
    ?? input.mission?.workflowMode
    ?? (effectiveCompletionPolicy === "webui_approval_required" ? "kontrol_enforced" : undefined);

  if (
    effectiveWorkflowMode === "kontrol_enforced"
    && effectiveCompletionPolicy === "webui_approval_required"
    && usesProxyManagedTransport(peer)
    && !supportsProxyReviewBarrier(peer)
  ) {
    const text = `Selected proxy adapter "${peer.name}" advertises native-acp without review-barrier capability; refusing kontrol_enforced reviewed dispatch.`;
    return { status: "failed", workspaceSessionId, error: text, isError: true, text };
  }

  // --- Mandatory review-route preparation BEFORE session/worker creation ---
  const reviewRouteRequired =
    !input.mission
    && effectiveCompletionPolicy === "webui_approval_required"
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

  // --- Mission validation (before any durable resource is stranded) ---
  if (input.mission) {
    const criteria = (input.mission.acceptanceCriteria as Array<{ priority?: string }> | undefined) ?? [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const requiredCount = criteria.filter((c) => (c.priority ?? "required") === "required").length;
    if (requiredCount === 0) {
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

  // --- Work-session ownership (Kontrol owns creation) ---
  let wsId = input.workSessionId;
  let createdSessionForDispatch = false;
  // ONE canonical intent fingerprint for the reservation AND the stable
  // dispatch identity: task text + mission-contract fingerprint. A
  // reused clientMutationId with the same task but a different mission
  // contract is rejected by the reservation check exactly as a changed
  // task would be, instead of passing the reservation and minting a
  // second execution for the same clientMutationId.
  const { canonicalIntent, intentFingerprint: _intentFingerprint } = canonicalIntentFingerprint({
    task,
    agentName: input.agentName,
    completionPolicy: effectiveCompletionPolicy,
    workflowMode: effectiveWorkflowMode,
    taskKind: input.taskKind,
    review: input.review,
    mission: input.mission,
    missionBaseline,
  });
  // Initial-dispatch reservation: a caller without a workSessionId names
  // the intent only by clientMutationId. The durable reservation binds
  // (authenticated owner, workspace, clientMutationId) to one session, so
  // a lost initial response is recoverable by retry: the retry adopts the
  // recorded session (and its run via the replay check below) instead of
  // creating a second session whose new ID would mint a new dispatch key.
  let reservationKey: string | undefined;
  let reservationFingerprint: string | undefined;
  // True when this call adopted its session from an existing
  // reservation: the reservation is proof this exact intent was already
  // dispatched, so the non-review-session reuse gate must not reject it
  // (e.g. a retry arriving after the session advanced to
  // awaiting_review). The replay check below then returns the existing
  // run instead of dispatching a second execution.
  let adoptedViaReservation = false;
  if (!wsId && input.clientMutationId) {
    const owner = livePrincipalId(config) ?? config.principalId;
    reservationFingerprint = _intentFingerprint;
    reservationKey = createHash("sha256")
      .update(["initial-dispatch-v1", owner, workspaceSessionId, input.clientMutationId].join("\n"))
      .digest("hex");
    try {
      const existing = config.agentRegistry.getInitialDispatchReservation(reservationKey);
      if (existing) {
        if (existing.taskFingerprint !== reservationFingerprint) {
          const text = `clientMutationId ${input.clientMutationId} was already used with different task content for this owner and workspace; refusing to bind a second session.`;
          return { status: "failed", workspaceSessionId, error: text, isError: true, text };
        }
        wsId = existing.workSessionId;
        adoptedViaReservation = true;
      }
    } catch (error) {
      const text = `Cannot read the initial-dispatch reservation: ${error instanceof Error ? error.message : String(error)}`;
      return { status: "failed", workspaceSessionId, error: text, isError: true, text };
    }
  }
  let attachedReviewRoute: AttachedReviewRouteSummary | undefined;
  if (!wsId) {
    const taskKind = input.taskKind ?? classifyWorkSessionTaskKind(task);
    const taskContract = buildWorkSessionTaskContract(task, {
      taskKind,
      requiredComponents: input.mission?.acceptanceCriteria?.map((c) => c.id ?? c.description),
    });
    const created = config.workSessions.create({
      workspaceSessionId,
      submittedBy: input.submittedBy ?? "webui",
      title: task.slice(0, 80),
      completionPolicy: effectiveCompletionPolicy,
      workflowMode: effectiveWorkflowMode,
      ownerContextId: liveOwnerContextId(config) ?? config.principalId,
      principalId: livePrincipalId(config),
      taskKind,
      taskContract,
    });
    wsId = created.id;
    createdSessionForDispatch = true;
    if (reviewRoutePlan) {
      try {
        attachedReviewRoute = await attachReviewRoute(config, wsId, reviewRoutePlan);
      } catch (error) {
        config.workSessions.updateStatus(wsId, "cancelled");
        const text = `Failed to attach review route before worker dispatch: ${error instanceof Error ? error.message : String(error)}`;
        return { status: "failed", workspaceSessionId, error: text, isError: true, text };
      }
    }
    // Bind the reservation at creation so the very next retry (whose lost
    // response motivated it) adopts THIS session instead of creating one.
    if (reservationKey && reservationFingerprint) {
      try {
        const bound = config.agentRegistry.bindInitialDispatchReservation({
          reservationKey, workSessionId: wsId, taskFingerprint: reservationFingerprint,
        });
        if (bound.workSessionId !== wsId) {
          // A concurrent identical submission won the bind: adopt its
          // session and cancel the one just created (never dispatched).
          config.workSessions.updateStatus(wsId, "cancelled");
          wsId = bound.workSessionId;
          createdSessionForDispatch = false;
        }
      } catch (error) {
        config.workSessions.updateStatus(wsId, "cancelled");
        const text = error instanceof Error ? error.message : String(error);
        return { status: "failed", workspaceSessionId, error: text, isError: true, text };
      }
    }
  } else {
    const existing = config.workSessions.get(wsId);
    if (!existing) {
      const text = `Unknown work session: ${wsId}.`;
      return { status: "failed", workspaceSessionId, error: text, isError: true, text };
    }
    const access = requireWorkSessionRead(config, existing.id);
    if (access) {
      // Surface the read gate as a failed dispatch without touching leases.
      const text = (access.content?.[0]?.text as string) ?? `Forbidden: work-session read for ${wsId}.`;
      return { status: "failed", workspaceSessionId, workSessionId: wsId, error: text, isError: true, text };
    }
    if (existing.workspaceSessionId !== workspaceSessionId) {
      const text = `Work session ${wsId} belongs to a different workspace (${existing.workspaceSessionId}), not ${workspaceSessionId}.`;
      return { status: "failed", workspaceSessionId, workSessionId: wsId, error: text, isError: true, text };
    }
    const latestRun = config.agentRegistry.getRunByWorkSessionId(wsId);
    const freshUndispatchedSession =
      existing.status === "in_progress" && !existing.latestSubmission && !latestRun;
    if (!input.allowNonReviewSessionReuse) {
      if (!adoptedViaReservation && !freshUndispatchedSession && !["changes_requested", "resuming"].includes(existing.status)) {
        const text = `Work session ${wsId} is ${existing.status}; dispatch requires a fresh undispatched session or an explicit changes_requested/resuming handoff.`;
        return { status: "failed", workspaceSessionId, workSessionId: wsId, error: text, isError: true, text };
      }
      if (existing.completionPolicy !== "webui_approval_required") {
        const text = `Work session ${wsId} does not use webui_approval_required; WebUI dispatch requires review.`;
        return { status: "failed", workspaceSessionId, workSessionId: wsId, error: text, isError: true, text };
      }
    } else if (["approved", "rejected", "cancelled", "failed", "failed_protocol"].includes(existing.status)) {
      // Even legacy reuse never resurrects a terminal session.
      const text = `Work session ${wsId} is ${existing.status}; dispatch requires a non-terminal session.`;
      return { status: "failed", workspaceSessionId, workSessionId: wsId, error: text, isError: true, text };
    }
    // For reused sessions that still need a review route attached (or carry an
    // existing active route), ensure attachment before worker dispatch.
    if (reviewRoutePlan && !adoptedViaReservation) {
      try {
        attachedReviewRoute = await attachReviewRoute(config, wsId, reviewRoutePlan);
      } catch (error) {
        const text = `Failed to attach review route before worker dispatch: ${error instanceof Error ? error.message : String(error)}`;
        return { status: "failed", workspaceSessionId, workSessionId: wsId, error: text, isError: true, text };
      }
    }
  }

  // --- Canonical checkout lease (takeover only on explicit reuse) ---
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
  const dispatchLease = config.workSessions.getWorkspaceLeaseForSession(wsId);
  const runBeforeDispatch = config.agentRegistry.getRunByWorkSessionId(wsId);
  const priorAttemptKey = runBeforeDispatch
    ? config.agentRegistry.getLatestDispatchAttemptForRun(runBeforeDispatch.runId)?.dispatchIdempotencyKey
    : undefined;

  // --- Stable dispatch identity (replay-safe across retries/crashes) ---
  // Derived from the delivery intent, never minted per call. A pre-flight
  // replay check short-circuits an intent that already reached an adapter
  // (accepted) or may have (dispatching/uncertain) without a second POST.
  // Supervised missions bind the logical mission contract (objective,
  // work order, modes, baseline) into the fingerprint: the mission prompt
  // rendered later can differ from the raw task, so a changed contract
  // must change the key.
  const wsForIdentity = config.workSessions.get(wsId);
  const stableDispatchKey = deriveStableDispatchKey(config.agentRegistry, runBeforeDispatch?.runId, {
    workSessionId: wsId,
    intentId: input.clientMutationId ?? (createdSessionForDispatch ? "initial" : (wsForIdentity?.latestFeedback?.id ?? "initial")),
    feedbackEpoch: wsForIdentity?.reviewEpoch ?? 0,
    latestFeedbackId: wsForIdentity?.latestFeedback?.id,
    agentId: peer.id,
    // The identity's task carries the SAME canonical intent (task +
    // mission-contract fingerprint) as the reservation fingerprint, so
    // one intent maps to one key and one reservation.
    task: `${canonicalIntent}\n\n${workSessionInstructions(wsId, peer, { task, taskKind: wsForIdentity?.taskKind, taskContract: wsForIdentity?.taskContract, auditCoverage: wsForIdentity?.auditCoverage })}`,
  });
  const replay = checkDispatchReplay(config.agentRegistry, stableDispatchKey);
  if (replay.kind !== "none") {
    const attempt = replay.attempt!;
    if (replay.kind === "accepted") {
      config.eventStore.appendEvent({
        type: "agent.dispatch.replayed",
        sessionId: wsId,
        payload: { dispatchIdempotencyKey: stableDispatchKey, runId: attempt.runId, remoteRunId: attempt.remoteRunId },
      });
      return {
        status: "accepted",
        runId: attempt.runId,
        remoteRunId: attempt.remoteRunId,
        workSessionId: wsId,
        workspaceSessionId,
        agentName: selectedAgentName,
        agentId: peer.id,
        text: "Dispatch intent replayed: the recorded run was returned without a new dispatch.",
      };
    }
    config.eventStore.appendEvent({
      type: "agent.dispatch.uncertain",
      sessionId: wsId,
      payload: { dispatchIdempotencyKey: stableDispatchKey, runId: attempt.runId, reason: "replay_requires_reconciliation" },
    });
    return {
      status: "uncertain",
      runId: attempt.runId,
      workSessionId: wsId,
      workspaceSessionId,
      agentName: selectedAgentName,
      agentId: peer.id,
      error: "Dispatch acceptance is uncertain. The recorded intent may already have reached the adapter; reconciliation is required before any retry.",
      text: "Dispatch acceptance is uncertain; reconcile before retrying.",
    };
  }

  let supervisorRun: SupervisorRunLike | undefined;
  const rollbackDispatch = (reason: string, runId?: string) => {
    if (createdSessionForDispatch) {
      config.workSessions.updateStatus(wsId, "failed");
    } else if (activePreviousLease && dispatchLease) {
      config.workSessions.restoreWorkspaceLeaseForSession(activePreviousLease, dispatchLease.leaseNonce);
    } else {
      config.workSessions.releaseUnfencedWorkspaceLeasesForSession(wsId);
    }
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
      type: createdSessionForDispatch ? "agent.run.failed" : "agent.dispatch.failed",
      sessionId: wsId,
      payload: { runId, reason, newSession: createdSessionForDispatch },
    });
  };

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
        } catch {
          /* reconciliation owns the durable state */
        }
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
      } catch {
        /* worker is already accepted; do not fail the dispatch */
      }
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
    const errorMessage = error instanceof Error ? error.message : String(error);
    const correlatedRun = config.agentRegistry.getRunByWorkSessionId(wsId);
    const latestAttempt = correlatedRun
      ? config.agentRegistry.getLatestDispatchAttemptForRun(correlatedRun.runId)
      : undefined;
    const newAttemptMayHaveReachedPeer = Boolean(
      latestAttempt &&
        latestAttempt.dispatchIdempotencyKey !== priorAttemptKey &&
        ["dispatching", "uncertain", "accepted"].includes(latestAttempt.status),
    );
    if (newAttemptMayHaveReachedPeer || correlatedRun?.status === "dispatch_uncertain") {
      const status =
        latestAttempt?.status === "accepted" ? correlatedRun?.status ?? "running" : "uncertain";
      try {
        if (supervisorRun && config.supervisorRuns) {
          config.supervisorRuns.transition({
            id: supervisorRun.id,
            expectedStatus: "created",
            expectedRevision: supervisorRun.revision,
            nextStatus: "worker_active",
            lastError: errorMessage,
          });
        }
      } catch {
        /* dispatch uncertainty stays durable even if supervisor bookkeeping needs reconciliation */
      }
      try {
        config.eventStore.appendEvent({
          type: "agent.dispatch.uncertain",
          sessionId: wsId,
          payload: { runId: correlatedRun?.runId, reason: errorMessage },
        });
      } catch {
        /* the indexed dispatch attempt remains the recovery source */
      }
      return {
        status: status as "accepted" | "uncertain",
        runId: correlatedRun?.runId,
        remoteRunId: correlatedRun?.remoteRunId,
        workSessionId: wsId,
        workspaceSessionId,
        output: "",
        error: errorMessage,
        retryable: false,
        text: `Submission follow-up failed after the dispatch may have reached the adapter: ${errorMessage}`,
      };
    }
    rollbackDispatch(errorMessage);
    return {
      status: "failed",
      workSessionId: wsId,
      workspaceSessionId,
      output: "",
      error: errorMessage,
      isError: true,
      text: `Submission to coding agent failed: ${errorMessage}`,
    };
  }
}
