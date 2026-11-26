/**
 * Canonical types and capability taxonomy for Kontrol's federated
 * MCP/ACP participant orchestration layer (Section 14, Second-Pass & Final Hardening).
 *
 * Pure leaf module — must not import from sibling `participants/*` modules so
 * the domain dependency graph stays strictly acyclic.
 */

export type ParticipantWorkspaceScope =
  | { kind: "none" }
  | { kind: "selected"; workspaceIds: string[] }
  | { kind: "all_authorized" };

export const PARTICIPANT_CAPABILITIES = [
  "task:execute",
  "task:delegate",
  "task:review",
  "task:supervise",
  "task:handoff",
  "session:resume",
  "message:exchange",
  "workspace:inspect",
  "workspace:mutate",
  "verification:execute",
] as const;

export type ParticipantCapability = (typeof PARTICIPANT_CAPABILITIES)[number];

export const PARTICIPANT_CAPABILITY_SET: ReadonlySet<string> = new Set(PARTICIPANT_CAPABILITIES);

/**
 * Explicit operator-only governance capabilities (F-019).
 * NEVER granted through federated participant capability grants and NEVER
 * implicitly held by ordinary model reviewers or automated WebUI sessions.
 */
export const PARTICIPANT_GOVERNANCE_CAPABILITIES = [
  "participant:approve_enrollment",
  "participant:grant_capabilities",
  "participant:rotate_credentials",
  "participant:revoke",
  "participant:manage_workspace_scope",
] as const;

export type ParticipantGovernanceCapability = (typeof PARTICIPANT_GOVERNANCE_CAPABILITIES)[number];

/** Canonical operation kinds enforced by `authorization-service.ts` (F-016). */
export type ParticipantOperation =
  | "invoke_tool"
  | "inspect_submission"
  | "provide_feedback"
  | "submit_implementation"
  | "resume_execution"
  | "delegate_subtask"
  | "cancel_session"
  | "acknowledge_cancellation"
  | "handoff_session"
  | "approve_permissions"
  | "manage_enrollment";

/** Capabilities that require positive ACP/session verification before taking effect. */
export const ACP_VERIFICATION_REQUIRED_CAPABILITIES: ReadonlySet<ParticipantCapability> = new Set([
  "session:resume",
]);

export const PARTICIPANT_TRANSPORT_TYPES = [
  "local_acp",
  "remote_peer",
  "mcp_only",
] as const;
export type ParticipantTransportType = (typeof PARTICIPANT_TRANSPORT_TYPES)[number];

export const PARTICIPANT_ENROLLMENT_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "draining",
  "revoked",
] as const;
export type ParticipantEnrollmentStatus = (typeof PARTICIPANT_ENROLLMENT_STATUSES)[number];

export const PARTICIPANT_ASSIGNMENT_STATUSES = [
  "assigned",
  "claimed",
  "executing",
  "submitted",
  "cancelling",
  "uncertain",
  "released",
  "completed",
  "cancelled",
] as const;
export type ParticipantAssignmentStatus = (typeof PARTICIPANT_ASSIGNMENT_STATUSES)[number];

export type ParticipantContinuityKind =
  | "native_acp_session_resume"
  | "mcp_logical_task_continuity";

export interface AcpVerificationEvidence {
  transportType: ParticipantTransportType;
  verifiedAt: string;
  verifier: "loopback_acp_probe" | "authenticated_peer_registry" | "mcp_session_identity";
  transportIdentity: string;
  verificationGeneration: string;
  acpAgentId?: string;
  peerId?: string;
  probeStatus?: number;
  verifiedCapabilities: ParticipantCapability[];
  note?: string;
}

export interface DelegationBudget {
  maxDepth: number;
  maxSubtasks: number;
  maxConcurrentSubtasks?: number;
  maxRuntimeMs?: number;
}

export const DEFAULT_DELEGATION_BUDGET: DelegationBudget = {
  maxDepth: 3,
  maxSubtasks: 8,
  maxConcurrentSubtasks: 4,
  maxRuntimeMs: 30 * 60_000,
};

export interface ParticipantRecord {
  participantId: string;
  displayName: string;
  principalId: string;
  transportType: ParticipantTransportType;
  acpAgentId?: string;
  peerId?: string;
  enrollmentStatus: ParticipantEnrollmentStatus;
  advertisedCapabilities: ParticipantCapability[];
  verifiedCapabilities: ParticipantCapability[];
  grantedCapabilities: ParticipantCapability[];
  /** Effective capabilities authorized for runtime enforcement on current generation. */
  effectiveCapabilities: ParticipantCapability[];
  workspaceScope: ParticipantWorkspaceScope;
  /** Convenience projection of selected workspace IDs (empty when scope is none or all_authorized). */
  allowedWorkspaceIds: string[];
  acpVerifiedAt?: string;
  verificationGeneration?: string;
  verificationTransportIdentity?: string;
  acpVerificationEvidence?: AcpVerificationEvidence;
  credentialGeneration: number;
  lastHeartbeatAt?: string;
  leaseExpiresAt?: string;
  alive: boolean;
  dispatchable: boolean;
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
  revokedReason?: string;
}

export interface ParticipantTaskClaim {
  assignmentId: string;
  workSessionId: string;
  participantId: string;
  claimToken: string;
  status: ParticipantAssignmentStatus;
  executionGeneration: number;
  runId?: string;
  dispatchAttemptId?: string;
  allowedOperations: string[];
  deadlineAt?: string;
  uncertainTermination: boolean;
  continuationId?: string;
  continuationAcknowledgedAt?: string;
  continuationConsumedAt?: string;
  terminationReceiptId?: string;
  claimedAt?: string;
  leaseExpiresAt?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Complete immutable execution envelope delivered to an authorized participant
 * upon claiming an assigned work session (F-001, F-021, F-022). Extends Kontrol's
 * canonical work-session / ACP dispatch identity rather than replacing it.
 */
export interface ParticipantExecutionEnvelope {
  assignmentId: string;
  participantId: string;
  workSessionId: string;
  parentWorkSessionId?: string;
  rootWorkSessionId?: string;
  workspaceSessionId: string;
  runId?: string;
  dispatchAttemptId?: string;
  task: string;
  taskSha256: string;
  baselineSnapshotKind?: string;
  baselineSnapshotRef?: string;
  executionGeneration: number;
  continuityKind: ParticipantContinuityKind;
  continuationId?: string;
  allowedOperations: string[];
  deadlineAt: string;
  claimToken: string;
  leaseExpiresAt: string;
}

/** Server-resolved transport-authenticated participant identity (F-005). */
export interface AuthenticatedParticipantContext {
  participantId: string;
  principalId: string;
  transportType: ParticipantTransportType;
  credentialGeneration: number;
  acpAgentId?: string;
  peerId?: string;
  effectiveCapabilities: ParticipantCapability[];
  workspaceScope: ParticipantWorkspaceScope;
}

/** One-time enrollment credential exchange handle returned by operator approval/rotation (F-020). */
export interface EnrollmentExchangeIssuance {
  participantId: string;
  credentialGeneration: number;
  enrollmentExchangeHandle: string;
  exchangeEndpoint: string;
  expiresAt: string;
}

export type ParticipantAuthorizationDecision =
  | {
      allowed: true;
      participant: ParticipantRecord;
      provenance: {
        participantId: string;
        principalId: string;
        credentialGeneration: number;
        operation: ParticipantOperation;
        toolName?: string;
        grantedVia: string;
        workspaceScopeKind: ParticipantWorkspaceScope["kind"];
      };
    }
  | {
      allowed: false;
      code: ParticipantError["code"];
      reason: string;
      httpStatus: number;
    };

export class ParticipantError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "not_found"
      | "forbidden"
      | "conflict"
      | "invalid_credential"
      | "not_approved"
      | "revoked"
      | "workspace_denied"
      | "parent_authority_denied"
      | "role_conflict"
      | "delegation_budget_exceeded"
      | "execution_uncertain"
      | "verification_failed"
      | "exchange_expired"
      | "exchange_consumed"
      | "stale_execution_generation"
      | "deadline_exceeded"
      | "continuation_required"
      | "conflicting_auth_headers"
      | "bad_request",
    public readonly httpStatus =
      code === "not_found"
        ? 404
        : code === "forbidden"
          || code === "invalid_credential"
          || code === "revoked"
          || code === "workspace_denied"
          || code === "parent_authority_denied"
          || code === "exchange_expired"
          || code === "conflicting_auth_headers"
          ? 403
          : code === "bad_request"
            ? 400
            : 409,
  ) {
    super(message);
    this.name = "ParticipantError";
  }
}
