/**
 * Deterministic authority reconciliation for cloud-supervisor decisions.
 *
 * Hard invariants:
 * 1. Deterministic `canApprove` remains ABOVE the model — cloud approval +
 *    deterministic denial can NEVER approve.
 * 2. Truncated review (`!inspectionComplete || inputTruncated`) can NEVER
 *    authorize automatic approval.
 * 3. Deterministic approval + semantic defect from the model -> correction.
 * 4. Cloud routing handoff may target ONLY an exact durable agent ID from the
 *    eligibleAgents list supplied in the input packet.
 */
import type { SupervisorDecision } from "../supervisor-evaluator.js";
import type { CloudSupervisorDecision, EligibleAcpAgent } from "./types.js";

export interface ReconcileCloudDecisionInput {
  cloudDecision: CloudSupervisorDecision;
  deterministicDecision: SupervisorDecision;
  deterministicApproval: { allowed: boolean; reasons: string[] };
  inspectionComplete: boolean;
  inputTruncated: boolean;
  /** P0-4: True when the exact canonical inputSha256 was durably delivered to the WebUI model. */
  inputDelivered?: boolean;
  eligibleAgents: EligibleAcpAgent[];
}

export interface ReconciledCloudDecision {
  decision: SupervisorDecision;
  reasons: string[];
  /** Preserved normalized routing only when valid against eligibleAgents. */
  validatedRouting?: CloudSupervisorDecision["routing"];
  /** Set when the model proposed an invalid/non-eligible handoff destination. */
  invalidRoutingReason?: string;
}

export function reconcileCloudDecision(input: ReconcileCloudDecisionInput): ReconciledCloudDecision {
  const {
    cloudDecision,
    deterministicDecision,
    deterministicApproval,
    inspectionComplete,
    inputTruncated,
    eligibleAgents,
  } = input;

  // Validate routing against exact eligible durable agent IDs.
  let validatedRouting = cloudDecision.routing;
  let invalidRoutingReason: string | undefined;
  if (cloudDecision.routing?.action === "handoff") {
    const targetId = cloudDecision.routing.targetAgentId;
    const matched = targetId ? eligibleAgents.find((agent) => agent.id === targetId) : undefined;
    if (!matched) {
      validatedRouting = undefined;
      invalidRoutingReason = `Cloud supervisor requested handoff to non-eligible agent "${targetId ?? "(missing)"}" — refusing silent substitution.`;
    }
  }

  // Case 1: Model explicitly escalates to human.
  if (cloudDecision.decision === "awaiting_human") {
    return {
      decision: "awaiting_human",
      reasons: cloudDecision.reasons.length ? cloudDecision.reasons : [cloudDecision.summary],
      validatedRouting,
      invalidRoutingReason,
    };
  }

  // Case 2: Model identifies a semantic defect (even if deterministic checks passed!).
  if (cloudDecision.decision === "correction_pending") {
    if (invalidRoutingReason) {
      return {
        decision: "awaiting_human",
        reasons: [invalidRoutingReason, ...cloudDecision.reasons],
        invalidRoutingReason,
      };
    }
    const reasons = cloudDecision.reasons.length
      ? cloudDecision.reasons
      : cloudDecision.findings.length
        ? cloudDecision.findings.map((f) => f.description)
        : [cloudDecision.summary];
    return {
      decision: "correction_pending",
      reasons,
      validatedRouting,
    };
  }

  // Case 3: Model recommends approval_pending.
  // 3a. Semantic contradiction double-check (defense in depth even if persisted before schema update).
  const hasBlockingFinding = cloudDecision.findings.some(
    (f) => f.disposition === "blocking" || f.disposition === "required_followup",
  );
  const hasUnresolvedUncertainty = cloudDecision.uncertainty.some(
    (u) => u.level === "uncertain" || u.level === "not_inspected",
  );
  if (
    hasBlockingFinding
    || hasUnresolvedUncertainty
    || (cloudDecision.requestedVerification?.length ?? 0) > 0
    || cloudDecision.routing?.action === "handoff"
    || Boolean(cloudDecision.workOrder)
  ) {
    return {
      decision: "awaiting_human",
      reasons: [
        "schema_semantic_violation: approval_pending cannot carry blocking findings, requestedVerification, handoff, workOrder, or unresolved uncertainty.",
        ...cloudDecision.reasons,
      ],
    };
  }

  // 3b. Truncated input fails closed: cannot authorize automatic approval.
  if (!inspectionComplete || inputTruncated) {
    return {
      decision: "awaiting_human",
      reasons: [
        "Truncated review cannot authorize automatic approval (inspectionComplete=false).",
        ...cloudDecision.reasons,
      ],
    };
  }

  // 3c. Canonical input delivery receipt required for automatic approval (P0-4).
  if (input.inputDelivered === false) {
    return {
      decision: "awaiting_human",
      reasons: [
        "Canonical supervisor input was not durably delivered before approval_pending (fail-closed).",
        ...cloudDecision.reasons,
      ],
    };
  }

  // 3b. Deterministic authority remains above the model: if canApprove is false,
  // NEVER approve! Route to correction if deterministic evaluation says
  // actionable, otherwise awaiting_human (e.g. outcome_verified / manual review).
  if (!deterministicApproval.allowed) {
    const nextDecision: SupervisorDecision = deterministicDecision === "correction_pending"
      ? "correction_pending"
      : "awaiting_human";
    return {
      decision: nextDecision,
      reasons: [
        "Cloud approval blocked by deterministic mission predicate.",
        ...deterministicApproval.reasons,
      ],
    };
  }

  // 3c. Both deterministic canApprove and full-inspection semantic review agree.
  return {
    decision: "approval_pending",
    reasons: [],
  };
}
