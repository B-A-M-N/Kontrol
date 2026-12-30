/**
 * Compact mission projection — the bounded, review-facing view of a mission.
 * Owned by the supervisor domain; bridge/shared re-exports it for transports.
 */
import type { MissionReviewPacket } from "../mission-ledger.js";

export function compactMissionPacket(packet: MissionReviewPacket): MissionReviewPacket {
  // Missing effective state is unresolved. A persisted criterion.status is
  // only a hint and must never hide a requirement from the current review.
  const criterionStates = packet.criterionStates ?? [];
  const effectiveStatus = new Map(criterionStates.map((state) => [state.criterionId, state.status]));
  const unresolvedCriteria = packet.criteria.filter((criterion) => effectiveStatus.get(criterion.id) !== "verified");
  const blockingFindings = packet.findings.filter((finding) =>
    finding.scope !== "out_of_scope" &&
    (finding.severity === "blocker" || finding.severity === "high") &&
    (["open", "claimed_resolved"].includes(finding.status) ||
      // A stale verified_resolved finding blocks approval for the current
      // submission and must remain visible until fresh resolution evidence.
      (finding.status === "verified_resolved" && !!finding.resolutionSubmissionId && finding.resolutionSubmissionId !== packet.currentSubmissionId)),
  );
  const latestEvidenceByCriterion = new Map<string, MissionReviewPacket["evidence"][number]>();
  for (const evidence of packet.evidence) {
    if (evidence.criterionId && !latestEvidenceByCriterion.has(evidence.criterionId)) {
      latestEvidenceByCriterion.set(evidence.criterionId, evidence);
    }
  }
  return {
    mission: packet.mission,
    criteria: unresolvedCriteria,
    criterionStates: criterionStates.filter((state) => unresolvedCriteria.some((criterion) => criterion.id === state.criterionId)),
    findings: blockingFindings,
    workOrders: packet.workOrders.slice(0, 1),
    evidence: [...latestEvidenceByCriterion.values()],
    completionReports: packet.completionReports.slice(0, 1),
    approval: packet.approval,
  };
}

/**
 * Redact supervisor-only instructions and internal review metadata when
 * projecting a mission summary to a non-reviewer owner-scoped client.
 */
export function redactSupervisorOnlyPacket(packet: unknown): unknown {
  if (!packet || typeof packet !== "object") return packet;
  const record = packet as Record<string, unknown>;
  const missionContainer = record.mission;
  if (!missionContainer || typeof missionContainer !== "object") return packet;
  const missionRecord = missionContainer as Record<string, unknown>;
  const innerMission = missionRecord.mission;
  if (!innerMission || typeof innerMission !== "object") return packet;
  const { supervisorInstructions: _redacted, ...safeMission } = innerMission as Record<string, unknown>;
  return {
    ...record,
    mission: {
      ...missionRecord,
      mission: safeMission,
    },
  };
}
