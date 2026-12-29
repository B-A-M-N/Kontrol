import type { MissionLedger } from "../mission-ledger.js";
import type { SupervisorRuns } from "../supervisor-runs.js";
import type { WorkspaceSnapshotKind } from "../review-checkpoints.js";
import type { BeginMissionInput } from "./types.js";

export type MissionBaseline = { baselineKind: WorkspaceSnapshotKind; baselineRef: string; baselineCommit: string };

export function createLeasedMissionState(
  input: BeginMissionInput & { workSessionId: string; baseline: MissionBaseline; fallbackWorkOrder: string },
  stores: { missionLedger: MissionLedger; supervisorRuns?: SupervisorRuns },
  captured: {
    mission?: (mission: ReturnType<MissionLedger["createMission"]>) => void;
    supervisor?: (supervisor: ReturnType<SupervisorRuns["create"]>) => void;
  },
): void {
  const mission = stores.missionLedger.createMission({
    workSessionId: input.workSessionId,
    workspaceSessionId: input.workspaceSessionId,
    objective: input.objective,
    desiredOutcome: input.desiredOutcome,
    constraints: input.constraints,
    nonGoals: input.nonGoals,
    acceptanceCriteria: input.acceptanceCriteria,
    supervisorInstructions: input.supervisorInstructions,
    maxCorrectionRounds: input.maxCorrectionRounds,
    finalVerification: input.finalVerification,
    reviewCoverage: input.reviewCoverage,
    completionClaim: input.completionClaim,
    outcomeEvidence: input.outcomeEvidence,
    outcomeExpectedBehavior: input.outcomeExpectedBehavior,
    ...input.baseline,
  });
  captured.mission?.(mission);
  // Correction ceilings are independent of the supervisor emergency guard.
  const supervisor = stores.supervisorRuns?.create({
    missionId: mission.id, workSessionId: input.workSessionId, workspaceSessionId: input.workspaceSessionId,
    autonomyMode: input.autonomyMode, approvalMode: input.approvalMode, decisionMode: input.decisionMode,
    maxWallTimeMs: input.maxWallTimeMinutes ? input.maxWallTimeMinutes * 60_000 : undefined,
  });
  if (supervisor) captured.supervisor?.(supervisor);
  stores.missionLedger.createWorkOrder(mission.id, input.workSessionId,
    input.workOrder ?? { objectiveForThisTurn: input.fallbackWorkOrder });
}
