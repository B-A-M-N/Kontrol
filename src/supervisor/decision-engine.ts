/**
 * Supervisor decision engine — evaluates a mission and projects its progress
 * vector. Deterministic mode wraps evaluateSupervisorMission() unchanged.
 * WebUI-guarded supervision is owned by ./webui-coordinator.ts.
 */
import { createHash } from "node:crypto";
import { evaluateSupervisorMission } from "../supervisor-evaluator.js";
import { normalizeWorkspaceSnapshotIdentity } from "../review-checkpoints.js";
import type { MissionLedger } from "../mission-ledger.js";
import type { WorkSessionManager } from "../work-sessions.js";
import type { SupervisorProgressSnapshot, SupervisorRuns } from "../supervisor-runs.js";
import type { SupervisorEvaluation } from "./types.js";

export interface SupervisorDecisionEngine {
  evaluate(workSessionId: string): Promise<SupervisorEvaluation>;
  getProgressSnapshot(workSessionId: string, evaluation: { failureSetSha256?: string }): SupervisorProgressSnapshot;
}

export interface DeterministicDecisionEngineDeps {
  missionLedger: MissionLedger;
  workSessions: WorkSessionManager;
  supervisorRuns: SupervisorRuns;
}

export function submissionSnapshotFields(submission?: { snapshotKind?: "git" | "filesystem"; snapshotRef?: string; snapshotCommit?: string }) {
  const identity = submission ? normalizeWorkspaceSnapshotIdentity(submission) : undefined;
  return identity
    ? { snapshotKind: identity.kind, snapshotRef: identity.ref, snapshotCommit: identity.ref }
    : {};
}

export function createDeterministicDecisionEngine(deps: DeterministicDecisionEngineDeps): SupervisorDecisionEngine {
  const { missionLedger, workSessions, supervisorRuns } = deps;
  return {
    async evaluate(workSessionId) {
      const run = supervisorRuns.getByWorkSession(workSessionId);
      const latest = workSessions.get(workSessionId)?.latestSubmission;
      return evaluateSupervisorMission(missionLedger, workSessionId, {
        submissionId: latest?.id,
        ...submissionSnapshotFields(latest),
        cycleNumber: run?.cycleNumber ?? 0,
        emergencyCycleCeiling: run?.maxCycles,
      });
    },

    getProgressSnapshot(workSessionId, evaluation) {
      const latest = workSessions.get(workSessionId)?.latestSubmission;
      const packet = missionLedger.getPacket(
        workSessionId,
        latest?.id ? { submissionId: latest.id, ...submissionSnapshotFields(latest), reviewEpoch: latest.reviewEpoch } : undefined,
      );
      const currentEvidence = packet.evidence.filter((entry) => !latest?.id || entry.submissionId === latest.id);
      const failedEvidence = currentEvidence.filter((entry) => entry.status === "failed");
      const effectiveStatus = new Map(packet.criterionStates.map((criterion) => [criterion.criterionId, criterion.status]));
      const failureSet = failedEvidence.map((entry) => {
        const details = typeof entry.details === "object" && entry.details ? entry.details as Record<string, unknown> : {};
        return { command: entry.command, failureSetSha256: details.failureSetSha256, outputSha256: details.outputSha256, status: entry.status };
      });
      const summary = latest?.summaryJson ? (() => { try { return JSON.parse(latest.summaryJson) as { files?: number }; } catch { return {}; } })() : {};
      return {
        blockingFindingCount: packet.findings.filter((finding) => finding.scope !== "out_of_scope" && ["blocker", "high"].includes(finding.severity) && !["verified_resolved", "waived"].includes(finding.status)).length,
        failedCriterionCount: packet.criteria.filter((criterion) => criterion.priority === "required" && effectiveStatus.get(criterion.id) === "failed").length,
        passedCriterionCount: packet.criterionStates.filter((criterion) => criterion.status === "verified").length,
        failingVerificationCount: failedEvidence.length,
        verificationFailureFingerprint: failureSet.length ? createHash("sha256").update(JSON.stringify(failureSet)).digest("hex") : evaluation.failureSetSha256,
        changedRelevantFiles: typeof summary.files === "number" ? summary.files : 0,
        unresolvedRequiredActions: packet.workOrders[0]?.requiredActions.length ?? 0,
        submissionId: latest?.id ?? "",
        reviewEpoch: latest?.reviewEpoch ?? 0,
      };
    },
  };
}
