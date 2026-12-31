/** Immutable context-transfer packet for an ACP or MCP-origin work-session handoff. */
import { createHash } from "node:crypto";
import type { MissionLedger } from "../mission-ledger.js";
import type { WorkSession, WorkSessionManager } from "../work-sessions.js";
import type { PersistentAcpRun } from "../acp-registry.js";

export interface BuildContextTransferInput {
  transferId: string;
  sessionId: string;
  sessionTitle?: string;
  run?: PersistentAcpRun;
  session?: Pick<WorkSession, "taskContract" | "title" | "reviewEpoch">;
  remainingRounds?: number;
  allowedTools?: string[];
  workSessions: Pick<WorkSessionManager, "getLatestSubmission" | "getLatestFeedback">;
  missionLedger?: Pick<MissionLedger, "getPacket">;
  reason?: string;
  now?: () => Date;
}

export function buildContextTransferPacket(input: BuildContextTransferInput) {
  const { run, sessionId } = input;
  const latestSubmission = input.workSessions.getLatestSubmission(sessionId);
  const latestFeedback = input.workSessions.getLatestFeedback(sessionId);
  const mission = input.missionLedger?.getPacket(sessionId);
  const criteriaById = new Map((mission?.criterionStates ?? []).map((state) => [state.criterionId, state]));
  const unresolvedRequirements = (mission?.criteria ?? [])
    .filter((criterion) => (criteriaById.get(criterion.id)?.status ?? "pending") !== "verified")
    .map((criterion) => ({
      id: criterion.id,
      description: criterion.description,
      status: criteriaById.get(criterion.id)?.status ?? "pending",
      priority: criterion.priority,
    }));
  const originalTask = run?.inputTask
    ?? run?.inputPreview
    ?? input.session?.taskContract?.originalTask
    ?? input.sessionTitle
    ?? input.session?.title
    ?? "Continue the existing work session.";
  const packet = {
    version: 1,
    transferId: input.transferId,
    workSessionId: sessionId,
    task: originalTask,
    taskSha256: run?.inputTaskSha256 ?? createHash("sha256").update(originalTask).digest("hex"),
    taskComplete: run ? run.inputTask !== undefined : Boolean(input.session?.taskContract?.originalTask),
    priorWork: {
      ...(run ? {
        latestRunId: run.runId,
        latestRunOutput: run.outputPreview,
        latestRunOutputTruncated: (run.outputPreview?.length ?? 0) >= 2000,
      } : {}),
      latestSubmission: latestSubmission ? {
        submissionId: latestSubmission.id,
        message: latestSubmission.message,
        reviewEpoch: latestSubmission.reviewEpoch,
        files: latestSubmission.files,
        diffSha256: latestSubmission.diffSha256,
      } : undefined,
    },
    checkpoint: latestSubmission ? {
      submissionId: latestSubmission.id,
      snapshotKind: latestSubmission.snapshotKind,
      snapshotRef: latestSubmission.snapshotRef,
      reviewEpoch: latestSubmission.reviewEpoch,
    } : undefined,
    latestReviewerFeedback: latestFeedback ? {
      feedbackId: latestFeedback.id,
      submissionId: latestFeedback.submissionId,
      verdict: latestFeedback.verdict,
      comments: latestFeedback.comments,
      requiredActions: latestFeedback.requiredActionsJson ? JSON.parse(latestFeedback.requiredActionsJson) : undefined,
      allowedNextActions: latestFeedback.allowedNextActionsJson ? JSON.parse(latestFeedback.allowedNextActionsJson) : undefined,
      reviewerId: latestFeedback.reviewerId,
      createdAt: latestFeedback.createdAt,
    } : undefined,
    unresolvedRequirements,
    ...(input.remainingRounds !== undefined ? { remainingRounds: input.remainingRounds } : {}),
    ...(input.allowedTools ? { allowedTools: input.allowedTools } : {}),
    reason: input.reason,
    createdAt: (input.now?.() ?? new Date()).toISOString(),
  };
  const sha256 = createHash("sha256").update(JSON.stringify(packet)).digest("hex");
  return { packet, sha256 };
}
