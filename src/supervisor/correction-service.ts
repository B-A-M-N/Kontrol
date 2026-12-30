/**
 * Supervisor correction service — owns automatic correction work-order
 * construction, semantic finding persistence, idempotent cloud-directed ACP
 * rerouting, and dispatch when verification or cloud evaluation requires
 * correction.
 */
import type { MissionLedger } from "../mission-ledger.js";
import type { WorkSessionManager } from "../work-sessions.js";
import type { ReviewWorkflowService } from "../review-workflow.js";
import type { EventStore } from "../event-log.js";
import type { ReviewRouteStore } from "../review-handoff/route-store.js";
import type { WorkSessionHandoffService } from "../work-session-handoff/service.js";
import type { SupervisorSemanticPlan } from "./types.js";

export interface CorrectionServiceDeps {
  missionLedger: MissionLedger;
  workSessions: WorkSessionManager;
  reviewWorkflow: ReviewWorkflowService;
  eventStore: EventStore;
  reviewRoutes?: ReviewRouteStore;
  handoffService?: WorkSessionHandoffService;
}

export interface CorrectionRequest {
  workSessionId: string;
  reasons: string[];
  semanticPlan?: SupervisorSemanticPlan;
}

export class CorrectionService {
  private deps: CorrectionServiceDeps;

  constructor(deps: CorrectionServiceDeps) {
    this.deps = deps;
  }

  /**
   * Build and dispatch an automatic correction.
   * Enforces server-side ceilings (review-round budget, maxCorrectionRounds,
   * user-locked mission fields) and executes idempotent ACP handoff BEFORE
   * issuing changes_requested so the continuation dispatcher sees the new target.
   */
  async applyCorrection(request: CorrectionRequest): Promise<void> {
    const { workSessionId, reasons, semanticPlan } = request;
    const { missionLedger, workSessions, reviewWorkflow, eventStore, reviewRoutes, handoffService } = this.deps;

    const mission = missionLedger.getMissionByWorkSession(workSessionId);
    const session = workSessions.get(workSessionId);
    const latest = session?.latestSubmission;
    if (!mission || !latest?.id || !session) {
      throw new Error("Cannot create a correction without a current mission submission.");
    }

    // Review-round budget is a hard ceiling on automatic corrections.
    // supervisor_transport routes use mission maxCorrectionRounds, not route maxReviewRounds.
    if (reviewRoutes) {
      const route = reviewRoutes.getRouteBySession(workSessionId);
      if (route && route.purpose !== "supervisor_transport" && (route.status !== "active" || route.completedReviewRounds >= route.maxReviewRounds)) {
        const reason = route.status !== "active"
          ? `Review loop is ${route.status}; automatic corrections are stopped.`
          : `Review round budget exhausted (${route.completedReviewRounds}/${route.maxReviewRounds}); extend via configure_review_loop.`;
        eventStore.appendEvent({
          type: "review.loop.correction_blocked",
          sessionId: workSessionId,
          payload: {
            routeId: route.id,
            status: route.status,
            completedReviewRounds: route.completedReviewRounds,
            maxReviewRounds: route.maxReviewRounds,
          },
        });
        throw new Error(`Automatic correction blocked: ${reason}`);
      }
    }

    // Persist semantic cloud findings into the mission ledger, deduplicating
    // against already-open findings with identical normalized description+category.
    const existingPacket = missionLedger.getPacket(workSessionId);
    let createdFindingIds: string[] = [];
    if (semanticPlan?.findings?.length) {
      const existingSignatures = new Set(
        existingPacket.findings
          .filter((f) => !["verified_resolved", "waived"].includes(f.status))
          .map((f) => `${f.category}:${f.description.replace(/\s+/g, " ").trim().toLowerCase()}`),
      );
      const freshFindings = semanticPlan.findings.filter((f) => {
        const sig = `${f.category}:${f.description.replace(/\s+/g, " ").trim().toLowerCase()}`;
        if (existingSignatures.has(sig)) return false;
        existingSignatures.add(sig);
        return true;
      });
      if (freshFindings.length > 0) {
        const created = missionLedger.addFindings(
          mission.id,
          freshFindings.map((f) => ({
            introducedInSubmissionId: latest.id,
            scope: "in_scope" as const,
            severity: f.severity,
            category: f.category,
            disposition: f.disposition,
            description: f.description,
            evidence: f.evidence,
            requiredAction: f.requiredAction,
            requiredVerification: f.requiredVerification,
            status: "open" as const,
          })),
        );
        createdFindingIds = created.map((f) => f.id);
      }
    }

    // Cloud-directed ACP rerouting: validate target is still healthy/registered
    // and persist ONE idempotent handoff BEFORE issuing changes_requested so
    // the continuation dispatcher sees the destination. Never silently substitute.
    let handoffPreferredAgent: string | undefined;
    if (semanticPlan?.routing?.action === "handoff" && semanticPlan.routing.targetAgentId) {
      if (!handoffService) {
        throw new Error("Cloud supervisor requested ACP handoff, but WorkSessionHandoffService is unavailable.");
      }
      const handoffResult = await handoffService.requestHandoff({
        sessionId: workSessionId,
        toAgentId: semanticPlan.routing.targetAgentId,
        reason: semanticPlan.routing.reason,
        idempotencyKey: `supervisor-decision:${semanticPlan.decisionId}`,
      });
      if (!handoffResult.ok) {
        throw new Error(`Cloud-directed ACP handoff failed closed (${handoffResult.code}): ${handoffResult.message}`);
      }
      handoffPreferredAgent = handoffResult.toAgent;
    }

    const packet = missionLedger.getPacket(workSessionId);
    const effectiveStatus = new Map(packet.criterionStates.map((criterion) => [criterion.criterionId, criterion.status]));
    const failedCriteria = packet.criteria.filter(
      (criterion) => criterion.priority === "required" && effectiveStatus.get(criterion.id) !== "verified",
    );
    const openFindings = packet.findings.filter(
      (finding) =>
        finding.scope !== "out_of_scope" &&
        ["blocker", "high"].includes(finding.severity) &&
        !["verified_resolved", "waived"].includes(finding.status),
    );

    const lockedFieldProhibitions = mission.userLockedFields.map(
      (field) => `Do not alter user-locked mission field: ${field}`,
    );
    const nonGoalProhibitions = mission.nonGoals.map(
      (nonGoal) => `Respect mission non-goal: ${nonGoal}`,
    );

    const cloudOrder = semanticPlan?.workOrder;
    const workOrder = missionLedger.createWorkOrder(mission.id, workSessionId, {
      objectiveForThisTurn: cloudOrder?.objectiveForThisTurn
        ?? "Resolve the current failed mission verification and resubmit the exact workspace snapshot for review.",
      acceptanceCriterionIds: cloudOrder?.acceptanceCriterionIds?.length
        ? cloudOrder.acceptanceCriterionIds
        : failedCriteria.map((criterion) => criterion.id),
      requiredFindingIds: [
        ...new Set([
          ...(cloudOrder?.requiredFindingIds ?? []),
          ...createdFindingIds,
          ...openFindings.map((finding) => finding.id),
        ]),
      ],
      requiredActions: cloudOrder?.requiredActions?.length ? cloudOrder.requiredActions : reasons,
      prohibitedActions: [
        ...new Set([
          ...(cloudOrder?.prohibitedActions ?? []),
          ...lockedFieldProhibitions,
          ...nonGoalProhibitions,
        ]),
      ],
      requiredVerification: [
        ...new Set([
          ...(cloudOrder?.requiredVerification ?? []),
          ...(semanticPlan?.requestedVerification ?? []),
          ...failedCriteria.map((criterion) => criterion.verificationCommand).filter((v): v is string => Boolean(v)),
        ]),
      ],
      expectedDeliverables: cloudOrder?.expectedDeliverables?.length
        ? cloudOrder.expectedDeliverables
        : ["A corrected submission with verification-ready workspace state."],
      contextReferences: cloudOrder?.contextReferences,
      preferredAgent: handoffPreferredAgent,
    });

    const comments = semanticPlan?.summary
      ? `Cloud supervisor requested correction: ${semanticPlan.summary}\n${reasons.join("\n")}`
      : `Automatic verification requires correction:\n${reasons.join("\n")}`;

    await reviewWorkflow.provideFeedback({
      sessionId: workSessionId,
      submissionId: latest.id,
      diffSha256: latest.diffSha256,
      reviewEpoch: latest.reviewEpoch,
      verdict: "changes_requested",
      comments,
      requiredActions: workOrder.requiredActions,
      invocationOrigin: "internal_supervisor",
      actorKind: "internal_supervisor",
      reviewerId: `supervisor:${workSessionId}`,
    });
  }
}

export function createCorrectionService(deps: CorrectionServiceDeps): CorrectionService {
  return new CorrectionService(deps);
}
