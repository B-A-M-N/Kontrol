/**
 * Policy enforcement for MCP workspace tool calls: the renderable
 * policy-blocked response, the shared enforcer invocation, and the canonical
 * policy path representation. Extracted verbatim from
 * src/mcp/workspace-server.ts (P1.3); the createMcpServer closures become
 * explicit module functions.
 */
import { relative, resolve, sep } from "node:path";
import type { WorkSessionId, WorkspaceId } from "../branded.js";
import type { PolicyInvocation } from "../policy-enforcement.js";
import { isPathInsideRoot } from "../roots.js";
import { authorizeWorkSessionAction } from "../work-session-action-guard.js";
import type { WorkSessionManager } from "../work-sessions.js";
import { resolvePolicyReviewerAuthority, reviewerPresentationContextId } from "../policy/reviewer-authority.js";
import { mcpRequestContext } from "./request-context.js";
import { mcpOwnerContextId } from "./owner-context.js";
import type { PolicyToolConfig } from "../policy/types.js";
import { shellTelemetrySync } from "../redaction.js";

export function directPolicyPrincipal(workspaceId: string, fallback?: {
  trustedOwnerContextId?: string;
  principalId?: string;
}): string {
  const context = mcpRequestContext.getStore();
  const trustedOwner = context?.trustedOwnerContextId?.trim() || fallback?.trustedOwnerContextId?.trim();
  if (trustedOwner) return trustedOwner;
  const authenticated = context?.principalId?.trim() || fallback?.principalId?.trim();
  if (authenticated) return authenticated;
  // Keep operation identity stable enough to reconnect exact approval cards,
  // while policy-tools rejects durable grants for this unauthenticated
  // workspace pseudoprincipal. Transport identity remains in ownerContextId.
  return `ephemeral-workspace:${workspaceId}`;
}

/**
 * P0.2: a policy-blocked result must remain renderable by the Workspace App.
 * The MCP `_meta.tool`/`_meta.card` envelope is the only contract the app can
 * use (see toolNameFromMeta()/isToolResultCard() in workspace-app.tsx), and it
 * is attached even when isError is true because the UI renders both blocked
 * and approval-pending cards from the same payload.
 */
export function policyFailureResponse(
  result: { allowed: boolean; approvalRequired?: boolean; approvalId?: string; decision?: { reason?: string } },
  deniedMessage: string,
  context: {
    tool: string;
    workspaceId: string;
    path?: string;
    command?: string;
  },
  /** K17-020: authoritative continuation projection for approval_required. */
  projection?: Pick<PolicyToolConfig, "approvalRequests">,
): {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
  _meta: { tool: string; card: Record<string, unknown> };
  structuredContent?: Record<string, unknown>;
} {
  if (result.approvalRequired && result.approvalId) {
    // K17-020: the caller receives an authoritative continuation projection —
    // exact operation identity, expiry, live presentation state, and the
    // recovery options — so neither the model nor the user has to guess
    // whether an approved operation is still pending execution.
    const approvalProjection = projection?.approvalRequests?.get(result.approvalId);
    const presentationProjection = projection?.approvalRequests?.getPresentation(result.approvalId);
    // K20-OBS-1: the card must carry the reviewer context identity THIS
    // connection's report/acknowledge calls must present — otherwise the
    // surface cannot discover the server-derived context and every
    // report_approval_presentation fails with `unauthorized`. The projection
    // type here is a narrow Pick; cast to the full config shape the authority
    // helpers read (they only touch connectionContext/ownerContextId/
    // globalRecoveryAllowed and approvalRequests).
    const derivedReviewerContextId = projection
      ? reviewerPresentationContextId(projection as unknown as PolicyToolConfig, resolvePolicyReviewerAuthority(projection as unknown as PolicyToolConfig))
      : undefined;
    const message = `Approval required. Approve ${result.approvalId} in the Kontrol review UI — call the open_approval_center tool to render the workspace approval center if this card is not visible — then retry this exact tool call with approvalResumeId set to ${result.approvalId}. The retry consumes the human decision without prompting again. If no approval surface renders, the same durable approval ${result.approvalId} is decidable through the owner-only local fallback (GET /api/owner/approvals, POST /api/owner/approvals/decision with owner authentication); the human decision there authorizes this exact operation.`;
    const card: Record<string, unknown> = {
      tool: context.tool,
      workspaceId: context.workspaceId,
      status: "approval_required",
      approvalId: result.approvalId,
      resumeArgument: "approvalResumeId",
      retryable: true,
      // Phase E: the host is never assumed to mount this card's widget (MCP
      // cannot force a native modal). Name the renderer entry point that
      // always surfaces the approval so the model/host can drive the reviewer
      // to the exact approval center instead of a dead end.
      rendererAction: "open_approval_center",
      // K17-020: authoritative continuation fields.
      operationIdentity: approvalProjection?.operationHash ?? undefined,
      ...(approvalProjection?.expiresAt ? { expiresAt: approvalProjection.expiresAt } : {}),
      ...(presentationProjection ? { presentationState: presentationProjection.state } : {}),
      ...(derivedReviewerContextId ? { reviewerContextId: derivedReviewerContextId } : {}),
      recoveryOptions: [
        "open_approval_center renderer (if the host mounted the approval iframe)",
        "owner fallback: GET /api/owner/approvals + POST /api/owner/approvals/decision (owner token)",
        "owner CLI: kontrol approvals decide <approvalId>",
      ],
      // K-003 path 3: independent owner fallback — same durable approval,
      // same authority module, never a bypass.
      ownerFallback: {
        list: "GET /api/owner/approvals",
        decide: "POST /api/owner/approvals/decision",
        takeover: "POST /api/owner/approvals/takeover",
        auth: "owner token",
      },
      summary: {
        status: "approval_required",
        approvalId: result.approvalId,
        rendererAction: "open_approval_center",
        command: context.command === undefined ? undefined : shellTelemetrySync(context.command).commandPreview,
      },
    };
    if (context.path !== undefined) card.path = context.path;
    if (context.command !== undefined) card.command = shellTelemetrySync(context.command).commandPreview;
    return {
      content: [{ type: "text", text: message }],
      isError: false,
      _meta: { tool: context.tool, card },
      structuredContent: {
        result: message,
        tool: context.tool,
        workspaceId: context.workspaceId,
        status: "approval_required",
        approvalId: result.approvalId,
        rendererAction: "open_approval_center",
        retryable: true,
        ...(context.tool === "apply_patch" ? { additions: 0, removals: 0, files: [] } : {}),
      },
    };
  }
  const decisionReason = result.decision?.reason?.trim();
  const errorCode = decisionReason?.match(/^([a-z0-9_]+):/)?.[1];
  const effectiveDeniedMessage = decisionReason ? `${deniedMessage} (${decisionReason})` : deniedMessage;
  const card: Record<string, unknown> = {
    tool: context.tool,
    workspaceId: context.workspaceId,
    status: "policy_denied",
    ...(errorCode ? { code: errorCode } : {}),
    ...(decisionReason ? { reason: decisionReason } : {}),
    summary: { status: "policy_denied", ...(errorCode ? { code: errorCode } : {}), command: context.command === undefined ? undefined : shellTelemetrySync(context.command).commandPreview },
  };
  if (context.path !== undefined) card.path = context.path;
  if (context.command !== undefined) card.command = shellTelemetrySync(context.command).commandPreview;
  return {
    content: [{ type: "text", text: effectiveDeniedMessage }],
    isError: true,
    _meta: { tool: context.tool, card },
    // Audit item 7: hosts that drop _meta.card still need the exact result
    // identity (tool, workspaceId, status) from structuredContent alone.
    structuredContent: {
      result: effectiveDeniedMessage,
      tool: context.tool,
      workspaceId: context.workspaceId,
      status: "policy_denied",
      ...(errorCode ? { code: errorCode } : {}),
      ...(decisionReason ? { reason: decisionReason } : {}),
    },
  };
}

/**
 * Policy enforcement for tool calls.
 * Returns the policy outcome. Direct MCP calls return approval_required
 * immediately; controlled ACP invocations may retain blocking semantics.
 *
 * Uses the shared enforcer so MCP and ACP share one code path, and records
 * approvals under the CANONICAL policy key (never a reconstructed key).
 */
export async function enforceToolPolicy(
  workSessions: ReturnType<typeof import("../work-sessions.js").createWorkSessionManager> | undefined,
  enforcer: import("../policy-enforcement.js").PolicyEnforcer,
  workspaceId: WorkspaceId,
  workSessionId: WorkSessionId | undefined,
  runId: string | undefined,
  tool: string,
  path: PolicyInvocation["path"],
  command: string | undefined,
  paths?: PolicyInvocation["paths"],
  approvalResumeId?: string,
  operationContent?: unknown,
  scheduledExecutionPolicy?: import("../work-session-action-guard.js").ScheduledExecutionPolicy,
): Promise<{ allowed: boolean; approvalRequired?: boolean; approvalId?: string }> {
  if (workSessions && workSessionId) {
    const sessionDecision = authorizeWorkSessionAction(workSessions, {
      workSessionId,
      tool,
      path: typeof path === "string" ? path : path?.relativePath,
      command,
      scheduledExecutionPolicy,
    });
    if (!sessionDecision.allowed) return { allowed: false };
  }
  const result = await enforcer.enforce({
    principalId: workSessionId ?? directPolicyPrincipal(workspaceId),
    principalRole: workSessionId ? "worker" : "client",
    workspaceId,
    workSessionId,
    ownerContextId: workSessionId
      ? workSessions?.get(workSessionId)?.ownerContextId
      : mcpOwnerContextId({
          trustedOwnerContextId: mcpRequestContext.getStore()?.trustedOwnerContextId,
          transportSessionId: mcpRequestContext.getStore()?.transportSessionId,
          mcpSessionId: mcpRequestContext.getStore()?.mcpSessionId,
          principalId: mcpRequestContext.getStore()?.principalId,
          stableClientId: mcpRequestContext.getStore()?.stableClientId,
        }),
    runId,
    tool,
    path,
    paths,
    command,
    operationContent,
    signal: mcpRequestContext.getStore()?.signal,
    mcpSessionId: mcpRequestContext.getStore()?.mcpSessionId,
    mcpRequestId: mcpRequestContext.getStore()?.mcpRequestId,
    onPolicyWaitStart: mcpRequestContext.getStore()?.onPolicyWaitStart,
    onPolicyWaitEnd: mcpRequestContext.getStore()?.onPolicyWaitEnd,
    // A direct MCP operation has no durable worker lifecycle to hold open, so
    // return approval_required immediately. Calls bound to a work session are
    // controlled worker operations and retain ACP-style blocking semantics.
    blockingApproval: Boolean(workSessionId),
    conversationId: mcpRequestContext.getStore()?.conversationId,
    approvalCorrelationId: mcpRequestContext.getStore()?.approvalCorrelationId,
    continuityCredentialGeneration: mcpRequestContext.getStore()?.continuityCredentialGeneration,
    // Explicit opaque operation-resume identity: when a retrying caller
    // echoes the approvalId from its approval_required card, verified
    // content adopts the original durable operation instead of prompting
    // again under a new reconnect fingerprint.
    approvalResumeId,
  });
  return result;
}

/**
 * Build the only path representation that may enter policy evaluation from an
 * MCP filesystem action. The lexical user path is retained only as the
 * relative display form; the absolute form has already passed workspace
 * resolution and symlink checks.
 */
export function canonicalPolicyPath(
  workspaceRoot: string,
  inputPath: string | undefined,
  resolvedPath?: string,
): NonNullable<PolicyInvocation["path"]> {
  const absolutePath = resolve(resolvedPath ?? workspaceRoot, resolvedPath ? "." : (inputPath ?? "."));
  const relativePath = isPathInsideRoot(absolutePath, workspaceRoot)
    ? (relative(workspaceRoot, absolutePath).split(sep).join("/") || ".")
    : (inputPath ?? absolutePath).replaceAll("\\", "/");
  return { relativePath, absolutePath };
}
