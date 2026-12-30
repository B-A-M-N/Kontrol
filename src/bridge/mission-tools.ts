/**
 * Supervised mission creation, inspection, verification, continuation and approval tools
 *
 * Extracted verbatim from the original acp-bridge.ts god module (P0 refactor):
 * this capability module owns one semantic slice of the reviewer/worker
 * control-plane API and receives the same typed BridgeConfig context.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "./context.js";
import { selectHealthyAgent } from "../acp-gateway.js";
import { checkQualificationWindowDispatchAdmission } from "../deployment/qualification-window.js";
import { registerMutationAppTool } from "./app-tool.js";
import { missionVerificationOptionsFromConfig } from "./verification-options.js";
import { criterionUpdateSchema, dispatchAgentTask, findingSchema, findingUpdateSchema, resolveSupervisorActorKind, supervisedMissionOptionsSchema, supervisorPacket, workOrderSchema } from "./context.js";
import { acquireCheckoutModifyLease, buildWorkSessionTaskContract, captureMissionBaseline, evaluateMissionControlAdmission, forbidden, isReviewer, liveOwnerContextId, livePrincipalId, requireMissionControlAction, requireWorkSessionMutation, requireWorkSessionRead, renderMissionPrompt, reviewerAuthorityDenial, workspaceAppModelAndAppMeta } from "./shared.js";
import { redactSupervisorOnlyPacket } from "../supervisor/mission-projection.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import { normalizeWorkspaceSnapshotIdentity } from "../review-checkpoints.js";
import { createMissionControlService } from "../mission-control/service.js";
import { dispatchToRegisteredAgent } from "./dispatch-service.js";
import { bindDirectAuditOrigin, directAuditOriginSchema } from "../mission/audit-report.js";

function missionControl(config: BridgeConfig) {
  return createMissionControlService({
    workSessions: config.workSessions,
    missionLedger: config.missionLedger,
    supervisorRuns: config.supervisorRuns,
    defaultDecisionMode: config.serverConfig?.supervisorDecisionMode,
    agentRegistry: config.agentRegistry,
    eventStore: config.eventStore,
    workspaces: config.workspaces,
    reviewCheckpoints: config.reviewCheckpoints,
    reviewWorkflow: config.reviewWorkflow,
    ports: {
      selectAgent: async (agentName) => {
        const selection = await selectHealthyAgent(config.agentRegistry.listAlive(), {
          name: agentName, role: "agent", adapterSecret: config.adapterSecret,
          clientPlatformHint: config.connectionContext?.clientPlatformHint,
        });
        return selection.agent ? { id: selection.agent.id, name: selection.agent.name } : undefined;
      },
      captureBaseline: (workspaceSessionId) => captureMissionBaseline(config, workspaceSessionId),
      buildTaskContract: buildWorkSessionTaskContract,
      verifyLeasedBaseline: async (workspaceId, workSessionId, baseline) => {
        const root = config.workspaces.getWorkspace(workspaceId).root;
        const matches = await config.reviewCheckpoints.assertSnapshotMatches?.({
          workspaceId, root,
          expected: { kind: baseline.baselineKind, ref: baseline.baselineRef, createdAt: new Date(0).toISOString() },
        });
        if (matches === false || (matches === undefined && config.serverConfig)) {
          throw new Error("The leased workspace no longer matches the accepted mission baseline; replan before dispatch.");
        }
        if (config.reviewCheckpoints.captureWorkSessionBaseline) {
          await config.reviewCheckpoints.captureWorkSessionBaseline({ workspaceId, root, workSessionId });
        } else if (config.serverConfig) {
          throw new Error("Cannot pin the reviewed worker's original workspace baseline.");
        }
      },
      acquireCheckoutLease: async (workspaceSessionId, workSessionId) => acquireCheckoutModifyLease(config, workspaceSessionId, workSessionId),
      renderMissionPrompt: (workSessionId, objective) => renderMissionPrompt(config, workSessionId, objective),
      dispatchWorker: async (input) => {
        const dispatch = await dispatchAgentTask(config, input);
        return { status: dispatch.result.status, runId: dispatch.result.runId, error: dispatch.result.error };
      },
      buildPacket: (workSessionId, detail) => supervisorPacket(config, workSessionId, detail),
      verificationOptions: () => config.serverConfig ? { ...missionVerificationOptionsFromConfig(config.serverConfig) } : undefined,
      webuiReviewBootstrap: config.webuiReviewBootstrap,
      resolveWebUiSettlementMode: () => config.serverConfig?.webuiSettlementMode ?? "reviewer_only",
    },
  });
}

const textError = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true as const });

export function registerMissionTools(server: McpServer, config: BridgeConfig): void {
  registerMutationAppTool(
    server,
    "record_mission_outcome_observation",
    {
      title: "Record external mission outcome observation",
      description: "Record reviewer-observed user-visible behavior for the exact current submission, snapshot, and review epoch. The expected behavior comes from the immutable mission contract; observer identity comes from the authenticated reviewer principal. Supply concise external evidence. This does not itself approve the mission.",
      inputSchema: {
        workSessionId: z.string(),
        evidenceBasis: z.literal("firsthand_external_observation"),
        actualBehavior: z.string().trim().min(1).max(8_000),
        externalEvidence: z.string().trim().min(1).max(16_000),
        status: z.enum(["confirmed", "rejected"]),
      },
      outputSchema: { observationId: z.string(), receipt: z.object({ source: z.literal("firsthand_authenticated_external_reviewer"), observerPrincipalId: z.string(), submissionId: z.string(), reviewEpoch: z.number(), snapshotKind: z.enum(["git", "filesystem"]), snapshotRef: z.string(), expectedBehavior: z.string(), evidenceSha256: z.string(), observationSha256: z.string() }) },
      _meta: {}, annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, evidenceBasis, actualBehavior, externalEvidence, status }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "record_mission_outcome_observation");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      const missionActionDenied = requireMissionControlAction(config, "record_mission_outcome_observation");
      if (missionActionDenied) return missionActionDenied;
      const principalId = livePrincipalId(config);
      const mission = config.missionLedger?.getMissionByWorkSession(workSessionId);
      const latest = config.workSessions.get(workSessionId)?.latestSubmission;
      const snapshot = latest && normalizeWorkspaceSnapshotIdentity(latest);
      if (!config.missionLedger || !mission || !principalId) return { content: [{ type: "text" as const, text: "An authenticated reviewer and mission ledger are required." }], isError: true };
      if (!latest || latest.reviewEpoch === undefined || !snapshot?.kind || !snapshot.ref) return { content: [{ type: "text" as const, text: "A current submission with an exact snapshot identity and review epoch is required before recording an outcome." }], isError: true };
      try {
        const result = config.missionLedger.recordOutcomeObservation(mission.id, {
          submissionId: latest.id, reviewEpoch: latest.reviewEpoch, snapshotKind: snapshot.kind, snapshotRef: snapshot.ref,
          observerPrincipalId: principalId, evidenceBasis, externalEvidence, actualBehavior, status,
        });
        return {
          content: [{ type: "text" as const, text: `External outcome observation recorded for submission ${latest.id}, review epoch ${latest.reviewEpoch}. This receipt records evidence; approval still follows the mission policy.` }],
          structuredContent: { observationId: result.id, receipt: result.receipt },
        };
      } catch (error) { return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true }; }
    },
  );

  registerMutationAppTool(
    server,
    "begin_supervised_work",
    {
      title: "Begin supervised work",
      description: "Start bounded supervised delegation only when the reviewer explicitly needs a worker. Preflight the platform-native registered ACP harness when available (ChatGPT/OpenAI prefers Codex), otherwise another healthy registered agent, before creating mission state. A named agent overrides that preference. Only the authenticated designated reviewer may approve completion, independently of the selected presentation or delivery transport.",
      inputSchema: {
        workspaceSessionId: z.string(),
        objective: z.string().trim().min(1),
        ...supervisedMissionOptionsSchema.shape,
        workOrder: workOrderSchema.optional(),
        agentName: z.string().optional().describe("Optional registered ACP agent name. Omit to prefer the platform-native registered harness, then any healthy role=agent adapter."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { workSessionId: z.string(), runId: z.string(), status: z.string(), packet: z.unknown(),
        reviewRouteId: z.string().optional(), reviewThreadId: z.string().optional(),
        agentId: z.string().optional(), agentName: z.string().optional(), reviewEnrollmentId: z.string().optional(),
        webuiProvider: z.string().optional(), webuiProjectBindingId: z.string().optional(),
        webuiProjectBindingRevision: z.number().optional() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workspaceSessionId, objective, ...rest }: any) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "begin_supervised_work");
      if (config.connectionContext) {
        const reviewerDenied = reviewerAuthorityDenial(config);
        if (reviewerDenied) return reviewerDenied;
      }
      const callerPrincipalId = livePrincipalId(config);
      if (config.connectionContext && !callerPrincipalId) {
        return forbidden(config.principalRole, "begin_supervised_work");
      }
      const missionAdmission = evaluateMissionControlAdmission(config);
      if (!missionAdmission.allowed) {
        const code = missionAdmission.errorCode ?? "mission_surface_incomplete";
        const detail = missionAdmission.missingCapabilities.length
          ? ` Missing capabilities: ${missionAdmission.missingCapabilities.join(", ")}.`
          : "";
        return textError(`${code}: ${missionAdmission.reason ?? "This connection has not confirmed the complete supervised_mission_control surface."}${detail}`);
      }
      const windowAdmission = checkQualificationWindowDispatchAdmission({
        stateDir: config.serverConfig?.stateDir,
        db: config.db,
        serverConfig: config.serverConfig,
        buildMetaPath: join(dirname(fileURLToPath(import.meta.url)), "..", "build-meta.json"),
        isAutonomous: true,
      });
      if (!windowAdmission.allowed) {
        return textError(windowAdmission.reason ?? "Supervised work is blocked by the active qualification window.");
      }
      const missionOptions = supervisedMissionOptionsSchema.safeParse(rest);
      if (!missionOptions.success) return textError(missionOptions.error.issues.map((issue) => issue.message).join("; "));
      const result = await dispatchToRegisteredAgent(config, {
        task: objective, workspaceSessionId, agentName: rest.agentName, clientMutationId: rest.clientMutationId,
        completionPolicy: "reviewer_approval_required", workflowMode: missionOptions.data.workflowMode ?? "kontrol_enforced",
        dispatchIntent: "required_delegate", submittedBy: callerPrincipalId ?? "reviewer",
        mission: { objective, ...missionOptions.data, workOrder: rest.workOrder },
      });
      if (!result.workSessionId) return textError(result.error ?? result.reason ?? result.text ?? "Supervised work was not admitted.");
      return {
        content: [{ type: "text" as const, text: `Supervised work ${result.status} in ${result.workSessionId}. ${result.error ?? ""}`.trim() }],
        structuredContent: {
          workSessionId: result.workSessionId, runId: result.runId ?? "", status: result.status,
          reviewRouteId: result.reviewRouteId, reviewThreadId: result.reviewThreadId,
          agentId: result.agentId, agentName: result.agentName, reviewEnrollmentId: result.reviewEnrollmentId,
          webuiProvider: result.webuiProvider, webuiProjectBindingId: result.webuiProjectBindingId,
          webuiProjectBindingRevision: result.webuiProjectBindingRevision,
          packet: await supervisorPacket(config, result.workSessionId),
        },
        ...(result.isError ? { isError: true } : {}),
      };
    },
  );

  registerAppTool(
    server,
    "inspect_supervised_work",
    {
      title: "Inspect supervised work",
      description: "Return a bounded model-visible mission packet. summary returns unresolved criteria, blocking findings, the current work order, latest evidence, progress, and the latest report; current adds recent tool activity; full explicitly loads complete mission history and cumulative diff metadata.",
      inputSchema: { workSessionId: z.string(), detail: z.enum(["summary", "current", "full"]).optional().describe("Defaults to summary. Use current for recent tool activity or full for complete history and cumulative diff metadata.") },
      outputSchema: {
        packet: z.unknown(),
        capabilities: z.object({
          missionExists: z.boolean(),
          canInspect: z.boolean(),
          canVerify: z.boolean(),
          canContinue: z.boolean(),
          canApprove: z.boolean(),
          canPauseSupervisor: z.boolean().optional(),
          canResumeSupervisor: z.boolean().optional(),
          canRedriveSupervisor: z.boolean().optional(),
          connectionGeneration: z.string().optional(),
          reason: z.string().optional(),
        }).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: true },
    },
    async ({ workSessionId, detail }) => {
      const ctx = config.connectionContext;
      if (
        config.principalRole === "worker"
        || config.principalRole === "peer"
        || ctx?.authenticatedRole === "worker"
        || ctx?.authenticatedRole === "peer"
        || ctx?.authenticatedParticipant
        || ctx?.participantAuthError
        || ctx?.agentPtyReviewBinding
        || ctx?.workerControlBinding
        || ctx?.webuiAutomation
        || ctx?.invocationReviewerCatalog
        || ctx?.reviewerContextDenialReason
      ) {
        return forbidden(config.principalRole, "inspect_supervised_work");
      }
      const access = requireWorkSessionRead(config, workSessionId);
      if (access) return access;
      const reviewer = isReviewer(config.principalRole);
      if (detail === "full" && !reviewer) {
        return forbidden(config.principalRole, "inspect_supervised_work");
      }
      const result = await missionControl(config).inspect(workSessionId, detail ?? "summary");
      if (result.kind === "not_found") return textError("Session not found.");
      // Non-reviewer owner-scoped clients never receive supervisor-only instructions.
      const packet = reviewer ? result.packet : redactSupervisorOnlyPacket(result.packet);
      const missionExists = Boolean(config.missionLedger?.getMissionByWorkSession(workSessionId));
      const canMutate = reviewer && !requireWorkSessionMutation(config, workSessionId);
      const admission = evaluateMissionControlAdmission(config);
      const hasToolControl = (toolName: string, requireMissionLedger = true) => {
        if (!canMutate) return false;
        return evaluateMissionControlAdmission(config, {
          requiredToolName: toolName,
          requireMissionLedger,
        }).allowed;
      };
      const capabilities = {
        missionExists,
        canInspect: true,
        canVerify: hasToolControl("run_mission_verification"),
        canContinue: hasToolControl("continue_supervised_work"),
        canApprove: hasToolControl("approve_supervised_work"),
        canPauseSupervisor: hasToolControl("pause_supervisor_run", false),
        canResumeSupervisor: hasToolControl("resume_supervisor_run", false),
        canRedriveSupervisor: hasToolControl("redrive_supervisor_run", false),
        ...(ctx?.connectionGeneration ? { connectionGeneration: ctx.connectionGeneration } : {}),
        ...(!canMutate
          ? { reason: "Reviewer mutation authority is required for mission verification, continuation, and approval." }
          : !admission.allowed
            ? { reason: admission.reason }
            : {}),
      };
      return {
        content: [{ type: "text" as const, text: "Supervisor review packet ready." }],
        structuredContent: { packet, capabilities },
      };
    },
  );

  registerMutationAppTool(
    server,
    "run_mission_verification",
    {
      title: "Run mission verification",
      description: "Run declared criterion verification commands only when the current workspace matches the submitted snapshot, then record server-generated evidence.",
      inputSchema: { workSessionId: z.string(), criterionIds: z.array(z.string()).optional(), verificationScope: z.enum(["focused", "affected", "full"]).optional().describe("focused runs selected criteria, affected runs criteria whose declared areas intersect the submitted diff, and full runs all eligible criteria."), verificationPhase: z.enum(["progressive", "final"]).optional().describe("progressive runs normal correction checks; final explicitly unlocks finalOnly criteria and final integration checks."), clientMutationId: z.string().min(1).max(200).optional(), },
      outputSchema: { packet: z.unknown(), results: z.array(z.unknown()) },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, criterionIds, verificationScope, verificationPhase }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "run_mission_verification");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      const missionActionDenied = requireMissionControlAction(config, "run_mission_verification");
      if (missionActionDenied) return missionActionDenied;
      if (!config.missionLedger) return textError("Mission ledger unavailable.");
      const result = await missionControl(config).verify({ workSessionId, criterionIds, verificationScope, verificationPhase });
      if (result.kind === "error") return textError(result.message);
      return { content: [{ type: "text" as const, text: `Recorded ${result.results.length} verification result(s).` }], structuredContent: { results: result.results, packet: result.packet } };
    },
  );

  registerMutationAppTool(
    server,
    "continue_supervised_work",
    {
      title: "Continue supervised work",
      description: "Persist supervisor findings/criterion updates, create a bounded work order, request changes, and return the next supervisor packet.",
      inputSchema: {
        workSessionId: z.string(),
        comments: z.string().trim().min(1),
        findings: z.array(findingSchema.extend({ directAuditOrigin: directAuditOriginSchema.optional().describe("For an origin of a future direct-audit FIXED claim, bind the exact finding semantics before verification. ID, requiredAction and requiredVerification must match.") })).optional(),
        criterionUpdates: z.array(criterionUpdateSchema.omit({ status: true }).extend({ status: z.enum(["unverified", "partially_verified", "failed"]) })).optional(),
        findingUpdates: z.array(findingUpdateSchema).optional(),
        evidence: z.array(z.object({
          criterionId: z.string().optional(),
          findingId: z.string().optional(),
          submissionId: z.string().optional(),
          reviewEpoch: z.number().int().optional(),
          snapshotKind: z.enum(["git", "filesystem"]).optional(),
          snapshotRef: z.string().optional(),
          snapshotCommit: z.string().optional(),
          command: z.string().optional(),
          status: z.enum(["passed", "failed", "inconclusive"]),
          details: z.unknown().optional(),
        })).optional(),
        workOrder: workOrderSchema,
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { status: z.string(), continuationId: z.string().optional(), extension: z.unknown().optional(), findingResolutionErrors: z.array(z.string()).optional(), packet: z.unknown() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, comments, findings, criterionUpdates, findingUpdates, evidence, workOrder }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "continue_supervised_work");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      const missionActionDenied = requireMissionControlAction(config, "continue_supervised_work");
      if (missionActionDenied) return missionActionDenied;
      let boundFindings;
      try { boundFindings = findings?.map(bindDirectAuditOrigin); }
      catch (error) { return textError(error instanceof Error ? error.message : String(error)); }
      const principalId = livePrincipalId(config);
      if (config.connectionContext && !principalId) {
        return forbidden(config.principalRole, "continue_supervised_work");
      }
      const result = await missionControl(config).continue({
        workSessionId,
        comments,
        findings: boundFindings,
        criterionUpdates,
        findingUpdates,
        evidence,
        workOrder,
        caller: {
          principalId,
          ownerContextId: liveOwnerContextId(config),
          actorKind: resolveSupervisorActorKind(config),
        },
      });
      switch (result.kind) {
        case "error": return textError(result.message);
        case "stopped":
          return {
            content: [{ type: "text" as const, text: `Correction loop stopped: ${result.reason}` }],
            structuredContent: { status: result.status, extension: result.extension, packet: result.packet },
          };
        case "running":
          return {
            content: [{ type: "text" as const, text: `Changes requested for ${workSessionId}; continuation queued.${result.findingResolutionErrors.length ? ` Finding resolution remains pending: ${result.findingResolutionErrors.join("; ")}` : ""}` }],
            structuredContent: {
              status: "running",
              continuationId: result.continuationId,
              ...(result.findingResolutionErrors.length ? { findingResolutionErrors: result.findingResolutionErrors } : {}),
              packet: result.packet,
            },
          };
      }
    },
  );

  registerMutationAppTool(
    server,
    "approve_supervised_work",
    {
      title: "Approve supervised work",
      description: "Approve only if the durable mission predicate allows it. Criteria/finding/evidence updates are persisted before evaluating approval.",
      inputSchema: {
        workSessionId: z.string(),
        criterionUpdates: z.array(criterionUpdateSchema.omit({ status: true }).extend({ status: z.enum(["unverified", "partially_verified", "failed"]) })).optional(),
        findingUpdates: z.array(findingUpdateSchema).optional(),
        evidence: z.array(z.object({
          criterionId: z.string().optional(),
          findingId: z.string().optional(),
          submissionId: z.string().optional(),
          reviewEpoch: z.number().int().optional(),
          snapshotKind: z.enum(["git", "filesystem"]).optional(),
          snapshotRef: z.string().optional(),
          snapshotCommit: z.string().optional(),
          command: z.string().optional(),
          status: z.enum(["passed", "failed", "inconclusive"]),
          details: z.unknown().optional(),
        })).optional(),
        comments: z.string().optional(),
        reviewCoverage: z.array(z.string()).optional().describe("Review lenses covered by this approval pass; recorded before the gate evaluates coverage."),
        uncertainty: z.array(z.unknown()).optional().describe("Explicit residual-uncertainty entries recorded with the completion report."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { status: z.string(), approved: z.boolean(), reasons: z.array(z.string()), packet: z.unknown() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workSessionId, criterionUpdates, findingUpdates, evidence, comments, reviewCoverage, uncertainty }) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "approve_supervised_work");
      const access = requireWorkSessionMutation(config, workSessionId);
      if (access) return access;
      const missionActionDenied = requireMissionControlAction(config, "approve_supervised_work");
      if (missionActionDenied) return missionActionDenied;
      const principalId = livePrincipalId(config);
      if (config.connectionContext && !principalId) {
        return forbidden(config.principalRole, "approve_supervised_work");
      }
      const result = await missionControl(config).approve({
        workSessionId,
        criterionUpdates,
        findingUpdates,
        evidence,
        comments,
        reviewCoverage,
        uncertainty,
        caller: {
          principalId,
          ownerContextId: liveOwnerContextId(config),
          actorKind: resolveSupervisorActorKind(config),
        },
      });
      switch (result.kind) {
        case "error": return textError(result.message);
        case "blocked":
          return {
            content: [{ type: "text" as const, text: result.message }],
            structuredContent: { status: "blocked", approved: false, reasons: result.reasons, packet: result.packet },
            isError: true,
          };
        case "approved":
          return {
            content: [{ type: "text" as const, text: `Approved ${workSessionId}.` }],
            structuredContent: { status: "approved", approved: true, reasons: [], packet: result.packet },
          };
      }
    },
  );
}
