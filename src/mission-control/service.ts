/**
 * MissionControlService — the behavior behind the supervised-mission tools.
 *
 * bridge/mission-tools.ts is the transport/authorization adapter; this module
 * owns begin / verify / continue / approve / inspect. It depends on narrow
 * ports, never on BridgeConfig or MCP connection state.
 */
import type { AgentRegistryManager } from "../acp-registry.js";
import type { EventStore } from "../event-log.js";
import type { MissionLedger, MissionEvidenceInput } from "../mission-ledger.js";
import { verifyMissionSubmission } from "../mission-verifier.js";
import type { ReviewCheckpointManager, WorkspaceSnapshotKind } from "../review-checkpoints.js";
import { normalizeWorkspaceSnapshotIdentity } from "../review-checkpoints.js";
import type { ReviewWorkflowService } from "../review-workflow.js";
import type { SupervisorRuns } from "../supervisor-runs.js";
import type { WorkSessionManager } from "../work-sessions.js";
import type { WorkspaceRegistry } from "../workspaces.js";
import type {
  ApproveMissionInput, ApproveMissionResult, BeginMissionInput, BeginMissionResult,
  ContinueMissionInput, ContinueMissionResult, InspectMissionResult, MissionCaller,
  ReviewerEvidenceInput, VerifyMissionInput, VerifyMissionResult,
} from "./types.js";

type SnapshotLike = { snapshotKind?: WorkspaceSnapshotKind; snapshotRef?: string; snapshotCommit?: string };

function snapshotFields(input: SnapshotLike) {
  const identity = normalizeWorkspaceSnapshotIdentity(input);
  return identity ? { snapshotKind: identity.kind, snapshotRef: identity.ref, snapshotCommit: identity.ref } : {};
}

function evidenceSnapshotFields(entry: SnapshotLike, latest: SnapshotLike) {
  const identity = normalizeWorkspaceSnapshotIdentity(entry) ?? normalizeWorkspaceSnapshotIdentity(latest);
  return identity ? { snapshotKind: identity.kind, snapshotRef: identity.ref, snapshotCommit: identity.ref } : {};
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Narrow ports for behavior that still lives in bridge-level helpers. */
export interface MissionControlPorts {
  /** Preflight a healthy dispatchable agent; undefined when none is available. */
  selectAgent(agentName: string | undefined): Promise<{ name: string } | undefined>;
  captureBaseline(workspaceSessionId: string): Promise<{ baselineKind: WorkspaceSnapshotKind; baselineRef: string; baselineCommit: string }>;
  /** Returns a transport-shaped failure when the checkout lease is unavailable. */
  acquireCheckoutLease(workspaceSessionId: string, workSessionId: string): Promise<unknown | undefined>;
  renderMissionPrompt(workSessionId: string, objective: string): string;
  dispatchWorker(input: {
    task: string; workspaceSessionId: string; workSessionId: string; agentName: string; appendSessionInstructions: boolean;
  }): Promise<{ status: string; runId: string; error?: string }>;
  buildPacket(workSessionId: string, detail?: "summary" | "current" | "full"): Promise<unknown>;
  /** Server verification configuration; absent means fail closed. */
  verificationOptions(): Record<string, unknown> | undefined;
  /**
   * P0.1: Automatic WebUI supervision bootstrap for `webui_guarded` missions.
   * Preflights browser profile + WebUI Project binding BEFORE worker dispatch
   * and attaches native_cdp route + automated `webui-reviewer` thread.
   */
  webuiReviewBootstrap?: import("../webui-projects/types.js").WebUiReviewBootstrap;
  /** Resolve the configured return-path settlement mode for a WebUI supervisor route. */
  resolveWebUiSettlementMode?: (provider: string) => "reviewer_only" | "delivery_scoped_client";
}

export interface MissionControlDeps {
  workSessions: WorkSessionManager;
  missionLedger?: MissionLedger;
  supervisorRuns?: SupervisorRuns;
  defaultDecisionMode?: import("../supervisor-runs.js").SupervisorDecisionMode;
  agentRegistry?: Pick<AgentRegistryManager, "listAlive">;
  eventStore: Pick<EventStore, "appendEvent">;
  workspaces: WorkspaceRegistry;
  reviewCheckpoints: ReviewCheckpointManager;
  reviewWorkflow: Pick<ReviewWorkflowService, "provideFeedback">;
  ports: MissionControlPorts;
}

export interface MissionControlService {
  begin(input: BeginMissionInput, caller: MissionCaller): Promise<BeginMissionResult>;
  verify(input: VerifyMissionInput): Promise<VerifyMissionResult>;
  continue(input: ContinueMissionInput): Promise<ContinueMissionResult>;
  approve(input: ApproveMissionInput): Promise<ApproveMissionResult>;
  inspect(workSessionId: string, detail?: "summary" | "current" | "full"): Promise<InspectMissionResult>;
}

export function createMissionControlService(deps: MissionControlDeps): MissionControlService {
  const { workSessions, missionLedger, supervisorRuns, eventStore, ports } = deps;

  function tryResolveClaimedFindings(workSessionId: string, missionId: string, latest: { id: string; reviewEpoch?: number } & SnapshotLike): string[] {
    if (!missionLedger) return [];
    const errors: string[] = [];
    for (const finding of missionLedger.getPacket(workSessionId).findings.filter((item) => item.status === "claimed_resolved")) {
      try {
        missionLedger.resolveFinding(missionId, finding.id, { submissionId: latest.id, reviewEpoch: latest.reviewEpoch, ...snapshotFields(latest) });
      } catch (error) {
        errors.push(`${finding.id}: ${errorText(error)}`);
      }
    }
    return errors;
  }

  /** Reviewer evidence is bound to the exact current submission/epoch/snapshot. */
  function bindEvidence(entries: ReviewerEvidenceInput[], latest: { id: string; reviewEpoch?: number } & SnapshotLike): MissionEvidenceInput[] {
    return entries.map((entry) => ({
      ...entry,
      submissionId: entry.submissionId ?? latest.id,
      reviewEpoch: entry.reviewEpoch ?? latest.reviewEpoch,
      ...evidenceSnapshotFields(entry, latest),
    })) as MissionEvidenceInput[];
  }

  return {
    async begin(input, caller) {
      if (!missionLedger) return { kind: "error", message: "Mission ledger unavailable." };
      const requiredCount = (input.acceptanceCriteria ?? []).filter((c) => (c.priority ?? "required") === "required").length;
      if (requiredCount === 0) return { kind: "error", message: "Supervised missions require at least one required acceptance criterion." };
      const preflight = await ports.selectAgent(input.agentName);
      if (!preflight) {
        return {
          kind: "error",
          message: `No healthy dispatchable ACP agent${input.agentName ? ` named ${input.agentName}` : ""}; no mission, work session, or workspace lease was created. Continue in the direct workspace or retry after a healthy agent is available.`,
        };
      }
      const effectiveDecisionMode = input.decisionMode ?? deps.defaultDecisionMode ?? "deterministic";
      let webuiPlan: import("../webui-projects/types.js").WebUiReviewBootstrapPlan | undefined;
      if (effectiveDecisionMode === "webui_guarded") {
        if (!ports.webuiReviewBootstrap) {
          return {
            kind: "error",
            message: "webui_setup_required (bootstrap_unavailable): WebUI review bootstrap is unavailable; refusing to dispatch worker without supervisor transport.",
          };
        }
        const requestedSettlementMode =
          input.webuiSettlementMode
          ?? ports.resolveWebUiSettlementMode?.(input.webuiProvider ?? "chatgpt");
        const webuiCheck = await ports.webuiReviewBootstrap.preflight({
          workspaceSessionId: input.workspaceSessionId,
          operatorPrincipalId: caller.principalId ?? "",
          ownerContextId: caller.ownerContextId ?? caller.principalId,
          provider: input.webuiProvider,
          purpose: "supervisor_transport",
          ...(requestedSettlementMode ? { settlementMode: requestedSettlementMode } : {}),
          conversationMode: input.webuiConversationMode,
          pinnedTargetId: input.pinnedTargetId,
        });
        if (!webuiCheck.ok) {
          return {
            kind: "error",
            message: `webui_setup_required (${webuiCheck.code}): ${webuiCheck.message}`,
          };
        }
        webuiPlan = webuiCheck.plan;
      }
      let baseline: Awaited<ReturnType<MissionControlPorts["captureBaseline"]>>;
      try {
        baseline = await ports.captureBaseline(input.workspaceSessionId);
      } catch (error) {
        return { kind: "error", message: `Cannot begin supervised work without a durable workspace baseline: ${errorText(error)}` };
      }
      const created = workSessions.create({
        workspaceSessionId: input.workspaceSessionId,
        submittedBy: caller.principalId ?? "reviewer",
        title: input.objective.slice(0, 80),
        completionPolicy: "reviewer_approval_required",
        workflowMode: input.workflowMode ?? "kontrol_enforced",
        ownerContextId: caller.ownerContextId ?? caller.principalId,
        principalId: caller.principalId,
      });
      const leaseError = await ports.acquireCheckoutLease(input.workspaceSessionId, created.id);
      if (leaseError) {
        workSessions.updateStatus(created.id, "cancelled");
        return { kind: "lease_failed", response: leaseError };
      }
      let mission: ReturnType<MissionLedger["createMission"]> | undefined;
      let supervisorRun: ReturnType<SupervisorRuns["create"]> | undefined;
      try {
        mission = missionLedger.createMission({
          workSessionId: created.id,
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
          ...baseline,
        });
        // Correction rounds are an evidence/convergence policy and are deliberately
        // not copied into the supervisor's emergency cycle guard.
        supervisorRun = supervisorRuns?.create({
          missionId: mission.id, workSessionId: created.id, workspaceSessionId: input.workspaceSessionId,
          autonomyMode: input.autonomyMode, approvalMode: input.approvalMode,
          decisionMode: input.decisionMode ?? deps.defaultDecisionMode,
          maxWallTimeMs: input.maxWallTimeMinutes ? input.maxWallTimeMinutes * 60_000 : undefined,
        });
        missionLedger.createWorkOrder(mission.id, created.id, input.workOrder ?? { objectiveForThisTurn: input.objective });
        if (effectiveDecisionMode === "webui_guarded" && ports.webuiReviewBootstrap && webuiPlan !== undefined) {
          try {
            const resolvedSettlementMode =
              webuiPlan.settlementMode
              ?? input.webuiSettlementMode
              ?? ports.resolveWebUiSettlementMode?.(webuiPlan.provider)
              ?? "reviewer_only";
            await ports.webuiReviewBootstrap.attachToWorkSession(created.id, webuiPlan, {
              purpose: "supervisor_transport",
              settlementMode: resolvedSettlementMode,
            });
          } catch (bootstrapError) {
            const msg = errorText(bootstrapError);
            eventStore.appendEvent({
              type: "supervisor.webui_bootstrap.failed",
              sessionId: created.id,
              payload: { phase: "webui_bootstrap", reason: msg },
            });
            throw new Error(`webui_bootstrap: ${msg}`);
          }
        }
        const dispatch = await ports.dispatchWorker({
          task: ports.renderMissionPrompt(created.id, input.objective),
          workspaceSessionId: input.workspaceSessionId,
          workSessionId: created.id,
          agentName: preflight.name,
          appendSessionInstructions: true,
        });
        if (dispatch.status === "failed") throw new Error(dispatch.error ?? "ACP worker dispatch failed");
        if (supervisorRun) supervisorRuns?.transition({ id: supervisorRun.id, expectedStatus: "created", expectedRevision: supervisorRun.revision, nextStatus: "worker_active" });
        return { kind: "started", workSessionId: created.id, runId: dispatch.runId, status: dispatch.status, packet: await ports.buildPacket(created.id) };
      } catch (error) {
        const reason = errorText(error);
        // A dispatch failure is a durable failed mission, not a half-created
        // supervisor with a checkout fence left behind. updateStatus fences the
        // checkout and releases it only after the termination barrier confirms.
        workSessions.updateStatus(created.id, "failed");
        if (supervisorRun) {
          const current = supervisorRuns?.getByWorkSession(created.id);
          if (current && !["failed", "cancelled", "completed"].includes(current.status)) {
            supervisorRuns?.transition({ id: current.id, expectedStatus: current.status, expectedRevision: current.revision, nextStatus: "failed", lastError: reason });
          }
        }
        eventStore.appendEvent({ type: "agent.run.failed", sessionId: created.id, payload: { reason, missionId: mission?.id, phase: "supervised_dispatch" } });
        return { kind: "dispatch_failed", reason, workSessionId: created.id, packet: await ports.buildPacket(created.id) };
      }
    },

    async verify(input) {
      if (!missionLedger) return { kind: "error", message: "Mission ledger unavailable." };
      const currentSubmission = workSessions.get(input.workSessionId)?.latestSubmission;
      // Missing server configuration is a fail-closed integration error; it must
      // never silently enable unsandboxed execution.
      const options = ports.verificationOptions();
      if (!options) return { kind: "error", message: "Server configuration is required for verification; fail closed rather than using permissive defaults." };
      let results;
      try {
        results = await verifyMissionSubmission({
          workSessionId: input.workSessionId, missionLedger, workSessions,
          workspaces: deps.workspaces, reviewCheckpoints: deps.reviewCheckpoints,
          criterionIds: input.criterionIds, verificationScope: input.verificationScope, verificationPhase: input.verificationPhase,
          submissionId: currentSubmission?.id, reviewEpoch: currentSubmission?.reviewEpoch,
          ...options,
        });
      } catch (error) {
        return { kind: "error", message: errorText(error) };
      }
      return { kind: "verified", results, packet: await ports.buildPacket(input.workSessionId) };
    },

    async continue(input) {
      const { workSessionId, comments, findings, criterionUpdates, findingUpdates, evidence, workOrder } = input;
      if (!missionLedger) return { kind: "error", message: "Mission ledger unavailable." };
      const mission = missionLedger.getMissionByWorkSession(workSessionId);
      if (!mission) return { kind: "error", message: "No mission contract for this work session." };
      const latest = workSessions.get(workSessionId)?.latestSubmission;
      if (!latest?.id) return { kind: "error", message: "No pending submission to continue from." };
      const latestSnapshot = normalizeWorkspaceSnapshotIdentity(latest);
      const createdFindings = findings?.length ? missionLedger.addFindings(mission.id, findings) : [];
      if (criterionUpdates?.length) missionLedger.updateCriterionStatus(mission.id, criterionUpdates);
      if (findingUpdates?.length) missionLedger.updateFindingStatus(mission.id, findingUpdates);
      if (evidence?.length) missionLedger.recordReviewerEvidence(mission.id, bindEvidence(evidence, latest));
      const findingResolutionErrors = tryResolveClaimedFindings(workSessionId, mission.id, latest);

      // Persist which review lenses this pass covered and any explicit
      // uncertainty so completion can end on coverage, not a timer.
      if ((workOrder.reviewCoverage?.length || workOrder.uncertainty?.length) && latestSnapshot) {
        missionLedger.recordReviewCoverage(mission.id, {
          submissionId: latest.id, snapshotKind: latestSnapshot.kind, snapshotRef: latestSnapshot.ref, snapshotCommit: latestSnapshot.ref,
          reviewCoverage: workOrder.reviewCoverage, uncertainty: workOrder.uncertainty,
        });
      }
      // Historical resolutions are not a progress signal: the ledger's
      // evaluateLoopExtension consumes actual durable mission state.
      const approval = missionLedger.canApprove(workSessionId, { submissionId: latest.id, ...snapshotFields(latest), reviewEpoch: latest.reviewEpoch });
      const extension = missionLedger.evaluateLoopExtension(workSessionId, {
        newFindingIds: createdFindings.map((f) => f.id),
        missionApproved: approval.allowed,
      });
      if (!extension.extend) {
        // converged: approval predicate allows completion.
        // awaiting_human: bounded ceiling or stagnation needs a human decision.
        // continuation_authorized: reviewer requests another bounded round.
        const status = approval.allowed ? "converged" : extension.ceilingHit ? "awaiting_human" : "continuation_authorized";
        return { kind: "stopped", status, reason: extension.reason, extension, packet: await ports.buildPacket(workSessionId) };
      }

      missionLedger.createWorkOrder(mission.id, workSessionId, workOrder);
      const result = await deps.reviewWorkflow.provideFeedback({
        sessionId: workSessionId,
        submissionId: latest.id,
        diffSha256: latest.diffSha256,
        reviewEpoch: latest.reviewEpoch,
        verdict: "changes_requested",
        comments,
        requiredActions: workOrder.requiredActions,
        invocationOrigin: "internal_supervisor",
        reviewerId: "supervisor-runtime",
      });
      return { kind: "running", continuationId: result.continuationId, findingResolutionErrors, packet: await ports.buildPacket(workSessionId) };
    },

    async approve(input) {
      const { workSessionId, criterionUpdates, findingUpdates, evidence, comments, reviewCoverage, uncertainty } = input;
      if (!missionLedger) return { kind: "error", message: "Mission ledger unavailable." };
      const mission = missionLedger.getMissionByWorkSession(workSessionId);
      if (!mission) return { kind: "error", message: "No mission contract for this work session." };
      const latest = workSessions.get(workSessionId)?.latestSubmission;
      if (!latest?.id) return { kind: "error", message: "No pending submission to approve." };
      const latestSnapshot = normalizeWorkspaceSnapshotIdentity(latest);
      if (criterionUpdates?.length) missionLedger.updateCriterionStatus(mission.id, criterionUpdates);
      if (findingUpdates?.length) missionLedger.updateFindingStatus(mission.id, findingUpdates);
      if (evidence?.length) missionLedger.recordReviewerEvidence(mission.id, bindEvidence(evidence, latest));
      const findingResolutionErrors = tryResolveClaimedFindings(workSessionId, mission.id, latest);
      // Coverage/uncertainty recorded on the approval attempt so the gate sees
      // exactly which lenses this reviewer visited.
      if ((reviewCoverage?.length || uncertainty?.length) && latestSnapshot) {
        missionLedger.recordReviewCoverage(mission.id, {
          submissionId: latest.id, snapshotKind: latestSnapshot.kind, snapshotRef: latestSnapshot.ref, snapshotCommit: latestSnapshot.ref,
          reviewCoverage, uncertainty,
        });
      }
      const context = { submissionId: latest.id, ...snapshotFields(latest), reviewEpoch: latest.reviewEpoch };
      const approval = missionLedger.canApprove(workSessionId, context);
      if (!approval.allowed) {
        const reasons = [...approval.reasons, ...findingResolutionErrors];
        return { kind: "blocked", reasons, message: `Approval blocked: ${reasons.join("; ")}`, packet: await ports.buildPacket(workSessionId) };
      }
      try {
        await deps.reviewWorkflow.provideFeedback({
          sessionId: workSessionId,
          submissionId: latest.id,
          diffSha256: latest.diffSha256,
          reviewEpoch: latest.reviewEpoch,
          verdict: "approve",
          comments,
          invocationOrigin: "internal_supervisor",
          reviewerId: "webui",
          completionReportSha256: missionLedger.getCompletionReportHash(workSessionId, context),
        });
      } catch (error) {
        return { kind: "blocked", reasons: [errorText(error)], message: errorText(error), packet: await ports.buildPacket(workSessionId) };
      }
      const supervisor = supervisorRuns?.getByWorkSession(workSessionId);
      if (supervisor) supervisorRuns?.transition({ id: supervisor.id, expectedStatus: supervisor.status, expectedRevision: supervisor.revision, nextStatus: "completed" });
      return { kind: "approved", packet: await ports.buildPacket(workSessionId) };
    },

    async inspect(workSessionId, detail = "summary") {
      if (!workSessions.get(workSessionId)) return { kind: "not_found" };
      return { kind: "packet", packet: await ports.buildPacket(workSessionId, detail) };
    },
  };
}
