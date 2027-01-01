/**
 * MCP-origin return-target resolution, terminal notices, origin transfer commit,
 * and typed continuation return target resolution inside the atomic feedback tx.
 *
 * Extracted from `feedback-service.ts` to preserve single-responsibility
 * decomposition while keeping every durable write inside the caller's single
 * SQLite transaction.
 */
import type { EventStoreEvent } from "../event-log.js";
import type { ReviewHandoff } from "../review-handoff/route-store.js";
import { enqueueExternalWorkflowEvent } from "../reviewer-invocation/external-events.js";
import type { WorkSession, WorkSessionSubmission } from "../work-sessions.js";
import { createMcpOriginStore } from "../mcp-origin/origin-store.js";
import { createOriginReturnInboxStore } from "../mcp-origin/return-inbox-store.js";
import type { ContinuationTargetKind } from "../mcp-origin/types.js";
import { shouldTolerateMissingTable } from "../db/schema-state.js";
import { isMissingTableError } from "./cancellation-proof.js";
import { WorkflowError, type ProvideFeedbackInput, type ProvideFeedbackResult, type ReviewWorkflowDeps } from "./types.js";

export interface ResolvedSubmissionOriginContext {
  originStore: ReturnType<typeof createMcpOriginStore>;
  originInbox: ReturnType<typeof createOriginReturnInboxStore>;
  submissionOriginLink: ReturnType<ReturnType<typeof createMcpOriginStore>["getSubmissionOriginLink"]>;
  defaultOriginId?: string;
  defaultOriginGeneration: number;
}

export function resolveSubmissionOriginContextTx(
  deps: Pick<ReviewWorkflowDeps, "db" | "workSessions">,
  input: Pick<ProvideFeedbackInput, "sessionId" | "submissionId">,
  session: WorkSession,
  correlatedRun: unknown,
): ResolvedSubmissionOriginContext {
  const originStore = createMcpOriginStore(deps.db);
  const originInbox = createOriginReturnInboxStore(deps.db);
  // Derive default return target strictly from the immutable
  // `submission_origin_links` record of the submission being reviewed.
  const submissionOriginLink = originStore.getSubmissionOriginLink(input.submissionId);
  const liveSessionForOrigin = deps.workSessions.get(input.sessionId) ?? session;
  const isReviewedClientOriginSession = Boolean(
    liveSessionForOrigin.activeOriginId || liveSessionForOrigin.authorOriginId,
  );
  if (isReviewedClientOriginSession && !correlatedRun && !submissionOriginLink) {
    if (liveSessionForOrigin.requiredReviewTarget || liveSessionForOrigin.workflowMode === "kontrol_enforced") {
      throw new WorkflowError(
        `Immutable submission_origin_links record missing for submission ${input.submissionId} on enforced MCP-origin session ${input.sessionId}.`,
        "conflict",
        409,
      );
    }
  }
  const linkedOriginId = submissionOriginLink?.originId;
  const defaultOriginId = linkedOriginId
    ?? (!correlatedRun ? (liveSessionForOrigin.activeOriginId ?? liveSessionForOrigin.authorOriginId) : undefined);
  const defaultOriginRecord = defaultOriginId ? originStore.getOrigin(defaultOriginId) : undefined;
  if (linkedOriginId && defaultOriginRecord && defaultOriginRecord.id !== linkedOriginId) {
    throw new WorkflowError(
      `Origin link mismatch for submission ${input.submissionId}: expected ${linkedOriginId}.`,
      "conflict",
      409,
    );
  }
  const defaultOriginGeneration = (defaultOriginRecord && defaultOriginRecord.id === defaultOriginId)
    ? Math.max(defaultOriginRecord.bindingGeneration, submissionOriginLink?.bindingGeneration ?? 1)
    : (submissionOriginLink?.bindingGeneration ?? liveSessionForOrigin.activeOriginGeneration ?? 1);

  return {
    originStore,
    originInbox,
    submissionOriginLink,
    defaultOriginId,
    defaultOriginGeneration,
  };
}

export function enqueueTerminalOriginNoticeTx(
  originCtx: ResolvedSubmissionOriginContext,
  input: Pick<ProvideFeedbackInput, "sessionId" | "submissionId" | "verdict" | "comments">,
  session: WorkSession,
  currentPending: WorkSessionSubmission,
  feedbackId: string,
  correlatedRun: unknown,
): { originDeliveryId?: string; destinationOriginId?: string; destinationOriginGeneration?: number } {
  if (!originCtx.defaultOriginId || correlatedRun) return {};
  const notice = originCtx.originInbox.enqueueTerminalNotice({
    workSessionId: input.sessionId,
    workspaceSessionId: session.workspaceSessionId,
    feedbackId,
    sourceSubmissionId: input.submissionId,
    reviewEpoch: currentPending.reviewEpoch,
    verdict: input.verdict === "approve" ? "approve" : "reject",
    destinationOriginId: originCtx.defaultOriginId,
    destinationGeneration: originCtx.defaultOriginGeneration,
    snapshotKind: currentPending.snapshotKind,
    snapshotRef: currentPending.snapshotRef ?? currentPending.snapshotCommit,
    reviewedDiffHash: currentPending.diffSha256,
    summaryText: input.comments,
  });
  return {
    originDeliveryId: notice.id,
    destinationOriginId: notice.destinationOriginId,
    destinationOriginGeneration: notice.destinationGeneration,
  };
}

export function commitPreparedOriginTransferTx(
  deps: Pick<ReviewWorkflowDeps, "db" | "workSessions">,
  originCtx: ResolvedSubmissionOriginContext,
  input: ProvideFeedbackInput,
  appendWorkflowEvent: (event: Parameters<ReviewWorkflowDeps["eventStore"]["appendEvent"]>[0]) => EventStoreEvent,
): {
  resolvedOriginId: string;
  resolvedOriginGeneration: number;
  transferId: string;
  committedWorkerHandoff: NonNullable<ProvideFeedbackResult["workerHandoff"]>;
} {
  const tr = input.preparedOriginTransfer!;
  if (tr.expectedSubmissionId && tr.expectedSubmissionId !== input.submissionId) {
    throw new WorkflowError(
      `Origin transfer failed: prepared transfer is bound to submission ${tr.expectedSubmissionId}, not ${input.submissionId}.`,
      "conflict",
      409,
    );
  }
  const liveSession = deps.workSessions.get(input.sessionId);
  if (
    !liveSession
    || liveSession.activeOriginId !== tr.fromOriginId
    || (liveSession.activeOriginGeneration ?? 1) !== tr.fromOriginGeneration
  ) {
    throw new WorkflowError(
      `Origin transfer failed: source origin ${tr.fromOriginId} (gen ${tr.fromOriginGeneration}) is no longer the active origin for session ${input.sessionId}.`,
      "conflict",
      409,
    );
  }
  const sourceOriginLive = originCtx.originStore.getOrigin(tr.fromOriginId);
  if (
    !sourceOriginLive
    || sourceOriginLive.status !== "active"
    || sourceOriginLive.workSessionId !== input.sessionId
    || sourceOriginLive.bindingGeneration !== tr.fromOriginGeneration
  ) {
    throw new WorkflowError(
      `Origin transfer failed: source origin ${tr.fromOriginId} (gen ${tr.fromOriginGeneration}) is no longer active on session ${input.sessionId}.`,
      "conflict",
      409,
    );
  }
  const destOriginLive = originCtx.originStore.getOrigin(tr.toOriginId);
  if (
    !destOriginLive
    || destOriginLive.status !== "active"
    || destOriginLive.workSessionId !== input.sessionId
    || destOriginLive.bindingGeneration !== tr.toOriginGeneration
  ) {
    throw new WorkflowError(
      `Origin transfer failed: destination origin ${tr.toOriginId} (gen ${tr.toOriginGeneration}) is no longer active on session ${input.sessionId}.`,
      "conflict",
      409,
    );
  }
  if (!tr.invitationId) {
    throw new WorkflowError(
      `Origin transfer failed: an accepted owner transfer invitation (invitationId) is mandatory for MCP origin transfers.`,
      "conflict",
      409,
    );
  }
  const invCommitted = originCtx.originStore.markTransferInvitationCommitted({
    invitationId: tr.invitationId,
    transferId: tr.transferId,
    workSessionId: input.sessionId,
    fromOriginId: tr.fromOriginId,
    fromOriginGeneration: tr.fromOriginGeneration,
    toOriginId: tr.toOriginId,
    toOriginGeneration: tr.toOriginGeneration,
  });
  if (!invCommitted) {
    throw new WorkflowError(
      `Origin transfer failed: transfer invitation ${tr.invitationId} is missing, expired, mismatched, or no longer accepted.`,
      "conflict",
      409,
    );
  }
  try {
    const nowCommitIso = new Date().toISOString();
    deps.db.sqlite.prepare(`
      update origin_transfer_intents
         set state = 'committed', updated_at = ?
       where id = ? and work_session_id = ? and state = 'quiescing_source'
    `).run(nowCommitIso, tr.transferId, input.sessionId);
  } catch (err) {
    if (!shouldTolerateMissingTable(deps.db, err, "origin_transfer_intents", 166)) throw err;
  }
  const frozen = originCtx.originStore.markOriginStatus({
    originId: tr.fromOriginId,
    expectedGeneration: tr.fromOriginGeneration,
    status: "transferred",
  });
  if (!frozen) {
    throw new WorkflowError(
      `Origin transfer failed: source origin ${tr.fromOriginId} (gen ${tr.fromOriginGeneration}) changed concurrently.`,
      "conflict",
      409,
    );
  }
  deps.workSessions.updateOriginBinding?.(input.sessionId, {
    activeOriginId: tr.toOriginId,
    activeOriginGeneration: tr.toOriginGeneration,
  });
  originCtx.originInbox.transferOpenDeliveries({
    workSessionId: input.sessionId,
    fromOriginId: tr.fromOriginId,
    toOriginId: tr.toOriginId,
    toOriginGeneration: tr.toOriginGeneration,
    transferId: tr.transferId,
  });
  appendWorkflowEvent({
    type: "session.handoff",
    sessionId: input.sessionId,
    payload: {
      transferId: tr.transferId,
      ...(tr.invitationId ? { invitationId: tr.invitationId } : {}),
      fromOriginId: tr.fromOriginId,
      fromOriginGeneration: tr.fromOriginGeneration,
      toOriginId: tr.toOriginId,
      toOriginGeneration: tr.toOriginGeneration,
      reason: tr.reason,
      state: "committed",
      contextTransferPacket: tr.contextTransferPacket,
      contextTransferSha256: tr.contextTransferSha256,
    },
  });
  appendWorkflowEvent({
    type: "session.handoff.state",
    sessionId: input.sessionId,
    payload: {
      transferId: tr.transferId,
      fromOriginId: tr.fromOriginId,
      toOriginId: tr.toOriginId,
      state: "committed",
    },
  });
  return {
    resolvedOriginId: tr.toOriginId,
    resolvedOriginGeneration: tr.toOriginGeneration,
    transferId: tr.transferId,
    committedWorkerHandoff: {
      fromAgent: tr.fromOriginId,
      toAgent: tr.toOriginId,
      toAgentId: tr.toOriginId,
      status: "requested",
      transferId: tr.transferId,
    },
  };
}

export function resolveContinuationTargetKindTx(
  deps: Pick<ReviewWorkflowDeps, "db">,
  input: ProvideFeedbackInput,
  originCtx: ResolvedSubmissionOriginContext,
  correlatedRun: unknown,
  resolvedOriginId: string | undefined,
): ContinuationTargetKind {
  const isPeerPull = (() => {
    try {
      const row = deps.db.sqlite.prepare(
        "select 1 from scheduled_jobs where work_session_id = ? and dispatch_target = 'peer_pull' limit 1",
      ).get(input.sessionId);
      return Boolean(row);
    } catch (err) {
      if (isMissingTableError(err, "scheduled_jobs")) return false;
      throw err;
    }
  })();
  const isParticipantSession = (() => {
    try {
      const row = deps.db.sqlite.prepare(
        "select assigned_participant_id as pid from work_sessions where id = ? limit 1",
      ).get(input.sessionId) as { pid?: string | null } | undefined;
      return Boolean(row?.pid);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/no such column:\s*assigned_participant_id/i.test(msg)) return false;
      throw err;
    }
  })();
  if (!input.preparedOriginTransfer && !input.preparedHandoff) {
    const conflictingTargets = [
      Boolean(isPeerPull),
      Boolean(correlatedRun && !isPeerPull),
      Boolean(originCtx.submissionOriginLink && !correlatedRun && !isPeerPull),
      Boolean(isParticipantSession && !correlatedRun && !isPeerPull && !originCtx.submissionOriginLink),
    ].filter(Boolean).length;
    if (conflictingTargets > 1 || (Boolean(originCtx.submissionOriginLink) && Boolean(correlatedRun))) {
      throw new WorkflowError(
        `Ambiguous continuation return target for session ${input.sessionId}: conflicting origin/run/participant evidence.`,
        "conflict",
        409,
      );
    }
  }
  return input.preparedOriginTransfer
    ? "mcp_origin"
    : input.preparedHandoff
      ? "acp_attempt"
      : isPeerPull
        ? "peer_pull"
        : correlatedRun
          ? "acp_attempt"
          : resolvedOriginId
            ? "mcp_origin"
            : isParticipantSession
              ? "participant"
              : "legacy_unknown";
}

export function enqueueOriginContinuationDeliveryTx(
  originCtx: ResolvedSubmissionOriginContext,
  input: Pick<ProvideFeedbackInput, "sessionId" | "submissionId" | "verdict" | "comments" | "requiredActions">,
  session: WorkSession,
  currentPending: WorkSessionSubmission,
  params: {
    continuationId: string;
    feedbackId: string;
    targetKind: ContinuationTargetKind;
    resolvedOriginId?: string;
    resolvedOriginGeneration: number;
    transferId?: string;
    resolvedAllowed?: string[];
  },
): { originDeliveryId?: string; destinationOriginId?: string; destinationOriginGeneration?: number } {
  if (params.targetKind !== "mcp_origin" || !params.resolvedOriginId) return {};
  const delivery = originCtx.originInbox.enqueueContinuationDelivery({
    workSessionId: input.sessionId,
    workspaceSessionId: session.workspaceSessionId,
    continuationId: params.continuationId,
    feedbackId: params.feedbackId,
    sourceSubmissionId: input.submissionId,
    reviewEpoch: currentPending.reviewEpoch,
    verdict: input.verdict,
    destinationOriginId: params.resolvedOriginId,
    destinationGeneration: params.resolvedOriginGeneration,
    transferId: params.transferId,
    allowedNextActions: params.resolvedAllowed ?? [],
    requiredActions: input.requiredActions ?? [],
    promptRef: params.continuationId,
    snapshotKind: currentPending.snapshotKind,
    snapshotRef: currentPending.snapshotRef ?? currentPending.snapshotCommit,
    reviewedDiffHash: currentPending.diffSha256,
    summaryText: input.comments,
  });
  return {
    originDeliveryId: delivery.id,
    destinationOriginId: delivery.destinationOriginId,
    destinationOriginGeneration: delivery.destinationGeneration,
  };
}

export function settleParticipantClaimsOnTerminalFeedbackTx(
  db: ReviewWorkflowDeps["db"],
  sessionId: string,
  workspaceSessionId: string,
  submissionId: string,
  reviewEpoch: number,
  nextStatus: string,
  verdict: ProvideFeedbackInput["verdict"],
  committedHandoff?: ReviewHandoff,
): void {
  const nowIso = new Date().toISOString();
  enqueueExternalWorkflowEvent(db.sqlite, {
    eventId: `ws_completed_${sessionId}_${nextStatus}`,
    eventType: "work_session.completed",
    classification: "lifecycle",
    workSessionId: sessionId,
    workspaceSessionId,
    aggregateId: sessionId,
    aggregateRevision: reviewEpoch,
    occurredAt: nowIso,
    ...(committedHandoff?.routeId ? { routeId: committedHandoff.routeId } : {}),
    ...(committedHandoff?.routeEpoch !== undefined ? { routeEpoch: committedHandoff.routeEpoch } : {}),
    payload: { status: nextStatus, verdict, submissionId, reviewEpoch },
  });
  try {
    db.sqlite.prepare(`
      update participant_task_claims
         set status = ?, uncertain_termination = 0, lease_expires_at = ?, updated_at = ?
       where work_session_id = ? and status not in ('completed', 'cancelled')
    `).run(verdict === "approve" ? "completed" : "released", nowIso, nowIso, sessionId);
  } catch (err) {
    if (!isMissingTableError(err, "participant_task_claims")) throw err;
  }
}
