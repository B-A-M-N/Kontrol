/**
 * Provider-neutral contracts for the cloud-supervisor model layer.
 * No provider-specific response types ever leak past this boundary.
 */
import type { SupervisorDecision } from "../supervisor-evaluator.js";
import type { WorkspaceSnapshotKind } from "../review-checkpoints.js";

export type SupervisorModelFailureCategory =
  | "authentication"
  | "rate_limit"
  | "timeout_before_response"
  | "provider_unavailable"
  | "transport_unavailable"
  | "transport_uncertain"
  | "invalid_response"
  | "schema_violation"
  | "schema_semantic_violation"
  | "refusal";

export const RETRYABLE_MODEL_FAILURE_CATEGORIES: ReadonlySet<SupervisorModelFailureCategory> = new Set([
  "rate_limit",
  "timeout_before_response",
  "provider_unavailable",
  "transport_uncertain",
]);

export type ModelDecisionDispatchState =
  | "pending"
  | "dispatched"
  | "completed"
  | "failed"
  | "superseded";

export interface CloudFindingInput {
  severity: "blocker" | "high" | "medium" | "low";
  category: "correctness" | "architecture" | "security" | "testing" | "scope" | "maintainability" | "user_intent";
  disposition: "blocking" | "required_followup" | "advisory" | "future_improvement";
  description: string;
  evidence: string[];
  requiredAction: string;
  requiredVerification: string[];
}

export interface CloudWorkOrderInput {
  objectiveForThisTurn: string;
  requiredFindingIds: string[];
  acceptanceCriterionIds: string[];
  requiredActions: string[];
  prohibitedActions: string[];
  requiredVerification: string[];
  expectedDeliverables: string[];
  contextReferences: string[];
}

export interface CloudRoutingDirective {
  action: "continue_current" | "handoff";
  targetAgentId?: string;
  reason: string;
}

export interface CloudUncertaintyEntry {
  area: string;
  level: "verified" | "likely" | "uncertain" | "not_inspected";
  detail: string;
}

export interface CloudSupervisorDecision {
  decision: SupervisorDecision;
  summary: string;
  reasons: string[];
  findings: CloudFindingInput[];
  workOrder?: CloudWorkOrderInput;
  routing?: CloudRoutingDirective;
  requestedVerification?: string[];
  uncertainty: CloudUncertaintyEntry[];
}

export interface EligibleAcpAgent {
  id: string;
  name: string;
  capabilities: string[];
}

export interface SupervisorModelInput {
  promptSchemaVersion: string;
  systemInstructions: string;
  /** Canonical serialized JSON payload containing untrusted review data clearly labeled. */
  canonicalPayloadJson: string;
  inputSha256: string;
  logicalRequestKey: string;
  inspectionComplete: boolean;
  inputTruncated: boolean;
  eligibleAgents: EligibleAcpAgent[];
}

export type SupervisorModelResponse =
  | {
    ok: true;
    providerResponseId?: string;
    responseSha256: string;
    decision: CloudSupervisorDecision;
  }
  | {
    ok: false;
    category: SupervisorModelFailureCategory;
    /** Bounded, secret-redacted error message. */
    message: string;
    providerResponseId?: string;
    responseSha256?: string;
  };

export interface SupervisorModelClient {
  readonly provider: string;
  readonly model: string;
  readonly endpointIdentity: string;
  evaluate(input: SupervisorModelInput, signal: AbortSignal): Promise<SupervisorModelResponse>;
}

export interface SupervisorModelDecisionRecord {
  id: string;
  supervisorRunId: string;
  workSessionId: string;
  missionId: string;
  supervisorRevision: number;
  cycleNumber: number;
  submissionId: string;
  reviewEpoch: number;
  snapshotKind?: WorkspaceSnapshotKind;
  snapshotRef?: string;
  diffSha256?: string;
  decisionMode: "deterministic" | "webui_guarded";
  provider: string;
  endpointIdentity: string;
  model: string;
  promptSchemaVersion: string;
  inputSha256: string;
  logicalRequestKey: string;
  inspectionComplete: boolean;
  inputTruncated: boolean;
  inputDeliveredAt?: string;
  inputDeliveredSha256?: string;
  inputDeliveryAttemptId?: string;
  dispatchState: ModelDecisionDispatchState;
  attemptCount: number;
  providerResponseId?: string;
  responseSha256?: string;
  normalizedDecision?: CloudSupervisorDecision;
  lastErrorCategory?: SupervisorModelFailureCategory;
  lastError?: string;
  createdAt: string;
  startedAt?: string;
  sentAt?: string;
  completedAt?: string;
  updatedAt: string;
}

export interface SupervisorModelDecisionProjection {
  decisionId: string;
  provider: string;
  model: string;
  dispatchState: ModelDecisionDispatchState;
  decision?: SupervisorDecision;
  summary?: string;
  completedAt?: string;
  updatedAt: string;
  attemptCount: number;
  lastErrorCategory?: SupervisorModelFailureCategory;
  inspectionComplete: boolean;
  inputTruncated: boolean;
  inputDelivered?: boolean;
  inputDeliveredAt?: string;
  inputDeliveryAttemptId?: string;
  routingAction?: "continue_current" | "handoff";
  selectedAgentId?: string;
}
