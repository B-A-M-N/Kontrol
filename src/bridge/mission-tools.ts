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
import { criterionUpdateSchema, dispatchAgentTask, findingSchema, findingUpdateSchema, supervisedMissionOptionsSchema, supervisorPacket, workOrderSchema } from "./context.js";
import { acquireCheckoutModifyLease, captureMissionBaseline, forbidden, isReviewer, liveOwnerContextId, livePrincipalId, requireWorkSessionMutation, requireWorkSessionRead, renderMissionPrompt, workspaceAppModelAndAppMeta } from "./shared.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import { normalizeWorkspaceSnapshotIdentity } from "../review-checkpoints.js";
import { createMissionControlService } from "../mission-control/service.js";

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
        return selection.agent ? { name: selection.agent.name } : undefined;
      },
      captureBaseline: (workspaceSessionId) => captureMissionBaseline(config, workspaceSessionId),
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
      description: "Start bounded supervised delegation only when the reviewer explicitly needs a worker. Preflight the platform-native registered ACP harness when available (ChatGPT/OpenAI prefers Codex), otherwise another healthy registered agent, before creating mission state. A named agent overrides that preference. The reviewer/WebUI remains the completion authority.",
      inputSchema: {
        workspaceSessionId: z.string(),
        objective: z.string().trim().min(1),
        ...supervisedMissionOptionsSchema.shape,
        workOrder: workOrderSchema.optional(),
        agentName: z.string().optional().describe("Optional registered ACP agent name. Omit to prefer the platform-native registered harness, then any healthy role=agent adapter."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { workSessionId: z.string(), runId: z.string(), status: z.string(), packet: z.unknown() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ workspaceSessionId, objective, ...rest }: any) => {
      if (!isReviewer(config.principalRole)) return forbidden(config.principalRole, "begin_supervised_work");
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
      const result = await missionControl(config).begin(
        { workspaceSessionId, objective, ...rest },
        { ownerContextId: liveOwnerContextId(config) ?? config.principalId, principalId: livePrincipalId(config) },
      );
      switch (result.kind) {
        case "error": return textError(result.message);
        case "lease_failed": return result.response;
        case "started":
          return {
            content: [{ type: "text" as const, text: `Supervised work started in ${result.workSessionId}; worker status=${result.status}.` }],
            structuredContent: { workSessionId: result.workSessionId, runId: result.runId, status: result.status, packet: result.packet },
          };
        case "dispatch_failed":
          return {
            content: [{ type: "text" as const, text: `Supervised work failed before dispatch: ${result.reason}` }],
            structuredContent: { workSessionId: result.workSessionId, runId: "", status: "failed", packet: result.packet },
            isError: true,
          };
      }
    },
  );

  registerAppTool(
    server,
    "inspect_supervised_work",
    {
      title: "Inspect supervised work",
      description: "Return a bounded model-visible mission packet. summary returns unresolved criteria, blocking findings, the current work order, latest evidence, progress, and the latest report; current adds recent tool activity; full explicitly loads complete mission history and cumulative diff metadata.",
      inputSchema: { workSessionId: z.string(), detail: z.enum(["summary", "current", "full"]).optional().describe("Defaults to summary. Use current for recent tool activity or full for complete history and cumulative diff metadata.") },
      outputSchema: { packet: z.unknown() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: true },
    },
    async ({ workSessionId, detail }) => {
      const result = await missionControl(config).inspect(workSessionId, detail ?? "summary");
      if (result.kind === "not_found") return textError("Session not found.");
      return { content: [{ type: "text" as const, text: "Supervisor review packet ready." }], structuredContent: { packet: result.packet } };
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
        findings: z.array(findingSchema).optional(),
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
      const result = await missionControl(config).continue({ workSessionId, comments, findings, criterionUpdates, findingUpdates, evidence, workOrder });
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
      const result = await missionControl(config).approve({ workSessionId, criterionUpdates, findingUpdates, evidence, comments, reviewCoverage, uncertainty });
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
