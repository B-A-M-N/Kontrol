/**
 * Typed blocking-gate model shared across policy, review, mission, audit,
 * capability, and UI layers so unrelated blockers are never conflated with
 * pending human policy approvals.
 */

export type BlockingGate =
  | { kind: "policy_approval"; approvalId: string; workspaceId: string }
  | { kind: "host_action_confirmation"; actionName: string }
  | { kind: "review_verdict"; submissionId: string; reviewEpoch: number }
  | { kind: "mission_predicate"; failedCriterionIds: string[] }
  | { kind: "audit_incomplete"; missingAreas: string[] }
  | { kind: "capability_unavailable"; missingCapabilities: string[] };

export interface FormattedBlockingGate {
  gate: BlockingGate;
  owner: string;
  identifier: string;
  actionableByUser: boolean;
  actionHint: string;
  summary: string;
}

export function formatBlockingGate(gate: BlockingGate): FormattedBlockingGate {
  switch (gate.kind) {
    case "policy_approval":
      return {
        gate,
        owner: "policy_engine",
        identifier: gate.approvalId,
        actionableByUser: true,
        actionHint: "open_approval_center",
        summary: `Policy approval pending — Approval ${gate.approvalId} in workspace ${gate.workspaceId}. Open approval center.`,
      };
    case "host_action_confirmation":
      return {
        gate,
        owner: "mcp_host",
        identifier: gate.actionName,
        actionableByUser: true,
        actionHint: `Confirm host action ${gate.actionName}`,
        summary: `Host confirmation pending — Confirm ${gate.actionName} in the host prompt if offered.`,
      };
    case "review_verdict":
      return {
        gate,
        owner: "review_workflow",
        identifier: `${gate.submissionId}@epoch:${gate.reviewEpoch}`,
        actionableByUser: true,
        actionHint: "provide_review_feedback",
        summary: `Work submission review pending — Submission ${gate.submissionId} (epoch ${gate.reviewEpoch}). Provide reviewer verdict.`,
      };
    case "mission_predicate":
      return {
        gate,
        owner: "mission_ledger",
        identifier: gate.failedCriterionIds.join(",") || "mission",
        actionableByUser: false,
        actionHint: "run_mission_verification",
        summary: `Mission predicate unmet (not a pending policy approval) — Failed criteria: ${gate.failedCriterionIds.join(", ") || "unspecified"}.`,
      };
    case "audit_incomplete":
      return {
        gate,
        owner: "audit_completeness",
        identifier: gate.missingAreas.join(",") || "audit",
        actionableByUser: false,
        actionHint: "update_audit_coverage",
        summary: `Audit incomplete — Missing areas or report requirements: ${gate.missingAreas.join(", ") || "unspecified"}.`,
      };
    case "capability_unavailable":
      return {
        gate,
        owner: "service_readiness",
        identifier: gate.missingCapabilities.join(",") || "capability",
        actionableByUser: false,
        actionHint: "restore_capability",
        summary: `Capability unavailable (no pending human approval) — Missing: ${gate.missingCapabilities.join(", ") || "unknown"}.`,
      };
  }
}
