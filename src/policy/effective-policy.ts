/**
 * Read-only approval inspection and effective-policy MCP tool registrations.
 */
import * as z from "zod/v4";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { workspaceAppModelAndAppMeta } from "../bridge/shared.js";
import { directPolicyPrincipal } from "../mcp/tool-policy.js";
import { liveOwner } from "./types.js";
import { workspaceAppRenderToolMeta } from "../workspace-app-resource.js";
import {
  projectApprovalSurfaceState,
  approvalSurfaceSummary,
  type ApprovalSurfaceEvidence,
  type ApprovalSurfaceProjection,
} from "../approval-surface.js";
import {
  authorityErrorResponse,
  isReviewer,
  listAllApprovals,
  resolvePolicyReviewerAuthority,
  reviewerOwnerContextId,
  reviewerPresentationContextId,
} from "./reviewer-authority.js";
import {
  approvalCardSchema,
  approvalStatusSchema,
  type PolicyToolConfig,
} from "./types.js";

export function registerApprovalInspectionTools(server: McpServer, config: PolicyToolConfig): void {
  const approvalCenterMeta = workspaceAppRenderToolMeta();

  /**
   * K-001: truthful approval-surface projection. Consumes the calling
   * connection's capabilities, live attention targets, durable presentation
   * receipts, and recent Workspace App observations. Never reports
   * "available" without positive evidence.
   */
  function approvalSurfaceProjection(config: PolicyToolConfig, workspaceId: string, approvalId?: string): ApprovalSurfaceProjection {
    const evidence: ApprovalSurfaceEvidence = {
      rendererAdvertised: true,
      attentionTargetActive: config.approvalAttentionTargets?.hasLiveTarget(workspaceId) ?? false,
      recentSurfaceObservationAt: config.approvalSurfaceEvents?.latestPositive(workspaceId),
      // A-001: only the SPECIFIC negotiated UI capability counts. Arbitrary
      // io.kontrol.* extension names (tool-catalog ack, events, etc.) say
      // nothing about whether the host can render an approval iframe.
      hostUiCapability: config.connectionContext?.nativeSurfaceCapability !== undefined,
      ...(approvalId ? { presentationReceipt: (() => {
        const receipt = config.approvalRequests?.getPresentation(approvalId);
        return receipt ? { state: receipt.state, updatedAt: receipt.updatedAt } : undefined;
      })() } : {}),
    };
    return projectApprovalSurfaceState(evidence);
  }

  registerAppTool(
    server,
    "open_approval_center",
    {
      title: "Open approval center",
      description: "Render all pending Kontrol approval requests in an actionable iframe. Delivery through this renderer is best-effort: if no iframe mounts, the same durable approvals remain decidable via the owner fallback (local /api/owner/approvals surface with owner authentication).",
      inputSchema: {
        workspaceId: z.string().optional().describe("Filter by workspace session ID."),
      },
      outputSchema: {
        tool: z.string(),
        approvals: z.array(approvalCardSchema),
        count: z.number(),
        summary: z.object({
          status: z.string(),
          count: z.number(),
          workspaceId: z.string().nullable(),
          workspaces: z.array(z.object({ workspaceId: z.string(), count: z.number() })),
          approvals: z.array(approvalCardSchema),
        }),
        workspaceId: z.string().nullable(),
        workspaces: z.array(z.object({
          workspaceId: z.string(),
          count: z.number(),
        })),
      },
      _meta: approvalCenterMeta,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ workspaceId }) => {
      if (!isReviewer(config.principalRole)) {
        return {
          content: [{ type: "text" as const, text: "Forbidden: open_approval_center requires reviewer authority." }],
          isError: true,
        };
      }
      const authority = resolvePolicyReviewerAuthority(config);
      if (authority.kind === "none") return authorityErrorResponse(authority);
      const approvals = listAllApprovals(config, workspaceId);
      const workspaceCounts = new Map<string, number>();
      for (const approval of approvals) {
        workspaceCounts.set(approval.workspaceId, (workspaceCounts.get(approval.workspaceId) ?? 0) + 1);
      }
      const workspaces = [...workspaceCounts.entries()]
        .map(([id, count]) => ({ workspaceId: id, count }))
        .sort((left, right) => left.workspaceId.localeCompare(right.workspaceId));
      const resolvedWorkspaceId = workspaceId ?? (workspaces.length === 1 ? workspaces[0].workspaceId : null);
      // A-001/K17-005: an app-tools call is NOT evidence the host mounted
      // anything. It records only that Kontrol advertised the renderer for
      // this call (renderer_requested), scoped to the calling principal and
      // reviewer context. app_connected evidence comes solely from an
      // authenticated Workspace App long-poll target; card_presented from a
      // real presentation receipt.
      if (resolvedWorkspaceId) {
        const callerReviewerContext = reviewerPresentationContextId(config, authority);
        config.approvalSurfaceEvents?.record(resolvedWorkspaceId, "renderer_requested", {
          authenticatedPrincipalId: config.connectionContext?.authenticatedPrincipalId ?? config.principalId,
          ...(callerReviewerContext ? { reviewerContextId: callerReviewerContext } : {}),
        });
      }
      const scopeSuffix = workspaces.length > 1 ? ` across ${workspaces.length} workspaces` : "";
      // K-001: report what this invocation can actually rely on. The iframe
      // this call returns exists only if the host mounted the renderer; the
      // surface state names the fallback when it did not.
      const surface = resolvedWorkspaceId
        ? approvalSurfaceProjection(config, resolvedWorkspaceId)
        : undefined;
      const surfaceNote = surface
        ? ` Approval surface for ${resolvedWorkspaceId}: ${approvalSurfaceSummary(surface)}`
        : " Approval surface: unknown (no single workspace context; approvals span multiple workspaces).";
      return {
        content: [{ type: "text" as const, text: `${approvals.length} pending approval(s)${scopeSuffix}.${surfaceNote}` }],
        structuredContent: {
          tool: "open_approval_center",
          approvals,
          count: approvals.length,
          workspaceId: resolvedWorkspaceId,
          workspaces,
          ...(surface ? {
            approvalSurface: {
              state: surface.state,
              reason: surface.reason,
              ...(surface.recovery ? { recovery: surface.recovery } : {}),
            },
          } : {}),
          summary: {
            status: "pending",
            count: approvals.length,
            workspaceId: resolvedWorkspaceId,
            workspaces,
            approvals,
          },
        },
        _meta: {
          tool: "open_approval_center",
          card: {
            tool: "open_approval_center",
            summary: { approvals, count: approvals.length, status: "pending", workspaceId: resolvedWorkspaceId, workspaces },
          },
        },
      };
    },
  );

  registerAppTool(
    server,
    "describe_effective_policy",
    {
      title: "Describe effective policy",
      description: "Explain, for one operation, whether policy allows it, denies it, or requires a human approval — including the matched rule, the covering grant and its scope/expiry, and whether a usable approval interface exists. Read-only: it never approves, denies, or mutates anything.",
      inputSchema: {
        workspaceId: z.string().min(1),
        workSessionId: z.string().optional().describe("Work session ID, when checking session-scoped grants."),
        tool: z.string().min(1),
        command: z.string().optional(),
        path: z.string().optional(),
      },
      outputSchema: {
        tool: z.string(),
        workSessionId: z.string().optional(),
        decision: z.enum(["allowed", "approval_required", "denied"]),
        matchedRule: z.object({
          source: z.string(),
          approvalKey: z.string(),
          pattern: z.string().optional(),
        }),
        grant: z.object({
          id: z.string(),
          scope: z.string(),
          scopeId: z.string(),
          expiresAt: z.string().optional(),
        }).nullable(),
        approvalInterface: z.object({
          available: z.boolean(),
          state: z.enum(["available", "registered_unverified", "delivery_pending", "presentation_confirmed", "unavailable", "unknown"]),
          reason: z.string(),
          recovery: z.string().optional(),
        }),
        notes: z.array(z.string()),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ workspaceId, workSessionId, tool, command, path }) => {
      const authority = resolvePolicyReviewerAuthority(config);
      if (authority.kind === "none") return authorityErrorResponse(authority);
      if (workSessionId && config.workSessions) {
        const targetSession = config.workSessions.get(workSessionId);
        if (!targetSession) {
          return { content: [{ type: "text" as const, text: `Work session ${workSessionId} not found.` }], isError: true };
        }
        if (targetSession.workspaceSessionId !== workspaceId) {
          return { content: [{ type: "text" as const, text: `Work session ${workSessionId} does not belong to workspace ${workspaceId}.` }], isError: true };
        }
      }
      const decision = config.policyEngine.evaluate(tool, path, workspaceId);
      const directPrincipalId = directPolicyPrincipal(workspaceId, {
        trustedOwnerContextId: config.connectionContext?.trustedOwnerContextId,
        principalId: config.connectionContext?.authenticatedPrincipalId ?? config.principalId,
      });
      const now = Date.now();
      const coveringGrant = config.policyEngine.listGrants().find((grant) => {
        if (grant.approvalKey !== decision.approvalKey) return false;
        if (grant.revokedAt) return false;
        if (grant.expiresAt && Date.parse(grant.expiresAt) <= now) return false;
        if (grant.scope === "workspace") {
          return grant.scopeId === workspaceId
            && (grant.principalId === directPrincipalId || (workSessionId !== undefined && grant.principalId === workSessionId));
        }
        if (grant.scope === "work_session") {
          return workSessionId !== undefined
            && grant.scopeId === workSessionId
            && (grant.principalId === workSessionId || grant.principalId === directPrincipalId);
        }
        return false;
      });
      const surface = approvalSurfaceProjection(config, workspaceId);
      const notes: string[] = [];
      if (decision.source === "default" && decision.mode === "ask") {
        notes.push("The secure baseline asks for approval on mutating tools when no explicit policy is configured.");
      }
      if (command !== undefined) {
        notes.push("Command previews in approval cards are redacted and may be truncated; the card states the truncation.");
      }
      const effectiveDecision = decision.mode === "allow"
        ? "allowed"
        : decision.mode === "deny"
          ? "denied"
          : coveringGrant
            ? "allowed"
            : "approval_required";
      if (coveringGrant) {
        notes.push(`Covered by an existing ${coveringGrant.scope} grant for ${coveringGrant.approvalKey}${coveringGrant.expiresAt ? ` (expires ${coveringGrant.expiresAt})` : " (no expiry)"}.`);
      }
      if (effectiveDecision === "approval_required") {
        notes.push(approvalSurfaceSummary(surface));
      }
      return {
        content: [{
          type: "text" as const,
          text: `${tool}: ${effectiveDecision} (rule ${decision.source}:${decision.approvalKey}${decision.matchedPattern ? ` / ${decision.matchedPattern}` : ""})${coveringGrant ? ` · grant ${coveringGrant.id}` : ""}`,
        }],
        structuredContent: {
          tool,
          ...(workSessionId ? { workSessionId } : {}),
          decision: effectiveDecision,
          matchedRule: {
            source: decision.source,
            approvalKey: decision.approvalKey,
            ...(decision.matchedPattern ? { pattern: decision.matchedPattern } : {}),
          },
          grant: coveringGrant
            ? {
              id: coveringGrant.id,
              scope: coveringGrant.scope,
              scopeId: coveringGrant.scopeId,
              ...(coveringGrant.expiresAt ? { expiresAt: coveringGrant.expiresAt } : {}),
            }
            : null,
          approvalInterface: {
            available: surface.state === "available" || surface.state === "presentation_confirmed",
            state: surface.state,
            reason: surface.reason,
            ...(surface.recovery ? { recovery: surface.recovery } : {}),
          },
          notes,
        },
      };
    },
  );

  registerAppTool(
    server,
    "list_pending_approvals",
    {
      title: "List pending approvals",
      description: "List tool-call approval requests awaiting human decision. Approved here, the blocked tool call proceeds; denied, it returns an error to the agent.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Filter by workspace session ID."),
      },
      outputSchema: {
        approvals: z.array(approvalCardSchema),
        count: z.number(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ workspaceId }) => {
      if (!isReviewer(config.principalRole)) {
        return {
          content: [{ type: "text" as const, text: "Forbidden: list_pending_approvals requires reviewer authority." }],
          isError: true,
        };
      }
      const authority = resolvePolicyReviewerAuthority(config);
      if (authority.kind === "none") return authorityErrorResponse(authority);
      const pending = listAllApprovals(config, workspaceId);

      return {
        content: [{ type: "text" as const, text: `${pending.length} pending approval(s).` }],
        structuredContent: {
          approvals: pending,
          count: pending.length,
        },
      };
    },
  );

  registerAppTool(
    server,
    "get_approval_status",
    {
      title: "Get approval status",
      description: "Read the exact status and one-shot consumption state of one approval request: pending, approved, denied, expired, or cancelled. Reviewer-only. Absence from list_pending_approvals alone never proves an outcome — query here instead of inferring it.",
      inputSchema: {
        approvalId: z.string().describe("Approval request ID from list_pending_approvals or open_approval_center."),
      },
      outputSchema: {
        approval: approvalStatusSchema,
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ approvalId }) => {
      if (!isReviewer(config.principalRole)) {
        return {
          content: [{ type: "text" as const, text: "Forbidden: get_approval_status requires reviewer authority." }],
          isError: true,
        };
      }
      const authority = resolvePolicyReviewerAuthority(config);
      if (authority.kind === "none") return authorityErrorResponse(authority);
      // K-REV-028A: compare the durable row's OWNERSHIP subject
      // (mcpOwnerContextId, what the enforcer recorded), not the decision
      // authority composition (v2:principal:<p>|review:<corr>), which was
      // never equal to the ownership string.
      const owner = liveOwner(config) ?? reviewerOwnerContextId(config);
      const forbidOtherConversation = {
        content: [{ type: "text" as const, text: "Forbidden: approval belongs to another conversation." }],
        isError: true as const,
      };
      const durable = config.approvalRequests?.get(approvalId);
      if (durable) {
        if (owner && durable.ownerContextId && durable.ownerContextId !== owner) return forbidOtherConversation;
        const resolution = (durable.resolution ?? {}) as {
          optionId?: string; effect?: "approve" | "deny" | "changes_requested";
          scope?: "once" | "work_session" | "workspace"; reviewerId?: string; reason?: string;
        };
        const approval = {
          approvalId: durable.approvalId,
          found: true as const,
          status: durable.status,
          consumed: durable.consumedAt != null,
          ...(durable.consumedAt ? { consumedAt: durable.consumedAt } : {}),
          ...(durable.resolvedAt ? { resolvedAt: durable.resolvedAt } : {}),
          ...(resolution.optionId ? { optionId: resolution.optionId } : {}),
          ...(resolution.effect ? { effect: resolution.effect } : {}),
          ...(resolution.scope ? { scope: resolution.scope } : {}),
          ...(resolution.reviewerId ? { reviewerId: resolution.reviewerId } : {}),
          ...(resolution.reason ? { reason: resolution.reason } : {}),
          workspaceId: durable.workspaceSessionId,
          ...(durable.workSessionId ? { workSessionId: durable.workSessionId } : {}),
          ...(durable.origin ? { origin: durable.origin } : {}),
        };
        return {
          content: [{ type: "text" as const, text: `Approval ${approvalId} is ${approval.status}${approval.consumed ? " (consumed)" : ""}.` }],
          structuredContent: { approval },
        };
      }
      const pending = config.policyEngine.getPendingApprovals().find((a) => a.id === approvalId);
      if (pending) {
        if (owner && pending.ownerContextId && pending.ownerContextId !== owner) return forbidOtherConversation;
        const approval = {
          approvalId: pending.id,
          found: true as const,
          status: "pending" as const,
          consumed: false,
          workspaceId: pending.workspaceId,
          ...(pending.workSessionId ? { workSessionId: pending.workSessionId } : {}),
          ...(pending.origin ? { origin: pending.origin } : {}),
        };
        return {
          content: [{ type: "text" as const, text: `Approval ${approvalId} is pending.` }],
          structuredContent: { approval },
        };
      }
      return {
        content: [{ type: "text" as const, text: `No approval record for ${approvalId}.` }],
        structuredContent: {
          approval: { approvalId, found: false as const, status: "unknown" as const, consumed: false },
        },
      };
    },
  );
}
