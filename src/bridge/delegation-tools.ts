/**
 * Direct coding-agent delegation tool
 *
 * Thin adapter over the single durable dispatch service
 * (dispatch-service.ts). All selection, session/lease, idempotency and
 * uncertain-dispatch logic lives there; this module owns only the
 * MCP schema, role check, workspace resolution, and result mapping.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "./context.js";
import { dispatchToRegisteredAgent } from "./dispatch-service.js";
import { registerMutationAppTool } from "./app-tool.js";
import { supervisedMissionOptionsSchema, workOrderSchema } from "./context.js";
import { evaluateMissionControlAdmission, forbidden, isReviewer, resolveDelegationContext, reviewerAuthorityDenial, workspaceAppModelAndAppMeta } from "./shared.js";
import { evaluateAdmissionExecutionEligibility } from "../mcp-origin/admission-reservations.js";
import { QUALIFICATION_KINDS } from "../qualification/runtime-receipts.js";
import { z } from "zod/v4";

export function registerDelegationTools(server: McpServer, config: BridgeConfig): void {
  registerMutationAppTool(
    server,
    "submit_to_coding_agent",
    {
      title: "Submit task to coding agent",
      description: "Reviewer-directed delegation to a registered ACP harness. An explicit agentName is honored exactly; required_delegate fails if that peer is unavailable and never falls back to another adapter. If agentName is omitted, the optional routing policy may select a healthy peer.",
      inputSchema: {
        task: z.string().trim().min(1).describe("Bounded instruction or task for the coding agent."),
        dispatchIntent: z.enum(["optional_assist", "required_delegate"]).optional().describe("Optional assistance falls back to direct workspace work when unavailable; required_delegate returns an error instead."),
        workspaceId: z.string().optional().describe("Workspace ID from open_workspace. Preferred public name; aliases workspaceSessionId."),
        workspaceSessionId: z.string().optional().describe("Workspace session ID (legacy/internal alias for workspaceId)."),
        workSessionId: z.string().optional().describe("Optional existing work session ID. If omitted, Kontrol creates one before dispatch so the agent can reuse it for submit_for_review correlation."),
        sessionId: z.string().optional().describe("Legacy alias for workSessionId."),
        agentName: z.string().optional().describe("Optional registered ACP agent name. Omit to prefer the platform-native registered harness, then any healthy role=agent ACP adapter."),
        completionPolicy: z.enum(["reviewer_approval_required", "webui_approval_required"]).optional().describe("Completion policy for newly-created work sessions. Ordinary coding delegation requires reviewer_approval_required (webui_approval_required accepted as legacy alias); agent_completion is rejected."),
        workflowMode: z.enum(["direct", "kontrol_enforced"]).optional().describe("Workflow enforcement mode. Defaults to kontrol_enforced when completionPolicy requires reviewer approval."),
        taskKind: z.enum(["implementation", "audit"]).optional().describe("Explicit reviewer-controlled work-session task classification ('implementation' or 'audit'). When omitted, Kontrol classifies from the task prompt heuristic."),
        reportDepth: z.enum(["brief", "full"]).optional().describe("Requested report depth ('brief' or 'full'). Defaults to 'full' for audit and kontrol_enforced tasks."),
        review: z.object({
          transport: z.enum(["mcp_app", "native_cdp", "manual", "scheduled_pull", "mcp_events", "https_webhook", "email_relay"]).optional(),
          enrollmentId: z.string().min(1).optional(),
          provider: z.string().min(1).optional(),
          conversationMode: z.enum(["isolated_review", "isolated_invocation", "persistent_session_thread", "persistent_project_thread", "pinned_conversation"]).optional(),
          settlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).optional(),
          expectedReturnPathPrincipalId: z.string().min(1).optional(),
          expectedConnectorIdentity: z.string().min(1).optional(),
          maxRounds: z.number().int().min(1).max(10).optional(),
          pinnedTargetId: z.string().min(1).optional(),
          requiredActivationMode: z.enum(["direct_execution", "event_wake", "scheduled_pickup", "interactive", "notification_only"]).optional(),
        }).optional().describe("Optional closed-loop review transport contract. Supports native_cdp (automated WebUI browser), mcp_app (interactive current human conversation), external reviewer transports (scheduled_pull, mcp_events, https_webhook, email_relay with enrollmentId), or manual."),
        missionContract: supervisedMissionOptionsSchema.extend({
          objective: z.string(),
          workOrder: workOrderSchema.optional(),
        }).optional().describe("Optional durable mission contract. When present, reviewer approval is mission-gated rather than only snapshot-gated."),
        clientMutationId: z.string().min(1).max(200).optional(),
        qualificationKind: z.enum([...QUALIFICATION_KINDS] as [typeof QUALIFICATION_KINDS[number], ...typeof QUALIFICATION_KINDS[number][]]).optional().describe("Optional required qualification workflow kind when dispatching inside an active qualification window."),
      },
      outputSchema: {
        runId: z.string().optional(),
        remoteRunId: z.string().optional(),
        workSessionId: z.string().optional(),
        workspaceSessionId: z.string(),
        status: z.string(),
        output: z.string().optional(),
        error: z.string().optional(),
        retryable: z.boolean().optional(),
        fallback: z.string().optional(),
        reason: z.string().optional(),
        agentName: z.string().optional(),
        agentId: z.string().optional(),
        reviewRouteId: z.string().optional(),
        reviewDeliveryTransport: z.string().optional(),
        reviewSettlementMode: z.enum(["reviewer_only", "delivery_scoped_client"]).optional(),
        reviewReturnPathPrincipalId: z.string().optional(),
        reviewConnectorIdentity: z.string().optional(),
        reviewThreadId: z.string().optional(),
        webuiProvider: z.string().optional(),
        webuiProjectBindingId: z.string().optional(),
        webuiProjectBindingRevision: z.number().optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false },
    },
    config,
    async ({ task, dispatchIntent = "optional_assist", workspaceId, workspaceSessionId, workSessionId, sessionId, agentName, completionPolicy, workflowMode, taskKind, reportDepth, review, missionContract, clientMutationId, qualificationKind }) => {
      if (!isReviewer(config.principalRole)) {
        return forbidden(config.principalRole, "submit_to_coding_agent");
      }
      if (config.connectionContext) {
        const reviewerDenied = reviewerAuthorityDenial(config);
        if (reviewerDenied) return reviewerDenied;
      }
      if ((completionPolicy as string | undefined) === "agent_completion") {
        return {
          content: [{ type: "text" as const, text: "Ordinary delegated coding requires reviewer_approval_required; agent_completion is not permitted on submit_to_coding_agent." }],
          isError: true,
        };
      }
      const resolved = resolveDelegationContext(config, { workspaceId, workspaceSessionId, workSessionId, sessionId });
      if (resolved.error || !resolved.workspaceSessionId) {
        return {
          content: [{ type: "text" as const, text: resolved.error ?? "Unknown workspace. Open a workspace via open_workspace before dispatching a coding agent." }],
          isError: true,
        };
      }
      if (config.db && resolved.workSessionId) {
        const admElig = evaluateAdmissionExecutionEligibility(config.db, resolved.workSessionId);
        if (!admElig.allowed) {
          return {
            content: [{ type: "text" as const, text: `admission_quarantined (${admElig.reason}): ${admElig.detail}` }],
            structuredContent: {
              workspaceSessionId: resolved.workspaceSessionId,
              workSessionId: resolved.workSessionId,
              status: "rejected",
              error: "admission_quarantined",
              reason: admElig.detail,
            },
            isError: true,
          };
        }
      }
      if (missionContract) {
        const admission = evaluateMissionControlAdmission(config);
        if (!admission.allowed) {
          const code = admission.errorCode ?? "mission_surface_incomplete";
          const detail = admission.missingCapabilities.length
            ? ` Missing capabilities: ${admission.missingCapabilities.join(", ")}.`
            : "";
          return {
            content: [{ type: "text" as const, text: `${code}: ${admission.reason ?? "This connection has not confirmed the complete supervised_mission_control surface."}${detail} Use a full-surface reviewer connection that acknowledges its tool catalog, or omit missionContract for ordinary delegated coding.` }],
            structuredContent: {
              workspaceSessionId: resolved.workspaceSessionId,
              status: "rejected",
              error: code,
              reason: admission.reason ?? code,
            },
            isError: true,
          };
        }
      }
      const result = await dispatchToRegisteredAgent(config, {
        task,
        workspaceSessionId: resolved.workspaceSessionId,
        workSessionId: resolved.workSessionId,
        agentName,
        dispatchIntent,
        completionPolicy,
        disallowAgentCompletion: true,
        workflowMode,
        taskKind,
        reportDepth,
        review,
        mission: missionContract,
        clientMutationId,
        qualificationKind,
      });
      if (result.status === "unavailable") {
        if (dispatchIntent === "optional_assist") {
          return {
            content: [{ type: "text" as const, text: result.text ?? result.reason ?? "No healthy agent available." }],
            structuredContent: { status: "unavailable", workspaceSessionId: result.workspaceSessionId, retryable: false, fallback: "direct_workspace", reason: result.reason },
          };
        }
        return { content: [{ type: "text" as const, text: result.text ?? result.reason ?? "No healthy agent available." }], isError: true };
      }
      if (result.status === "failed") {
        return {
          content: [{ type: "text" as const, text: result.text ?? result.error ?? "ACP call failed with no error detail." }],
          structuredContent: { runId: result.runId, remoteRunId: result.remoteRunId, workSessionId: result.workSessionId, workspaceSessionId: result.workspaceSessionId, status: result.status, output: result.output, error: result.error, agentName: result.agentName, agentId: result.agentId },
          isError: true,
        };
      }
      if (result.status === "uncertain") {
        return {
          content: [{ type: "text" as const, text: result.text ?? "Dispatch acceptance is uncertain." }],
          structuredContent: { runId: result.runId, remoteRunId: result.remoteRunId, workSessionId: result.workSessionId, workspaceSessionId: result.workspaceSessionId, status: "uncertain", output: result.output, error: result.error, retryable: false, agentName: result.agentName, agentId: result.agentId },
        };
      }
      return {
        content: [{ type: "text" as const, text: result.output || "(no output)" }],
        structuredContent: {
          runId: result.runId,
          remoteRunId: result.remoteRunId,
          workSessionId: result.workSessionId,
          workspaceSessionId: result.workspaceSessionId,
          status: result.status,
          output: result.output,
          agentName: result.agentName,
          agentId: result.agentId,
          ...(result.reviewRouteId ? { reviewRouteId: result.reviewRouteId } : {}),
          ...(result.reviewDeliveryTransport ? { reviewDeliveryTransport: result.reviewDeliveryTransport } : {}),
          ...(result.reviewSettlementMode ? { reviewSettlementMode: result.reviewSettlementMode } : {}),
          ...(result.reviewReturnPathPrincipalId ? { reviewReturnPathPrincipalId: result.reviewReturnPathPrincipalId } : {}),
          ...(result.reviewConnectorIdentity ? { reviewConnectorIdentity: result.reviewConnectorIdentity } : {}),
          ...(result.reviewThreadId ? { reviewThreadId: result.reviewThreadId } : {}),
          ...(result.webuiProvider ? { webuiProvider: result.webuiProvider } : {}),
          ...(result.webuiProjectBindingId ? { webuiProjectBindingId: result.webuiProjectBindingId } : {}),
          ...(result.webuiProjectBindingRevision !== undefined ? { webuiProjectBindingRevision: result.webuiProjectBindingRevision } : {}),
        },
      };
    },
  );
}
