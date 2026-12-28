import type { BeginMissionInput } from "../../mission-control/types.js";
/**
 * Canonical dispatch intent fingerprinting (`CanonicalDispatchIntentV3`) and
 * shared dispatch input/output contracts.
 */
import { createHash } from "node:crypto";
import type { MissionCriterionInput, WorkOrderInput } from "../../mission-ledger.js";
import type { QualificationKind } from "../../qualification/runtime-receipts.js";
import type { ApprovalMode, AutonomyMode, SupervisorDecisionMode } from "../../supervisor-runs.js";
import type { DispatchReviewOptions } from "./review-route-planner.js";
import { normalizeWorkSessionPolicy, requiresReviewerApproval, validWorkSessionPolicy, type CompletionPolicy, type WorkSession, type WorkflowMode } from "../../work-sessions/types.js";
import { resolveReportDepth } from "../shared.js";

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

export interface CanonicalDispatchIntentV4 {
  version: 4;
  task: string;
  agentName: string | null;
  completionPolicy: CompletionPolicy;
  workflowMode: "direct" | "kontrol_enforced" | null;
  taskKind: "implementation" | "audit" | null;
  reportDepth: "brief" | "full";
  review: {
    transport: "mcp_app" | "native_cdp" | "manual" | "scheduled_pull" | "mcp_events" | "https_webhook" | "email_relay" | null;
    enrollmentId: string | null;
    provider: string | null;
    conversationMode: "isolated_review" | "isolated_invocation" | "persistent_session_thread" | "persistent_project_thread" | "pinned_conversation" | null;
    settlementMode: "reviewer_only" | "delivery_scoped_client" | null;
    expectedReturnPathPrincipalId: string | null;
    expectedConnectorIdentity: string | null;
    maxRounds: number | null;
    pinnedTargetId: string | null;
    requiredActivationMode: string | null;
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
    webuiProvider: string | null;
    webuiConversationMode: string | null;
    webuiSettlementMode: string | null;
    pinnedTargetId: string | null;
    workflowMode: "direct" | "kontrol_enforced" | null;
    maxWallTimeMinutes: number | null;
    workOrder: unknown | null;
    baseline: [string, string, string] | null;
  } | null;
}

export function canonicalIntentFingerprint(input: {
  task: string;
  agentName?: string;
  completionPolicy?: CompletionPolicy;
  disallowAgentCompletion?: boolean;
  workflowMode?: "direct" | "kontrol_enforced";
  taskKind?: "implementation" | "audit";
  reportDepth?: "brief" | "full";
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
    decisionMode?: SupervisorDecisionMode | "cloud_guarded";
    webuiProvider?: BeginMissionInput["webuiProvider"];
    webuiConversationMode?: BeginMissionInput["webuiConversationMode"];
    webuiSettlementMode?: BeginMissionInput["webuiSettlementMode"];
    pinnedTargetId?: BeginMissionInput["pinnedTargetId"];
    workflowMode?: "direct" | "kontrol_enforced";
    maxWallTimeMinutes?: number;
    workOrder?: unknown;
  };
  missionBaseline?: { baselineKind: string; baselineRef: string; baselineCommit: string };
}): { canonicalIntent: string; intentFingerprint: string; legacyV3IntentFingerprint: string; intent: CanonicalDispatchIntentV4 } {
  const rawCompletionPolicy: CompletionPolicy = input.mission
    ? "reviewer_approval_required"
    : input.completionPolicy ?? "reviewer_approval_required";
  const resolved = normalizeWorkSessionPolicy({
    completionPolicy: rawCompletionPolicy,
    workflowMode: input.workflowMode ?? input.mission?.workflowMode
      ?? (requiresReviewerApproval(rawCompletionPolicy) ? "kontrol_enforced" : undefined),
  });
  const effectiveCompletionPolicy: CompletionPolicy = requiresReviewerApproval(resolved.completionPolicy)
    ? "reviewer_approval_required" : "agent_completion";
  const effectiveWorkflowMode = resolved.workflowMode;
  const effectiveReportDepth = resolveReportDepth(input.task, {
    taskKind: input.taskKind,
    workflowMode: effectiveWorkflowMode,
    reportDepth: input.reportDepth,
  });

  const normalizedReview = input.review
    ? {
      transport: input.review.transport ?? null,
      enrollmentId: normalizeOptionalString(input.review.enrollmentId),
      provider: input.review.provider?.trim().toLowerCase() || null,
      conversationMode: input.review.conversationMode ?? null,
      settlementMode: input.review.settlementMode ?? null,
      expectedReturnPathPrincipalId: normalizeOptionalString(input.review.expectedReturnPathPrincipalId),
      expectedConnectorIdentity: normalizeOptionalString(input.review.expectedConnectorIdentity),
      maxRounds: typeof input.review.maxRounds === "number" && Number.isFinite(input.review.maxRounds)
        ? input.review.maxRounds
        : null,
      pinnedTargetId: normalizeOptionalString(input.review.pinnedTargetId),
      requiredActivationMode: input.review.requiredActivationMode ?? null,
    }
    : null;
  const hasAnyReviewField = Boolean(
    normalizedReview
    && (
      normalizedReview.transport !== null
      || normalizedReview.enrollmentId !== null
      || normalizedReview.provider !== null
      || normalizedReview.conversationMode !== null
      || normalizedReview.settlementMode !== null
      || normalizedReview.expectedReturnPathPrincipalId !== null
      || normalizedReview.expectedConnectorIdentity !== null
      || normalizedReview.maxRounds !== null
      || normalizedReview.pinnedTargetId !== null
      || normalizedReview.requiredActivationMode !== null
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
      webuiProvider: normalizeOptionalString(input.mission.webuiProvider),
      webuiConversationMode: input.mission.webuiConversationMode ?? null,
      webuiSettlementMode: input.mission.webuiSettlementMode ?? null,
      pinnedTargetId: normalizeOptionalString(input.mission.pinnedTargetId),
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

  const intent: CanonicalDispatchIntentV4 = {
    version: 4,
    task: input.task,
    agentName: normalizeOptionalString(input.agentName),
    completionPolicy: effectiveCompletionPolicy,
    workflowMode: effectiveWorkflowMode,
    taskKind: input.taskKind ?? null,
    reportDepth: effectiveReportDepth,
    review: hasAnyReviewField ? normalizedReview : null,
    mission,
  };

  const legacyV3Intent = {
    version: 3 as const,
    task: input.task,
    agentName: normalizeOptionalString(input.agentName),
    completionPolicy: effectiveCompletionPolicy,
    workflowMode: effectiveWorkflowMode,
    taskKind: input.taskKind ?? null,
    review: hasAnyReviewField ? normalizedReview : null,
    mission,
  };

  const canonicalIntent = JSON.stringify(canonicalJsonValue(intent));
  const legacyV3Canonical = JSON.stringify(canonicalJsonValue(legacyV3Intent));
  return {
    canonicalIntent,
    intentFingerprint: createHash("sha256").update(canonicalIntent).digest("hex"),
    legacyV3IntentFingerprint: createHash("sha256").update(legacyV3Canonical).digest("hex"),
    intent,
  };
}

/** Compatibility alias for callers referencing the previous dispatch intent type name. */
export type CanonicalDispatchIntentV3 = CanonicalDispatchIntentV4;

export interface DurableDispatchInput {
  task: string;
  workspaceSessionId: string;
  workspaceId?: string;
  workSessionId?: string;
  agentName?: string;
  dispatchIntent?: "optional_assist" | "required_delegate";
  completionPolicy?: CompletionPolicy;
  disallowAgentCompletion?: boolean;
  workflowMode?: "direct" | "kontrol_enforced";
  taskKind?: "implementation" | "audit";
  reportDepth?: "brief" | "full";
  review?: DispatchReviewOptions;
  submittedBy?: string;
  clientMutationId?: string;
  /** Optional explicit qualification workflow kind (K-154-008). */
  qualificationKind?: QualificationKind;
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
    decisionMode?: SupervisorDecisionMode;
    webuiProvider?: BeginMissionInput["webuiProvider"];
    webuiConversationMode?: BeginMissionInput["webuiConversationMode"];
    webuiSettlementMode?: BeginMissionInput["webuiSettlementMode"];
    pinnedTargetId?: BeginMissionInput["pinnedTargetId"];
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
  participantId?: string;
  assignmentId?: string;
  reviewRouteId?: string;
  reviewerTransport?: string;
  reviewInvocationMode?: string;
  reviewEnrollmentId?: string;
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


// Existing authority belongs to the persisted session, not a transport default.
// The historical webui policy name has the same semantics as reviewer approval.
export function resolveDispatchPolicy(
  input: Pick<DurableDispatchInput, "completionPolicy" | "disallowAgentCompletion" | "workflowMode" | "mission">,
  existing?: Pick<WorkSession, "completionPolicy" | "workflowMode">,
): { ok: true; completionPolicy: CompletionPolicy; workflowMode?: WorkflowMode } | { ok: false; message: string } {
  if (input.disallowAgentCompletion && input.completionPolicy === "agent_completion") {
    return {
      ok: false,
      message: "Ordinary delegated coding requires reviewer_approval_required; agent_completion is not permitted on submit_to_coding_agent.",
    };
  }
  if (input.mission?.workflowMode && input.workflowMode && input.mission.workflowMode !== input.workflowMode) {
    return { ok: false, message: "The top-level workflow mode conflicts with the mission contract." };
  }
  const requestedPolicy = input.mission ? "reviewer_approval_required" : input.completionPolicy;
  const requestedMode = input.workflowMode ?? input.mission?.workflowMode;
  if (existing) {
    if (!validWorkSessionPolicy(existing.completionPolicy, existing.workflowMode)) {
      return { ok: false, message: "Invalid persisted work-session policy; reconcile before dispatch." };
    }
    if (input.disallowAgentCompletion && !requiresReviewerApproval(existing.completionPolicy)) {
      return {
        ok: false,
        message: "Ordinary delegated coding requires reviewer_approval_required; cannot dispatch onto an agent_completion work session.",
      };
    }
    if (requestedPolicy !== undefined
      && requiresReviewerApproval(requestedPolicy) !== requiresReviewerApproval(existing.completionPolicy)) {
      return { ok: false, message: "The requested completion policy conflicts with the persisted work session." };
    }
    if (requestedMode !== undefined && requestedMode !== existing.workflowMode) {
      return { ok: false, message: "The requested workflow mode conflicts with the persisted work session." };
    }
    return { ok: true, completionPolicy: existing.completionPolicy, workflowMode: existing.workflowMode };
  }
  const completionPolicy = requestedPolicy ?? "reviewer_approval_required";
  return { ok: true, ...normalizeWorkSessionPolicy({
    completionPolicy,
    workflowMode: requestedMode ?? (requiresReviewerApproval(completionPolicy) ? "kontrol_enforced" : undefined),
  }) };
}
