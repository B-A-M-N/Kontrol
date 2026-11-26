/**
 * Explicit, audited recovery for unknown shell mutation provenance.
 */
import type { EventStoreEvent } from "../event-log.js";
import {
  normalizeWorkspaceSnapshotIdentity,
  type ReviewCheckpointManager,
  type WorkspaceSnapshot,
} from "../review-checkpoints.js";
import {
  TERMINAL_STATUSES,
  WorkflowError,
  type ReassessUnknownProvenanceInput,
  type ReassessUnknownProvenanceResult,
  type ReviewWorkflowDeps,
} from "./types.js";
import { withWorkspaceBoundary } from "./workspace-boundary.js";

export function createSubmissionProvenanceService(deps: ReviewWorkflowDeps) {
  const { workSessions, eventStore, db, workspaces, reviewCheckpoints } = deps;

  return async function reassessUnknownProvenance(
    input: ReassessUnknownProvenanceInput,
  ): Promise<ReassessUnknownProvenanceResult> {
    const session = workSessions.get(input.sessionId);
    if (!session) {
      throw new WorkflowError(`Session not found: ${input.sessionId}`, "not_found", 404);
    }
    if (TERMINAL_STATUSES.has(session.status)) {
      throw new WorkflowError(`Session ${input.sessionId} is already ${session.status}; provenance cannot be reassessed.`, "terminal", 409);
    }
    if (input.invocationOrigin === "authenticated_reviewer" && !input.reviewerPrincipalId) {
      throw new WorkflowError("Reassessment requires an authenticated reviewer principal; authority cannot be asserted by the reviewed worker.", "bad_request", 400);
    }
    if (input.invocationOrigin !== "authenticated_reviewer" && input.invocationOrigin !== "internal_supervisor") {
      throw new WorkflowError("Reassessment requires review authority.", "bad_request", 400);
    }
    if (!input.reason?.trim()) {
      throw new WorkflowError("Reassessment requires an explicit reason.", "bad_request", 400);
    }
    if (!reviewCheckpoints || typeof reviewCheckpoints.reassessUnknownProvenance !== "function" || !workspaces) {
      throw new WorkflowError("Review-checkpoint service unavailable; unknown provenance cannot be reassessed.", "server_error", 500);
    }
    let snapshotIdentity: ReturnType<typeof normalizeWorkspaceSnapshotIdentity>;
    try {
      snapshotIdentity = normalizeWorkspaceSnapshotIdentity({ snapshotKind: input.snapshotKind, snapshotRef: input.snapshotRef });
    } catch (error) {
      throw new WorkflowError(error instanceof Error ? error.message : "Invalid reassessment snapshot.", "bad_request", 400);
    }
    if (!snapshotIdentity) {
      throw new WorkflowError("Reassessment requires the exact snapshot the reviewer inspected.", "bad_request", 400);
    }
    const snapshot: WorkspaceSnapshot = { ...snapshotIdentity, createdAt: new Date().toISOString() };
    const ws = workspaces.getWorkspace(session.workspaceSessionId);
    return withWorkspaceBoundary(deps, input.sessionId, async () => {
      let record: Awaited<ReturnType<NonNullable<ReviewCheckpointManager["reassessUnknownProvenance"]>>>;
      try {
        record = await reviewCheckpoints.reassessUnknownProvenance({
          workspaceId: session.workspaceSessionId,
          root: ws.root,
          workSessionId: session.id,
          snapshot,
          reviewerAuthority: input.invocationOrigin,
          reviewerPrincipalId: input.reviewerPrincipalId,
          reviewerOwnerContextId: input.reviewerOwnerContextId,
          reason: input.reason,
        });
      } catch (error) {
        throw new WorkflowError(error instanceof Error ? error.message : "Reassessment failed.", "conflict", 409);
      }
      const publishQueue: EventStoreEvent[] = [];
      db.sqlite.transaction(() => {
        const appended = eventStore.appendEvent({
          type: "review.coverage.reassessed",
          sessionId: input.sessionId,
          payload: {
            reassessmentId: record.reassessmentId,
            operationIds: record.operationIds,
            snapshotKind: snapshot.kind,
            snapshotRef: snapshot.ref,
            coverageStatus: record.coverage.status,
            reviewerAuthority: input.invocationOrigin,
            reviewerPrincipalId: input.reviewerPrincipalId,
            reviewerOwnerContextId: input.reviewerOwnerContextId,
            reason: input.reason.trim(),
          },
        }, { publish: false });
        publishQueue.push(appended);
      })();
      eventStore.publishEvents(publishQueue);
      return {
        reassessmentId: record.reassessmentId,
        operationIds: record.operationIds,
        coverageStatus: record.coverage.status,
        coverage: record.coverage,
      };
    });
  };
}
