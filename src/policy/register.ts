/**
 * MCP tool registration coordinator for Kontrol's policy & approval surface.
 */
import * as z from "zod/v4";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { workspaceAppModelAndAppMeta } from "../bridge/shared.js";
import { providePolicyApprovalAuthority } from "./approval-authority.js";
import { registerApprovalInspectionTools } from "./effective-policy.js";
import { registerPolicyGrantTools } from "./grant-management.js";
import {
  acknowledgeApprovalPresentationAuthority,
  reportApprovalPresentationAuthority,
} from "./presentation-authority.js";
import {
  approvalPresentationSchema,
  registerMutationPolicyTool,
  type PolicyToolConfig,
} from "./types.js";

export function registerPolicyTools(
  server: McpServer,
  config: PolicyToolConfig,
): void {
  registerApprovalInspectionTools(server, config);

  registerAppTool(
    server,
    "report_approval_presentation",
    {
      title: "Report approval presentation",
      description: "Record that the reviewer UI rendered an exact pending approval card. Reviewer-only; binds the durable approval, workspace, reviewer context, UI generation, and delivery correlation.",
      inputSchema: {
        approvalId: z.string().min(1).describe("Exact approval request ID from the approval card."),
        workspaceId: z.string().min(1).describe("Exact workspace session ID from the approval card."),
        reviewerContextId: z.string().min(1).max(300).describe("Server-issued reviewer context identity from the approval card."),
        uiGeneration: z.string().min(1).max(300).describe("Opaque UI generation that rendered this card."),
        deliveryCorrelationId: z.string().min(1).max(300).describe("Durable delivery correlation from the approval card."),
      },
      outputSchema: {
        status: z.enum(["presented", "rejected"]),
        approvalId: z.string(),
        reason: z.enum(["missing", "stale", "unauthorized", "unpresented"]).optional(),
        presentation: approvalPresentationSchema.optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input) => reportApprovalPresentationAuthority(config, input),
  );

  registerAppTool(
    server,
    "acknowledge_approval_presentation",
    {
      title: "Acknowledge approval presentation",
      description: "Acknowledge that the reviewer recognized an exact rendered approval card. Reviewer-only; requires a prior presentation report and matches its UI generation and durable correlations.",
      inputSchema: {
        approvalId: z.string().min(1).describe("Exact approval request ID from the approval card."),
        workspaceId: z.string().min(1).describe("Exact workspace session ID from the approval card."),
        reviewerContextId: z.string().min(1).max(300).describe("Server-issued reviewer context identity from the approval card."),
        uiGeneration: z.string().min(1).max(300).describe("Opaque UI generation that rendered this card."),
        deliveryCorrelationId: z.string().min(1).max(300).describe("Durable delivery correlation from the approval card."),
        presentationCorrelationId: z.string().min(1).max(300).describe("Durable presentation correlation returned by report_approval_presentation."),
      },
      outputSchema: {
        status: z.enum(["acknowledged", "rejected"]),
        approvalId: z.string(),
        reason: z.enum(["missing", "stale", "unauthorized", "unpresented"]).optional(),
        presentation: approvalPresentationSchema.optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input) => acknowledgeApprovalPresentationAuthority(config, input),
  );

  registerMutationPolicyTool(
    server,
    "provide_policy_approval",
    {
      title: "Provide policy approval",
      description: "Decide a pending tool-call approval request. Approve allows this call; approve-for-session allows all similar calls for the rest of the work session; deny blocks the call.",
      inputSchema: {
        approvalId: z.string().describe("Approval request ID from list_pending_approvals."),
        decision: z.string().describe("Approval decision or generic approval option ID."),
        scope: z.enum(["once", "work_session", "workspace"]).optional().describe("How long the approval should apply. Defaults to once."),
        reason: z.string().optional().describe("Optional reason for the decision."),
        workspaceId: z.string().min(1).optional().describe("Exact workspace session ID of the acknowledged approval card. Required for presentation-tracked approvals."),
        uiGeneration: z.string().min(1).max(300).optional().describe("UI generation that rendered and acknowledged the card. Required for presentation-tracked approvals."),
        deliveryCorrelationId: z.string().min(1).max(300).optional().describe("Durable delivery correlation from the approval card. Required for presentation-tracked approvals."),
        presentationCorrelationId: z.string().min(1).max(300).optional().describe("Durable presentation correlation returned by report_approval_presentation. Required for presentation-tracked approvals."),
        grantTtlHours: z.number().min(1).max(720).optional().describe("K-008: bounded duration in hours for a WORKSPACE-scope approve decision. The durable grant expires after this window instead of living until revocation. Rejected for shell/credential/deployment keys."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { status: z.string(), approvalId: z.string() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    config,
    async ({ approvalId, decision, scope, reason, workspaceId: presentedWorkspaceId, uiGeneration, deliveryCorrelationId, presentationCorrelationId, grantTtlHours }) =>
      providePolicyApprovalAuthority(config, {
        approvalId,
        decision,
        scope,
        reason,
        workspaceId: presentedWorkspaceId,
        uiGeneration,
        deliveryCorrelationId,
        presentationCorrelationId,
        grantTtlHours,
      }),
  );

  registerPolicyGrantTools(server, config);
}
