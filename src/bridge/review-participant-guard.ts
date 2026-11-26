/**
 * Extracted Federated Participant Guard for Review Bridge Tools
 * (F-015..F-018, F-021, F-022, Section 14 row 7).
 *
 * Isolates federated participant execution context, assignment/generation
 * fencing, mandatory continuation verification, and independent reviewer
 * feedback authorization from `src/bridge/review-tools.ts`.
 */
import type { BridgeConfig } from "./context.js";
import { authorizeParticipantOperation } from "../participants/authorization-service.js";
import { createParticipantStore } from "../participants/store.js";

export interface ParticipantSubmitAuthSuccess {
  ok: true;
  activeClaim?: {
    participantId: string;
    assignmentId: string;
    executionGeneration: number;
    continuationId?: string;
  };
  producerClaim?: {
    runId: string;
    attemptNumber?: number;
    agentId?: string;
    dispatchIdempotencyKey?: string;
  };
}

export interface ParticipantGuardError {
  ok: false;
  errorCode: string;
  message: string;
  continuationId?: string;
}

export function authorizeParticipantSubmitForReview(
  config: BridgeConfig,
  input: {
    sessionId: string;
    workspaceSessionId: string;
    assignmentId?: string;
    executionGeneration?: number;
    continuationId?: string;
  },
): ParticipantSubmitAuthSuccess | ParticipantGuardError {
  if (!config.connectionContext?.authenticatedParticipant || !config.db) {
    return { ok: true };
  }
  if (!input.assignmentId || input.executionGeneration === undefined || !Number.isSafeInteger(input.executionGeneration) || input.executionGeneration < 1) {
    return { ok: false, errorCode: "stale_execution_generation", message: "Exact participant execution identity (assignmentId and executionGeneration) is required for submit_for_review." };
  }
  const pStore = createParticipantStore(config.db);
  const authz = authorizeParticipantOperation({
    db: config.db, participants: pStore, workspaces: config.workspaces, connectionContext: config.connectionContext,
    operation: "submit_implementation", toolName: "submit_for_review",
    workSessionId: input.sessionId, workspaceSessionId: input.workspaceSessionId,
    assignmentId: input.assignmentId, executionGeneration: input.executionGeneration,
  });
  if (!authz.allowed) return { ok: false, errorCode: authz.code, message: authz.reason };
  const claim = pStore.getClaimForWorkSession(input.sessionId);
  if (!claim || claim.participantId !== authz.participant.participantId || claim.assignmentId !== input.assignmentId || claim.executionGeneration !== input.executionGeneration) {
    return { ok: false, errorCode: "stale_execution_generation", message: `Forbidden: participant ${authz.participant.participantId} does not hold active assignment ${input.assignmentId} at generation ${input.executionGeneration} for work session ${input.sessionId}.` };
  }
  const openContinuations = config.continuationManager
    .listForSession(input.sessionId)
    .filter((c) => ["pending", "claimed", "dispatched"].includes(c.status));
  if (openContinuations.length > 0) {
    const latestCont = openContinuations.sort((a, b) => b.reviewEpoch - a.reviewEpoch)[0]!;
    const effectiveContId = input.continuationId ?? claim.continuationId;
    const matchesAcknowledged = Boolean(
      claim.continuationId
      && claim.continuationAcknowledgedAt
      && claim.continuationId === latestCont.id
      && (!input.continuationId || input.continuationId === claim.continuationId),
    );
    if (!matchesAcknowledged) {
      return {
        ok: false,
        errorCode: "continuation_required",
        message: `continuation_required: Work session ${input.sessionId} has pending continuation ${latestCont.id} (supplied=${effectiveContId ?? "none"}). Call claim_participant_continuation and acknowledge_participant_continuation to advance executionGeneration before submitting Round 2.`,
        continuationId: latestCont.id,
      };
    }
  }
  return {
    ok: true,
    activeClaim: {
      participantId: authz.participant.participantId,
      assignmentId: input.assignmentId,
      executionGeneration: input.executionGeneration,
      continuationId: claim.continuationId,
    },
    producerClaim: {
      runId: claim.runId ?? `prun_${input.assignmentId}`,
      attemptNumber: input.executionGeneration,
      agentId: authz.participant.acpAgentId ?? authz.participant.participantId,
      ...(claim.dispatchAttemptId ? { dispatchIdempotencyKey: claim.dispatchAttemptId } : {}),
    },
  };
}

export function authorizeParticipantProvideFeedback(
  config: BridgeConfig,
  sessionId: string,
): { ok: true; participantReviewerId?: string } | ParticipantGuardError {
  return authorizeParticipantReviewTool(config, sessionId, "provide_review_feedback");
}

export function authorizeParticipantReviewTool(
  config: BridgeConfig,
  sessionId: string,
  toolName: "provide_review_feedback" | "claim_review_handoff" | "activate_review_thread",
): { ok: true; participantReviewerId?: string } | ParticipantGuardError {
  if (!config.connectionContext?.authenticatedParticipant || !config.db) {
    return { ok: true };
  }
  const authz = authorizeParticipantOperation({
    db: config.db,
    workspaces: config.workspaces,
    connectionContext: config.connectionContext,
    operation: "provide_feedback",
    toolName,
    workSessionId: sessionId,
  });
  if (!authz.allowed) {
    return { ok: false, errorCode: authz.code, message: authz.reason };
  }
  return { ok: true, participantReviewerId: authz.participant.participantId };
}
