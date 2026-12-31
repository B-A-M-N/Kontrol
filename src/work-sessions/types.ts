/**
 * Work-session domain types
 *
 * Extracted verbatim from work-sessions.ts (P1 god-object decomposition).
 * These declarations are shared by every store and by the manager façade;
 * external consumers keep importing them from "../work-sessions.js".
 */
import type { ReviewFile, WorkspaceSnapshotKind } from "../review-checkpoints.js";
import type { CheckpointCoverage } from "../checkpoint-coverage.js";

export type WorkSessionStatus =
  | "in_progress"
  | "cancelling"
  | "drafting"
  | "awaiting_review"
  | "in_review"
  | "review_in_progress"
  | "resuming"
  | "changes_requested"
  | "completed"
  | "approved"
  | "rejected"
  | "stale"
  | "cancelled"
  | "failed"
  | "failed_protocol";

/** One status vocabulary for admission, execution, and worker authority. */
export const TERMINAL_WORK_SESSION_STATUSES: ReadonlySet<string> = new Set([
  "completed", "approved", "rejected", "cancelled", "failed", "failed_protocol",
]);

export function isTerminalWorkSessionStatus(status: WorkSessionStatus): boolean {
  return TERMINAL_WORK_SESSION_STATUSES.has(status);
}

export function isWorkSessionReviewPending(status: WorkSessionStatus): boolean {
  return status === "awaiting_review" || status === "in_review" || status === "review_in_progress";
}

export function workSessionDispatchBlockReason(status: WorkSessionStatus): string | undefined {
  if (isTerminalWorkSessionStatus(status) || status === "cancelling" || isWorkSessionReviewPending(status)) {
    return `Work session is ${status}; new dispatch is not permitted.`;
  }
  return undefined;
}

export type SubmissionVerdict = "approve" | "changes_requested" | "reject";
/**
 * Transport-independent completion policy.
 * - `reviewer_approval_required`: canonical policy requiring authenticated reviewer approval.
 * - `webui_approval_required`: legacy alias with identical reviewer-approval semantics.
 * - `agent_completion`: worker may complete without reviewer approval.
 */
export type CompletionPolicy = "agent_completion" | "reviewer_approval_required" | "webui_approval_required";

export function requiresReviewerApproval(policy: string | null | undefined): boolean {
  return policy === "reviewer_approval_required" || policy === "webui_approval_required";
}
export type WorkflowMode = "direct" | "kontrol_enforced";
export function validWorkSessionPolicy(policy: unknown, mode: unknown): boolean {
  return (policy === "agent_completion" || requiresReviewerApproval(typeof policy === "string" ? policy : undefined))
    && (mode === "direct" || mode === "kontrol_enforced")
    && (mode !== "kontrol_enforced" || requiresReviewerApproval(typeof policy === "string" ? policy : undefined));
}
export function normalizeWorkSessionPolicy(input: {
  completionPolicy?: CompletionPolicy;
  workflowMode?: WorkflowMode;
}): { completionPolicy: CompletionPolicy; workflowMode: WorkflowMode } {
  const workflowMode = input.workflowMode ?? "direct";
  const requested = input.completionPolicy ?? "agent_completion";
  const completionPolicy = workflowMode === "kontrol_enforced" && !requiresReviewerApproval(requested)
    ? "reviewer_approval_required" : requested;
  return { completionPolicy, workflowMode };
}

export type WorkSessionTaskKind = "audit" | "implementation" | "general";

export type ReportDepth = "brief" | "full";

export interface AuditSource {
  kind: "git" | "filesystem";
  ref: string;
}

export type AuditAreaStatus = "uninspected" | "in_progress" | "inspected" | "blocked";

export interface AuditAreaRecord {
  area: string;
  status: AuditAreaStatus;
  evidenceReferences: string[];
  sourceKind?: "git" | "filesystem";
  sourceRevision?: string;
  blockerReason?: string;
  updatedAt: string;
}

export interface WorkSessionTaskContract {
  taskKind: WorkSessionTaskKind;
  originalTask?: string;
  requiredComponents?: string[];
  requireCompleteReport?: boolean;
  reportDepth?: ReportDepth;
  auditSource?: AuditSource;
}

export interface WorkSession {
  id: string;
  projectId?: string;
  workspaceSessionId: string;
  status: WorkSessionStatus;
  completionPolicy: CompletionPolicy;
  workflowMode: WorkflowMode;
  reviewEpoch: number;
  submittedBy: string;
  ownerContextId?: string;
  principalId?: string;
  installationId?: string;
  title?: string;
  taskKind?: WorkSessionTaskKind;
  taskContract?: WorkSessionTaskContract;
  auditCoverage?: AuditAreaRecord[];
  lastConsumedFeedbackId?: string;
  lastConsumedReviewEpoch: number;
  /** P0-1/P0-2: Explicit enforced review admission & durable MCP origin authority. */
  requiredReviewTarget?: "webui" | "native_reviewer";
  requiredRouteId?: string;
  requiredRouteTransport?: string;
  requiredRouteProvider?: string;
  requiredRouteOwnerPrincipalId?: string;
  requiredRoutePresetId?: string;
  requiredRoutePresetRevision?: number;
  authorOriginId?: string;
  activeOriginId?: string;
  activeOriginGeneration?: number;
  createdAt: string;
  updatedAt: string;
  latestSubmission?: WorkSessionSubmission;
  latestFeedback?: WorkSessionFeedback;
  /** P1 #7: lifecycle classification for UI grouping. */
  lifecycle: WorkSessionLifecycle;
  runtimeState: WorkSessionRuntimeState;
}

/** Compact workspace-level projection used by the WebUI session picker. */
export interface WorkspaceSessionSurfaceEntry {
  sessionId: string;
  workspaceSessionId: string;
  status: string;
  lifecycle: WorkSessionLifecycle;
  runtimeState: WorkSessionRuntimeState;
  title?: string;
  submittedBy: string;
  updatedAt: string;
  runId?: string;
  lastHeartbeatAt?: string;
  hasMission: boolean;
  missionStatus?: string;
  missionCycleNumber?: number;
  missionMaxCycles?: number;
  lastSeq: number;
  submissionCount: number;
  unresolvedMessageCount: number;
  pendingApprovalCount: number;
  latestSubmission?: {
    submissionId: string;
    submissionNumber: number;
    status: string;
    additions: number;
    removals: number;
    diffSha256?: string;
    reviewEpoch?: number;
  };
  latestFeedback?: {
    id: string;
    submissionId?: string;
    verdict: string;
    comments?: string;
    reviewerId?: string;
  };
  /** Bounded open agent questions/blockers for cold-reconnect Decision Center
   * hydration without N+1 per-session snapshot fetches. */
  openMessages?: Array<{
    messageId: string;
    kind: string;
    title?: string;
    bodyPreview?: string;
    runId?: string;
    createdAt: string;
  }>;
}

/** P1 #7: lifecycle classification distinguishing live work from stale/orphaned sessions. */
export type WorkSessionLifecycle =
  | "active_worker"      // worker is actively running (has live run + recent heartbeat)
  | "awaiting_review"    // submitted, waiting for reviewer
  | "resumable"         // changes_requested, worker can resume
  | "detached"          // worker exited but session is still open
  | "stale"             // in_progress but no living run/heartbeat for >1h
  | "archived"          // terminal (approved/rejected/cancelled/failed)
  | "pending";          // in_progress but not yet classified

export type WorkSessionRuntimeState = "running" | "parked" | "detached" | "stale" | "orphaned" | "archived" | "pending";

export interface WorkSessionSubmission {
  id: string;
  workSessionId: string;
  submissionNumber: number;
  diff?: string;
  diffSha256?: string;
  /** Explicit backend-neutral checkpoint identity. */
  snapshotKind?: WorkspaceSnapshotKind;
  snapshotRef?: string;
  /** @deprecated Legacy Git projection retained for old database rows. */
  snapshotCommit?: string;
  reviewEpoch: number;
  message?: string;
  summaryJson?: string;
  /** Structured checkpoint metadata; verification must not parse diff text. */
  files?: ReviewFile[];
  status: "pending" | "reviewed";
  createdAt: string;
  feedback?: WorkSessionFeedback;
  /** Aggregate diff stats from the review checkpoint. */
  additions?: number;
  removals?: number;
  /** P1 (audit): structured mutations the active checkpoint backend cannot
   * represent in this submission's diff (excluded/ignored trees). Nonempty
   * means the review is INCOMPLETE and ordinary approval must be refused
   * until the reviewer explicitly accepts the condition. */
  coverage?: CheckpointCoverage;
  coverageStatus: "complete" | "incomplete" | "unknown";
  /** Authoritative producer attempt binding captured when the submission was accepted. */
  producerRunId?: string;
  producerAttemptNumber?: number;
  producerDispatchIdempotencyKey?: string;
  producerAgentId?: string;
  producerExecutionIdentitySha256?: string;
}

export interface WorkSessionFeedback {
  id: string;
  workSessionId: string;
  submissionId: string;
  verdict: SubmissionVerdict;
  comments?: string;
  filesJson?: string;
  requiredActionsJson?: string;
  allowedNextActionsJson?: string;
  reviewerId?: string;
  completionReportSha256?: string;
  createdAt: string;
}

export interface ToolEvent {
  id: string;
  workSessionId: string;
  workspaceSessionId?: string;
  tool: string;
  inputJson: string;
  outputSummary?: string;
  path?: string;
  success: boolean;
  elapsedMs: number;
  createdAt: string;
}

export interface WorkspaceLease {
  canonicalRoot: string;
  workspaceSessionId: string;
  workSessionId: string;
  leaseKind: "modify" | "peer_job" | "cleanup_pending";
  /** Recovery and terminal-cleanup reservations remain fenced until explicit release. */
  durableRecovery?: boolean;
  ownerInstanceId: string;
  /** Owner-generation fencing token. Explicit takeover rotates it; renewal preserves it. */
  leaseNonce: string;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
}

export interface WorkspaceSessionSurfaceCursor {
  updatedAt: string;
  sessionId: string;
}

export interface RuntimeReconciliationPage {
  examined?: number;
  reconciled: number;
  markedStale: number;
  nextAfterId?: string;
  hasMore: boolean;
}

export type WorkspaceLeaseResult =
  | { acquired: true; lease: WorkspaceLease }
  | { acquired: false; conflictingWorkSessionId: string; workspaceSessionId: string; expiresAt: string; durableRecovery?: boolean };
