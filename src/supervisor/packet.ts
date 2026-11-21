/**
 * Supervisor packet builder — owns the bounded mission review packet projection.
 *
 * Extracted from src/bridge/context.ts supervisorPacket().
 * Authority: project the durable mission, submission, supervisor run, and
 * tool activity into a bounded, reviewer-scoped packet. The MCP inspection
 * tool and the cloud supervisor consume projections from this builder without
 * depending on bridge internals.
 */
import { createHash } from "node:crypto";
import { compactMissionPacket } from "./mission-projection.js";
import type { WorkSession, WorkSessionManager } from "../work-sessions.js";
import type { MissionLedger } from "../mission-ledger.js";
import type { SupervisorRuns } from "../supervisor-runs.js";
import type { SupervisorModelDecisionStore } from "../supervisor-model/decision-store.js";
import type { SupervisorModelDecisionProjection } from "../supervisor-model/types.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import type { ReviewCheckpointManager } from "../review-checkpoints.js";

export interface PacketBuilderDeps {
  workSessions: WorkSessionManager;
  missionLedger?: MissionLedger;
  supervisorRuns?: SupervisorRuns;
  modelDecisions?: SupervisorModelDecisionStore;
  workspaces: WorkspaceRegistry;
  reviewCheckpoints: ReviewCheckpointManager;
}

export interface SupervisorPacketDetail {
  session: WorkSession | undefined;
  supervisor: unknown;
  modelDecision?: SupervisorModelDecisionProjection;
  mission: unknown;
  submission: {
    id: string;
    number: number;
    snapshotKind?: string;
    snapshotRef?: string;
    snapshotCommit?: string;
    diffSha256?: string;
    reviewEpoch?: number;
    message?: string;
  } | undefined;
  incrementalDiff: {
    diffSha256?: string;
    summary: unknown;
  } | undefined;
  cumulativeDiff: unknown;
  toolActivitySummary: Array<{
    tool: string;
    path?: string;
    success: boolean;
    outputSummary?: string;
    createdAt: string;
  }>;
}

export class PacketBuilder {
  private deps: PacketBuilderDeps;

  constructor(deps: PacketBuilderDeps) {
    this.deps = deps;
  }

  /**
   * Build the bounded supervisor packet for a work session.
   * detail: "summary" (default) | "current" (adds recent tool activity) | "full" (complete history + cumulative diff).
   */
  async build(
    workSessionId: string,
    detail: "summary" | "current" | "full" = "summary"
  ): Promise<SupervisorPacketDetail> {
    const { workSessions, missionLedger, supervisorRuns, modelDecisions, workspaces, reviewCheckpoints } = this.deps;
    const session = workSessions.get(workSessionId);
    const submissions = workSessions.getSubmissions(workSessionId);
    const latestSubmission = submissions[submissions.length - 1];
    const toolActivity =
      detail === "full"
        ? workSessions.getToolEvents(workSessionId, 100)
        : detail === "current"
          ? workSessions.getToolEvents(workSessionId, 20)
          : [];
    const missionPacket = missionLedger?.getPacket(workSessionId);
    let cumulativeDiff: unknown = latestSubmission
      ? {
          deferred: detail !== "full",
          knownSnapshotKind: latestSubmission.snapshotKind,
          knownSnapshotRef: latestSubmission.snapshotRef,
          knownSnapshotCommit: latestSubmission.snapshotCommit,
          knownDiffSha256: latestSubmission.diffSha256,
        }
      : undefined;
    try {
      if (session && detail === "full") {
        const workspace = workspaces.getWorkspace(session.workspaceSessionId);
        const mission = missionLedger?.getMissionByWorkSession(workSessionId);
        const cumulative =
          mission?.baselineRef && typeof reviewCheckpoints.reviewChangesAgainstSnapshot === "function"
            ? await reviewCheckpoints.reviewChangesAgainstSnapshot({
                workspaceId: session.workspaceSessionId,
                root: workspace.root,
                baseline: { kind: mission.baselineKind ?? "git", ref: mission.baselineRef, createdAt: mission.createdAt },
              })
            : await reviewCheckpoints.reviewChanges({
                workspaceId: session.workspaceSessionId,
                root: workspace.root,
                since: "workspace_open",
                markReviewed: false,
              });
        cumulativeDiff = {
          summary: cumulative.summary,
          files: cumulative.files,
          diffSha256: createHash("sha256").update(cumulative.patch).digest("hex"),
          snapshotKind: cumulative.snapshotKind,
          snapshotRef: cumulative.snapshotRef,
          snapshotCommit: cumulative.snapshotCommit,
        };
      }
    } catch (error) {
      cumulativeDiff = { error: error instanceof Error ? error.message : String(error) };
    }
    return {
      session,
      supervisor: supervisorRuns?.getByWorkSession(workSessionId),
      modelDecision: modelDecisions?.projectLatestForWorkSession(workSessionId),
      mission: missionPacket
        ? detail === "full"
          ? missionPacket
          : compactMissionPacket(missionPacket)
        : undefined,
      submission: latestSubmission
        ? {
            id: latestSubmission.id,
            number: latestSubmission.submissionNumber,
            snapshotKind: latestSubmission.snapshotKind,
            snapshotRef: latestSubmission.snapshotRef,
            snapshotCommit: latestSubmission.snapshotCommit,
            diffSha256: latestSubmission.diffSha256,
            reviewEpoch: latestSubmission.reviewEpoch,
            message: latestSubmission.message,
          }
        : undefined,
      incrementalDiff: latestSubmission
        ? {
            diffSha256: latestSubmission.diffSha256,
            summary: latestSubmission.summaryJson ? JSON.parse(latestSubmission.summaryJson) : undefined,
          }
        : undefined,
      cumulativeDiff,
      toolActivitySummary: toolActivity.map((e) => ({
        tool: e.tool,
        path: e.path,
        success: e.success,
        outputSummary: e.outputSummary,
        createdAt: e.createdAt,
      })),
    };
  }
}

export function createPacketBuilder(deps: PacketBuilderDeps): PacketBuilder {
  return new PacketBuilder(deps);
}