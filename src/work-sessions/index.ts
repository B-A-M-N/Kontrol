/**
 * WorkSessionManager façade
 *
 * Extracted from work-sessions.ts (P1 god-object decomposition). The façade
 * wires the domain stores over ONE shared DatabaseHandle and preserves the
 * exact WorkSessionManager interface external consumers already use. The
 * review-transition transactions stay whole inside the review store; the
 * façade adds only cross-store orchestration (lease release on terminal
 * status, terminal callbacks).
 */
import { openDatabase, type DatabaseHandle } from "../db/client.js";
import type {
  AuditAreaRecord,
  AuditAreaStatus,
  RuntimeReconciliationPage,
  ToolEvent,
  WorkSession,
  WorkSessionFeedback,
  WorkSessionStatus,
  WorkSessionSubmission,
  WorkSessionTaskContract,
  WorkSessionTaskKind,
  WorkspaceLease,
  WorkspaceLeaseResult,
  WorkspaceSessionSurfaceCursor,
  WorkspaceSessionSurfaceEntry,
  CompletionPolicy,
  SubmissionVerdict,
} from "./types.js";
import type { ReviewFile, WorkspaceSnapshotKind } from "../review-checkpoints.js";
import type { CheckpointCoverage } from "../checkpoint-coverage.js";
import { createWorkSessionStore } from "./session-store.js";
import { createWorkspaceLeaseStore } from "./lease-store.js";
import { createReviewSubmissionStore } from "./review-store.js";
import { createWorkSessionToolEventStore } from "./tool-event-store.js";
import { createWorkSessionQueries } from "./queries.js";
import {
  createWorkSessionExecutionBindingStore,
  type BindExecutionAffinityInput,
  type TransitionExecutionAffinityOnHandoffInput,
} from "./execution-binding-store.js";
import type { WorkSessionExecutionBinding } from "../review-thread/worker-execution-identity.js";
import { reconcileRuntimeStates } from "./runtime-state.js";
import { workspaceSessions } from "../db/schema.js";
import { eq } from "drizzle-orm";

export interface WorkSessionManager {
  create(input: {
    workspaceSessionId: string;
    submittedBy: string;
    title?: string;
    initialStatus?: "in_progress" | "drafting";
    completionPolicy?: CompletionPolicy;
    workflowMode?: "direct" | "kontrol_enforced";
    ownerContextId?: string;
    principalId?: string;
    taskKind?: WorkSessionTaskKind;
    taskContract?: WorkSessionTaskContract;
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
  }): WorkSession;
  updateOriginBinding?(
    id: string,
    input: {
      authorOriginId?: string;
      activeOriginId: string;
      activeOriginGeneration: number;
    },
  ): void;
  adoptReviewContract?(
    id: string,
    input: {
      completionPolicy: CompletionPolicy;
      workflowMode: "direct" | "kontrol_enforced";
      requiredReviewTarget?: "webui" | "native_reviewer";
      requiredRouteId?: string;
      requiredRouteTransport?: string;
      requiredRouteProvider?: string;
      requiredRouteOwnerPrincipalId?: string;
      requiredRoutePresetId?: string;
      requiredRoutePresetRevision?: number;
      taskKind?: WorkSessionTaskKind;
      taskContract?: WorkSessionTaskContract;
      baselineSnapshotKind?: string;
      baselineSnapshotRef?: string;
    },
  ): WorkSession;
  get(id: string): WorkSession | undefined;
  updateAuditCoverage(
    id: string,
    updates: Array<{
      area: string;
      status: AuditAreaStatus;
      evidenceReferences?: string[];
      sourceRevision?: string;
      blockerReason?: string;
    }>,
  ): AuditAreaRecord[];
  listByWorkspace(workspaceSessionId: string, limit?: number): WorkSession[];
  updateStatus(id: string, status: WorkSessionStatus): void;
  acquireWorkspaceLease(input: {
    canonicalRoot: string;
    workspaceSessionId: string;
    workSessionId: string;
    ownerInstanceId?: string;
    ttlMs?: number;
    takeover?: boolean;
    leaseKind?: "modify" | "peer_job";
  }): WorkspaceLeaseResult;
  restoreWorkspaceLeaseForSession(previous: WorkspaceLease, expectedLeaseNonce: string): boolean;
  releaseWorkspaceLeasesForSession(workSessionId: string): number;
  /** Rollback release that never deletes a cleanup-pending fence. */
  releaseUnfencedWorkspaceLeasesForSession(workSessionId: string): number;
  releaseWorkspaceLeaseForSession(workSessionId: string, leaseNonce: string): boolean;
  renewWorkspaceLeaseForSession(workSessionId: string, ttlMs: number | undefined, leaseNonce: string): number;
  getActiveWorkspaceLease(canonicalRoot: string): WorkspaceLease | undefined;
  getWorkspaceLeaseForSession(workSessionId: string): WorkspaceLease | undefined;
  submitForReview(input: {
    workSessionId: string;
    diff?: string;
    diffSha256?: string;
    snapshotCommit?: string;
    snapshotKind?: WorkspaceSnapshotKind;
    snapshotRef?: string;
    message?: string;
    summaryJson?: string;
    files?: ReviewFile[];
    coverage?: CheckpointCoverage;
  }): WorkSessionSubmission;
  submitFeedback(input: {
    workSessionId: string;
    submissionId: string;
    verdict: SubmissionVerdict;
    comments?: string;
    filesJson?: string;
    requiredActions?: string[];
    allowedNextActions?: string[];
    reviewerId?: string;
    completionReportSha256?: string;
  }): WorkSessionFeedback;
  logToolEvent(input: {
    workSessionId: string;
    workspaceSessionId: string;
    tool: string;
    inputJson: string;
    outputSummary?: string;
    path?: string;
    success: boolean;
    elapsedMs: number;
  }): ToolEvent;
  /** P2 #54: Compact recent summary (default 50). */
  getRecentToolEvents(workSessionId: string, limit?: number): ToolEvent[];
  /** P2 #54: Full history with pagination. */
  listToolEvents(workSessionId: string, afterId?: string, limit?: number): ToolEvent[];
  /** @deprecated Use getRecentToolEvents() or listToolEvents() */
  getToolEvents(workSessionId: string, limit?: number): ToolEvent[];
  getAllToolEvents(workSessionId: string, limit?: number): ToolEvent[];
  getSuccessfulInspectionEvents?(workSessionId: string, limit?: number): ToolEvent[];
  getExecutionToolEvents?(workSessionId: string, limit?: number): ToolEvent[];
  getSubmissions(workSessionId: string): WorkSessionSubmission[];
  getLatestSubmission(workSessionId: string): WorkSessionSubmission | undefined;
  getLatestFeedback(workSessionId: string): WorkSessionFeedback | undefined;
  countFeedback(workSessionId: string): number;
  markFeedbackConsumed(workSessionId: string, feedbackId: string): void;
  getLatestFeedbackAfter(workSessionId: string, afterFeedbackId?: string): WorkSessionFeedback | undefined;
  listPendingReviews(workspaceSessionId?: string, limit?: number): WorkSession[];
  listActiveWorkSessions(workspaceSessionId?: string, limit?: number): WorkSession[];
  listLiveWorkSessions(workspaceSessionId?: string, limit?: number): WorkSession[];
  listRecoverableWorkSessions(workspaceSessionId?: string, limit?: number): WorkSession[];
  listStaleWorkSessions(workspaceSessionId?: string, limit?: number): WorkSession[];
  /** Reconcile one bounded page of runtime state. */
  reconcileRuntimeStates(afterSessionId?: string, limit?: number): RuntimeReconciliationPage;
  countActiveWorkSessions(): number;
  countPendingReviews(): number;
  /** P1 #23: List all work sessions (including terminal) for maintenance. */
  listAllWorkSessions(workspaceSessionId?: string, limit?: number): WorkSession[];
  /** Compact projection variants used by bridge discovery without N+1 enrichment. */
  getWorkspaceSessionSurface(
    workspaceSessionId?: string,
    limit?: number,
    filter?: "all" | "pending_review" | "stale_pending_review" | "live",
    after?: WorkspaceSessionSurfaceCursor,
    ownerContextId?: string,
    principalId?: string,
  ): WorkspaceSessionSurfaceEntry[];
  getWorkspaceEventCursor(workspaceSessionId?: string): number;
  /** P2 #10: Active-session projection with all needed fields in one query. */
  listActiveWorkSessionsProjection(workspaceSessionId?: string): Array<{
    sessionId: string;
    workspaceSessionId: string;
    status: string;
    title?: string;
    submittedBy: string;
    updatedAt: string;
    submissionCount: number;
  }>;
  /**
   * P1 #18: bounded cursor page of session IDs eligible for telemetry
   * compaction (terminal sessions, or parked/stale reviews). Returns only
   * IDs — no full projection hydration — so the five-minute maintenance
   * loop never sweeps unbounded sessions at once.
   */
  listSessionIdsNeedingCompaction(afterSessionId?: string, limit?: number): string[];
  getExecutionBinding(workSessionId: string): WorkSessionExecutionBinding | undefined;
  bindInitialExecutionAffinity(input: BindExecutionAffinityInput): {
    ok: true;
    binding: WorkSessionExecutionBinding;
    created: boolean;
  } | {
    ok: false;
    reason: string;
    existing?: WorkSessionExecutionBinding;
  };
  transitionExecutionAffinityOnHandoff(input: TransitionExecutionAffinityOnHandoffInput): {
    ok: true;
    binding: WorkSessionExecutionBinding;
  } | {
    ok: false;
    reason: string;
  };
  close(): void;
}

export interface WorkSessionManagerOptions {
  onTerminal?: (workSessionId: string) => void | Promise<void>;
  onTerminalFailure?: (workSessionId: string, error: unknown) => void;
  installationId?: string;
}

export function createWorkSessionManager(
  stateDirOrHandle: string | DatabaseHandle,
  options: WorkSessionManagerOptions = {},
): WorkSessionManager {
  const database =
    typeof stateDirOrHandle === "string" ? openDatabase(stateDirOrHandle) : stateDirOrHandle;
  const ownsDatabase = typeof stateDirOrHandle === "string";

  const leases = createWorkspaceLeaseStore(database);
  const sessions = createWorkSessionStore({
    db: database,
    releaseWorkspaceLeasesForSession: (workSessionId) => leases.releaseWorkspaceLeasesForSession(workSessionId),
    markWorkspaceLeaseCleanupPending: (workSessionId) => leases.markWorkspaceLeaseCleanupPending(workSessionId),
    onTerminal: options.onTerminal,
    onTerminalFailure: options.onTerminalFailure,
    installationId: options.installationId,
  });
  const reviews = createReviewSubmissionStore(database, {
    releaseWorkspaceLeasesForSession: (workSessionId) => leases.releaseWorkspaceLeasesForSession(workSessionId),
    markWorkspaceLeaseCleanupPending: (workSessionId) => leases.markWorkspaceLeaseCleanupPending(workSessionId),
    onTerminal: options.onTerminal,
    onTerminalFailure: options.onTerminalFailure,
  });
  const toolEvents = createWorkSessionToolEventStore(database);
  const executionBindings = createWorkSessionExecutionBindingStore(database);
  const queries = createWorkSessionQueries(database, {
    projectIdForWorkspace: (workspaceSessionId) => sessionsProjectId(database, workspaceSessionId),
    enrichSession: (row) => sessions.enrichSession(row),
  });

  return {
    create: (input) => sessions.create(input),
    updateOriginBinding: (id, input) => sessions.updateOriginBinding(id, input),
    adoptReviewContract: (id, input) => sessions.adoptReviewContract(id, input),
    get: (id) => sessions.get(id),
    updateAuditCoverage: (id, updates) => sessions.updateAuditCoverage(id, updates),
    listByWorkspace: (workspaceSessionId, limit) => sessions.listByWorkspace(workspaceSessionId, limit),
    updateStatus: (id, status) => sessions.updateStatus(id, status),
    acquireWorkspaceLease: (input) => leases.acquireWorkspaceLease(input),
    restoreWorkspaceLeaseForSession: (previous, expectedLeaseNonce) => leases.restoreWorkspaceLeaseForSession(previous, expectedLeaseNonce),
    releaseWorkspaceLeasesForSession: (workSessionId) => leases.releaseWorkspaceLeasesForSession(workSessionId),
    releaseUnfencedWorkspaceLeasesForSession: (workSessionId) => leases.releaseUnfencedWorkspaceLeasesForSession(workSessionId),
    releaseWorkspaceLeaseForSession: (workSessionId, leaseNonce) => leases.releaseWorkspaceLeaseForSession(workSessionId, leaseNonce),
    renewWorkspaceLeaseForSession: (workSessionId, ttlMs, leaseNonce) =>
      leases.renewWorkspaceLeaseForSession(workSessionId, ttlMs, leaseNonce),
    getActiveWorkspaceLease: (canonicalRoot) => leases.getActiveWorkspaceLease(canonicalRoot),
    getWorkspaceLeaseForSession: (workSessionId) => leases.getWorkspaceLeaseForSession(workSessionId),
    submitForReview: (input) => reviews.submitForReview(input),
    submitFeedback: (input) => reviews.submitFeedback(input),
    logToolEvent: (input) => toolEvents.logToolEvent(input),
    getRecentToolEvents: (workSessionId, limit) => toolEvents.getRecentToolEvents(workSessionId, limit),
    listToolEvents: (workSessionId, afterId, limit) => toolEvents.listToolEvents(workSessionId, afterId, limit),
    getToolEvents: (workSessionId, limit) => toolEvents.getToolEvents(workSessionId, limit),
    getAllToolEvents: (workSessionId, limit) => toolEvents.getAllToolEvents(workSessionId, limit),
    getSuccessfulInspectionEvents: (workSessionId, limit) => toolEvents.getSuccessfulInspectionEvents(workSessionId, limit),
    getExecutionToolEvents: (workSessionId, limit) => toolEvents.getExecutionToolEvents(workSessionId, limit),
    getSubmissions: (workSessionId) => reviews.getSubmissions(workSessionId),
    getLatestSubmission: (workSessionId) => reviews.getLatestSubmission(workSessionId),
    getLatestFeedback: (workSessionId) => reviews.getLatestFeedback(workSessionId),
    countFeedback: (workSessionId) => reviews.countFeedback(workSessionId),
    markFeedbackConsumed: (workSessionId, feedbackId) => reviews.markFeedbackConsumed(workSessionId, feedbackId),
    getLatestFeedbackAfter: (workSessionId, afterFeedbackId) => reviews.getLatestFeedbackAfter(workSessionId, afterFeedbackId),
    listPendingReviews: (workspaceSessionId, limit) => queries.listPendingReviews(workspaceSessionId, limit),
    listActiveWorkSessions: (workspaceSessionId, limit) => queries.listActiveWorkSessions(workspaceSessionId, limit),
    listLiveWorkSessions: (workspaceSessionId, limit) => queries.listLiveWorkSessions(workspaceSessionId, limit),
    listRecoverableWorkSessions: (workspaceSessionId, limit) => queries.listRecoverableWorkSessions(workspaceSessionId, limit),
    listStaleWorkSessions: (workspaceSessionId, limit) => queries.listStaleWorkSessions(workspaceSessionId, limit),
    listAllWorkSessions: (workspaceSessionId, limit) => queries.listAllWorkSessions(workspaceSessionId, limit),
    reconcileRuntimeStates: (afterSessionId, limit) => reconcileRuntimeStates(database, afterSessionId, limit),
    countActiveWorkSessions: () => queries.countActiveWorkSessions(),
    countPendingReviews: () => queries.countPendingReviews(),
    getWorkspaceSessionSurface: (workspaceSessionId, limit, filter, after, ownerContextId, principalId) =>
      queries.getWorkspaceSessionSurface(workspaceSessionId, limit, filter, after, ownerContextId, principalId),
    getWorkspaceEventCursor: (workspaceSessionId) => queries.getWorkspaceEventCursor(workspaceSessionId),
    listActiveWorkSessionsProjection: (workspaceSessionId) => queries.listActiveWorkSessionsProjection(workspaceSessionId),
    listSessionIdsNeedingCompaction: (afterSessionId, limit) => queries.listSessionIdsNeedingCompaction(afterSessionId, limit),
    getExecutionBinding: (workSessionId) => executionBindings.get(workSessionId),
    bindInitialExecutionAffinity: (input) => executionBindings.bindInitial(input),
    transitionExecutionAffinityOnHandoff: (input) => executionBindings.transitionOnCommittedHandoff(input),
    // P2 #56: Only close the DB handle if this manager opened it
    close(): void {
      if (ownsDatabase) {
        database.close();
      }
    },
  };
}

function sessionsProjectId(db: DatabaseHandle, workspaceSessionId: string): string | undefined {
  const row = db.db.select({ projectId: workspaceSessions.projectId })
    .from(workspaceSessions)
    .where(eq(workspaceSessions.id, workspaceSessionId))
    .get();
  return row?.projectId ?? undefined;
}
