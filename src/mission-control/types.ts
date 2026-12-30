/** Transport-free contracts for the mission-control domain. */
import type {
  MissionContractInput, MissionEvidenceInput, ReviewFindingInput, WorkOrderInput,
} from "../mission-ledger.js";
import type { AutonomyMode, ApprovalMode, SupervisorDecisionMode } from "../supervisor-runs.js";

export type { AutonomyMode, ApprovalMode, SupervisorDecisionMode };

/** Caller identity supplied per operation; the service never reads MCP state. */
export interface MissionCaller {
  ownerContextId?: string;
  principalId?: string;
  actorKind?: import("../supervisor/action-authority.js").SupervisorActorKind;
}

export interface BeginMissionInput {
  workspaceSessionId: string;
  objective: string;
  desiredOutcome?: MissionContractInput["desiredOutcome"];
  constraints?: MissionContractInput["constraints"];
  nonGoals?: MissionContractInput["nonGoals"];
  acceptanceCriteria?: MissionContractInput["acceptanceCriteria"];
  supervisorInstructions?: MissionContractInput["supervisorInstructions"];
  maxCorrectionRounds?: MissionContractInput["maxCorrectionRounds"];
  maxWallTimeMinutes?: number;
  finalVerification?: MissionContractInput["finalVerification"];
  reviewCoverage?: MissionContractInput["reviewCoverage"];
  completionClaim?: MissionContractInput["completionClaim"];
  outcomeEvidence?: MissionContractInput["outcomeEvidence"];
  outcomeExpectedBehavior?: MissionContractInput["outcomeExpectedBehavior"];
  autonomyMode?: AutonomyMode;
  approvalMode?: ApprovalMode;
  decisionMode?: SupervisorDecisionMode;
  webuiProvider?: import("../webui-projects/types.js").WebUiProjectProvider;
  webuiConversationMode?: import("../webui-projects/types.js").WebUiConversationMode;
  webuiSettlementMode?: "reviewer_only" | "delivery_scoped_client";
  pinnedTargetId?: string;
  workflowMode?: "direct" | "kontrol_enforced";
  workOrder?: WorkOrderInput;
  agentName?: string;
}

export type BeginMissionResult =
  | { kind: "error"; message: string }
  /** Transport-shaped lease conflict, opaque to the domain. */
  | { kind: "lease_failed"; response: unknown }
  | { kind: "started"; workSessionId: string; runId: string; status: string; packet: unknown }
  | { kind: "dispatch_failed"; reason: string; workSessionId: string; packet: unknown };

export interface ReviewerEvidenceInput extends Omit<MissionEvidenceInput, "submissionId" | "reviewEpoch"> {
  submissionId?: string;
  reviewEpoch?: number;
}

export interface ContinueMissionInput {
  workSessionId: string;
  comments: string;
  findings?: ReviewFindingInput[];
  criterionUpdates?: Array<{ id: string; status: "unverified" | "partially_verified" | "failed" }>;
  findingUpdates?: Parameters<import("../mission-ledger.js").MissionLedger["updateFindingStatus"]>[1];
  evidence?: ReviewerEvidenceInput[];
  workOrder: WorkOrderInput & { reviewCoverage?: string[]; uncertainty?: unknown[] };
  caller?: MissionCaller;
}

export type ContinueMissionResult =
  | { kind: "error"; message: string }
  | { kind: "stopped"; status: "converged" | "awaiting_human" | "continuation_authorized"; reason: string; extension: unknown; packet: unknown }
  | { kind: "running"; continuationId?: string; findingResolutionErrors: string[]; packet: unknown };

export interface ApproveMissionInput {
  workSessionId: string;
  criterionUpdates?: ContinueMissionInput["criterionUpdates"];
  findingUpdates?: ContinueMissionInput["findingUpdates"];
  evidence?: ReviewerEvidenceInput[];
  comments?: string;
  reviewCoverage?: string[];
  uncertainty?: unknown[];
  caller?: MissionCaller;
}

export type ApproveMissionResult =
  | { kind: "error"; message: string }
  | { kind: "blocked"; reasons: string[]; message: string; packet: unknown }
  | { kind: "approved"; packet: unknown };

export interface VerifyMissionInput {
  workSessionId: string;
  criterionIds?: string[];
  verificationScope?: "focused" | "affected" | "full";
  verificationPhase?: "progressive" | "final";
}

export type VerifyMissionResult =
  | { kind: "error"; message: string }
  | { kind: "verified"; results: unknown[]; packet: unknown };

export type InspectMissionResult =
  | { kind: "not_found" }
  | { kind: "packet"; packet: unknown };
