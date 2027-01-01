import { TERMINAL_WORK_SESSION_STATUSES, validWorkSessionPolicy, type WorkSession } from "../work-sessions/types.js";
/**
 * Shared types, constants, error class, and action-class validation for
 * the authoritative Kontrol review workflow.
 */
import { z } from "zod/v4";
import type { AgentRegistryManager } from "../acp-registry.js";
import type { CheckpointCoverage } from "../checkpoint-coverage.js";
import type { ContinuationManager, ContinuationStatus } from "../continuation.js";
import type { DatabaseHandle } from "../db/client.js";
import type { DispatchOutbox } from "../dispatch-outbox.js";
import type { MissionLedger } from "../mission-ledger.js";
import type { ReviewCheckpointManager, ReviewFile, WorkspaceSnapshotKind } from "../review-checkpoints.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { ReviewerJobStore } from "../review-thread/reviewer-job-store.js";
import type { SupervisorRuns } from "../supervisor-runs.js";
import type { SupervisorActorKind } from "../supervisor/action-authority.js";
import type { PreparedWorkSessionHandoff } from "../work-session-handoff/service.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import type { InvocationSettlementReceipt } from "../reviewer-invocation/types.js";

export interface InvocationSettlementContext {
  invocationId: string;
  enrollmentId: string;
  enrollmentGeneration: number;
  fencingToken: string;
  packetSha256: string;
  requestFingerprint: string;
  connectorIdentity: string;
  requiredSnapshotFiles?: readonly string[];
  changedFilePaths?: readonly string[];
  uncoveredPaths?: readonly string[];
  inspectionManifestSha256?: string;
  expectedSnapshotRef?: string;
  expectedDiffSha256?: string;
  requiresSubmissionDiff?: boolean;
  extraProtectedPaths?: readonly string[];
}

export type WorkflowVerdict = "approve" | "changes_requested" | "reject";

export const TERMINAL_STATUSES = TERMINAL_WORK_SESSION_STATUSES;

export function assertReviewPolicyAtCommit(current: WorkSession | undefined, expected: WorkSession): void {
  if (!current || !validWorkSessionPolicy(current.completionPolicy, current.workflowMode)
    || current.completionPolicy !== expected.completionPolicy || current.workflowMode !== expected.workflowMode) {
    throw new WorkflowError("Work-session policy changed before review mutation.", "conflict", 409);
  }
}

export const SUBMITTABLE_STATUSES = new Set([
  "in_progress",
  "changes_requested",
  "resuming",
]);

export class WorkflowError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "not_found"
      | "terminal"
      | "conflict"
      | "bad_request"
      | "not_pending"
      | "review_round_limit"
      | "stale_submission"
      | "server_error",
    public readonly httpStatus: number = 400,
  ) {
    super(message);
    this.name = "WorkflowError";
  }
}

export interface SubmitForReviewProducerClaim {
  runId: string;
  attemptNumber?: number;
  agentId?: string;
  dispatchIdempotencyKey?: string;
  executionIdentitySha256?: string;
}

export interface SubmissionContinuationBinding {
  continuationId: string;
  feedbackId: string;
  workSessionId: string;
  reviewEpoch?: number;
  producerRunId?: string;
  producerAttemptNumber?: number;
  producerDispatchIdempotencyKey?: string;
  expectedClaimOwner?: string;
  expectedStatus?: ContinuationStatus | readonly ContinuationStatus[];
}

export type SubmissionTransactionStage =
  | "after_continuation_select"
  | "after_continuation_claim"
  | "after_submission_insert"
  | "after_feedback_consumed"
  | "after_outbox_resolved";

export interface SubmissionOriginBinding {
  originId: string;
  originGeneration: number;
  /** Active editing-lease claim generation required when submitting a reviewed MCP client revision. */
  claimGeneration?: number;
}

export interface PreparedOriginTransfer {
  transferId: string;
  sessionId: string;
  fromOriginId: string;
  fromOriginGeneration: number;
  toOriginId: string;
  toOriginGeneration: number;
  invitationId?: string;
  expectedSubmissionId?: string;
  reason?: string;
  contextTransferPacket: Record<string, unknown>;
  contextTransferSha256: string;
}

export interface SubmitForReviewInput {
  /** Internal, validated direct-audit report; committed with its submission. */
  directAuditReport?: {
    summary: string; reportSha256: string; coverageSha256: string;
    expectedStatus: string; expectedReviewEpoch: number; expectedLatestSubmissionId?: string;
    /** Internal live mutation/read authority, never supplied by public clients. */
    authorizeSession: () => boolean;
    authorizeOrigin: (sessionId: string) => boolean;
  };
  workSessionId: string;
  diff?: string;
  message?: string;
  summaryJson?: string;
  files?: number;
  changedFiles?: ReviewFile[];
  additions?: number;
  removals?: number;
  diffSha256?: string;
  snapshotKind?: WorkspaceSnapshotKind;
  snapshotRef?: string;
  /** @deprecated Legacy Git projection retained for old clients. */
  snapshotCommit?: string;
  invocationOrigin?: "worker" | "client" | "review_barrier";
  producer?: SubmitForReviewProducerClaim;
  clientWorkerIdentity?: {
    harness: string;
    provider?: string;
    model: string;
    agentId?: string;
  };
  continuationBinding?: SubmissionContinuationBinding;
  /** Verified MCP submitting origin binding rechecked inside the commit transaction (P0-2/P0-4). */
  originBinding?: SubmissionOriginBinding;
  /** Optional typed full implementation report bound to submission/snapshot/epoch/origin (P0-1 #5). */
  implementationReport?: Record<string, unknown>;
  /** Internal fault-injection hook for atomic rollback regression tests. */
  onTransactionStage?: (stage: SubmissionTransactionStage) => void;
}

export interface SubmitForReviewResult {
  submissionId: string;
  submissionNumber: number;
  diffSha256?: string;
  reviewEpoch: number;
  status: string;
  deliveryState?: "awaiting_review" | "queued" | "delivered" | "claimed" | "blocked";
  runId?: string;
  coverageStatus: CheckpointCoverage["status"];
  coverage: CheckpointCoverage;
  handoffId?: string;
  handoffStatus?: string;
  roundNumber?: number;
  routeLimitReached?: boolean;
  consumedContinuationId?: string;
  authorOriginId?: string;
  authorLabel?: string;
  identityAssurance?: string;
  reportSha256?: string;
}

export type ReviewInvocationOrigin = "authenticated_reviewer" | "internal_supervisor";

export interface ProvideFeedbackInput {
  sessionId: string;
  submissionId: string;
  diffSha256?: string;
  reviewEpoch?: number;
  verdict: WorkflowVerdict;
  comments?: string;
  requiredActions?: string[];
  allowedNextActions?: string[];
  reviewerId?: string;
  invocationOrigin: ReviewInvocationOrigin;
  reviewerOwnerContextId?: string;
  reviewerPrincipalId?: string;
  reviewerParticipantId?: string;
  actorKind?: SupervisorActorKind;
  completionReportSha256?: string;
  acceptIncompleteCoverage?: boolean;
  preparedHandoff?: PreparedWorkSessionHandoff;
  /** Explicit reviewer-authorized transfer to a verified alternate MCP origin (P0-5). */
  preparedOriginTransfer?: PreparedOriginTransfer;
  /** Server-validated external reviewer invocation context settled atomically inside the feedback transaction (K-WAKE-R2-007). */
  invocationSettlement?: InvocationSettlementContext;
  onBeforeCommit?: (committed: {
    feedbackId: string;
    status: string;
    verdict: WorkflowVerdict;
    submissionId: string;
    handoffId?: string;
    routeId?: string;
    routeEpoch?: number;
    workerHandoff?: ProvideFeedbackResult["workerHandoff"];
  }) => void;
}

export interface ProvideFeedbackResult {
  status: string;
  verdict: WorkflowVerdict;
  submissionId: string;
  feedbackId?: string;
  runId?: string;
  continuationId?: string;
  feedbackEventId?: string;
  handoffId?: string;
  handoffRevision?: number;
  handoffStatus?: string;
  /** Durable per-origin return inbox delivery ID materialized atomically inside the feedback transaction. */
  originDeliveryId?: string;
  destinationOriginId?: string;
  destinationOriginGeneration?: number;
  settlementReceipt?: InvocationSettlementReceipt;
  workerHandoff?: {
    fromAgent?: string;
    toAgent: string;
    toAgentId?: string;
    status: "requested" | "unchanged";
    transferId?: string;
  };
}

export interface ReassessUnknownProvenanceInput {
  sessionId: string;
  snapshotKind: WorkspaceSnapshotKind;
  snapshotRef: string;
  reason: string;
  invocationOrigin: ReviewInvocationOrigin;
  reviewerPrincipalId?: string;
  reviewerOwnerContextId?: string;
}

export interface ReassessUnknownProvenanceResult {
  reassessmentId: string;
  operationIds: string[];
  coverageStatus: CheckpointCoverage["status"];
  coverage: CheckpointCoverage;
}

export type CancellationTerminalProof =
  | { kind: "confirmed_not_dispatched"; runId?: string; dispatchIdempotencyKey?: string }
  | {
      kind: "adapter_cancelled_event";
      id?: string;
      runId: string;
      remoteRunId: string;
      attemptNumber: number;
      dispatchIdempotencyKey: string;
    }
  | { kind: "confirmed_worker_exit"; runId: string; attemptNumber?: number }
  | { kind: "peer_cancellation_receipt"; peerJobId?: string }
  | { kind: "participant_bound_run_terminated"; runId: string; terminationReceiptId: string }
  | { kind: "remote_absent_confirmed"; runId?: string; statusCode?: number }
  | { kind: "operator_historical_recovery"; recoveryEventId?: string; reason?: string };

export interface CancelSessionInput {
  sessionId: string;
  reason?: string;
  adapterEvent?: {
    id: string;
    runId: string;
    remoteRunId: string;
    attemptNumber: number;
    dispatchIdempotencyKey: string;
  };
  /**
   * Verifiable terminal execution proof required when finalizing a session
   * that still has a non-terminal correlated ACP run (K-REV-085).
   */
  terminalProof?: CancellationTerminalProof;
}

export interface AcknowledgeParticipantCancellationInput {
  sessionId: string;
  participantId: string;
  assignmentId: string;
  executionGeneration: number;
  cancellationIntentId: string;
  terminationReceiptId: string;
  reason?: string;
}

export interface AcknowledgeParticipantCancellationResult {
  status: string;
  alreadyCommitted: boolean;
  cancellationIntentId: string;
  terminationReceiptId: string;
  assignmentId: string;
  executionGeneration: number;
}

export interface ReviewWorkflowService {
  submitForReview(input: SubmitForReviewInput): Promise<SubmitForReviewResult>;
  provideFeedback(input: ProvideFeedbackInput): Promise<ProvideFeedbackResult>;
  reassessUnknownProvenance(input: ReassessUnknownProvenanceInput): Promise<ReassessUnknownProvenanceResult>;
  cancelSession(input: CancelSessionInput): { status: string };
  finalizeCancellation(input: CancelSessionInput): { status: string };
  reconcileCancellationIntents?(parentWorkSessionId?: string): number;
  acknowledgeParticipantCancellation?(
    input: AcknowledgeParticipantCancellationInput,
  ): AcknowledgeParticipantCancellationResult;
}

export interface ReviewWorkflowDeps {
  workSessions: any;
  eventStore: any;
  continuationManager: ContinuationManager;
  agentRegistry: AgentRegistryManager;
  db: DatabaseHandle;
  workspaces?: WorkspaceRegistry;
  reviewCheckpoints?: ReviewCheckpointManager;
  missionLedger?: MissionLedger;
  supervisorRuns?: SupervisorRuns;
  dispatchOutbox?: DispatchOutbox;
  reviewRoutes?: ReviewRouteStore;
  interruptWorkSessionForCorrection?: (workSessionId: string) => Promise<void>;
  reviewBrowserJobs?: ReviewerJobStore;
  onBrowserTargetsSettled?: (targets: Array<{ profileId: string; targetId: string }>) => Promise<void>;
  /** Canonical server-owned cloud egress extraProtectedPaths authority (K-WAKE-R8-007). */
  extraProtectedPaths?: readonly string[];
}

export const VALID_ACTION_CLASSES = [
  "read_files",
  "edit_files",
  "run_commands",
  "resubmit",
  "await_feedback",
  "cancel",
] as const;

const allowedNextActionsSchema = z.array(z.enum(VALID_ACTION_CLASSES)).optional();

export const DEFAULT_CHANGES_REQUESTED_ACTIONS: string[] = [
  "read_files",
  "edit_files",
  "run_commands",
  "resubmit",
  "await_feedback",
  "cancel",
];

export function validateAllowedNextActions(actions: string[] | undefined): void {
  if (actions === undefined) return;
  const parsed = allowedNextActionsSchema.safeParse(actions);
  if (!parsed.success) {
    throw new WorkflowError("allowedNextActions contains an invalid action class.", "bad_request", 400);
  }
}

export function resolveAllowedNextActions(input: ProvideFeedbackInput): string[] | undefined {
  if (input.allowedNextActions !== undefined) return input.allowedNextActions;
  if (input.verdict === "changes_requested") return DEFAULT_CHANGES_REQUESTED_ACTIONS;
  return undefined;
}
