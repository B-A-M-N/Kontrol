import * as z from "zod/v4";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { DatabaseHandle } from "./db/client.js";
import type { EventStore } from "./event-log.js";
import type { PolicyEngine } from "./policy.js";
import type { ApprovalScope } from "./policy.js";
import type { PrincipalRole } from "./policy-enforcement.js";
import type { ApprovalRequestManager, ApprovalRequest } from "./approval-requests.js";
import type { ApprovalPresentationState } from "./approval-presentation.js";
import type { WorkSessionManager } from "./work-sessions.js";
import {
  workspaceAppCallableToolMeta,
  workspaceAppRenderToolMeta,
} from "./workspace-app-resource.js";
import { workspaceAppModelAndAppMeta } from "./bridge/shared.js";
import { mutationPrincipalId, runWithMutationReceipt, type MutationReceiptStore } from "./mutation-receipts.js";
import { mcpOwnerContextId } from "./mcp/owner-context.js";
import { directPolicyPrincipal } from "./mcp/tool-policy.js";
import { resolveReviewerAuthority, reviewerAuthorityErrorText, type ReviewerAuthority, type ReviewerAuthorityReason } from "./mcp/reviewer-authority.js";

export interface PolicyToolConfig {
  db?: DatabaseHandle;
  eventStore: EventStore;
  policyEngine: PolicyEngine;
  approvalRequests?: ApprovalRequestManager;
  workSessions?: WorkSessionManager;
  /**
   * The role of the caller presenting this MCP connection. Reviewer-only tools
   * (provide_policy_approval) are rejected unless the caller is a reviewer.
   * The worker (coding agent) must never be able to approve its own policy
   * prompts — possession of the agent adapter secret must not confer reviewer
   * authority.
   */
  principalRole?: PrincipalRole;
  principalId?: string;
  ownerContextId?: string;
  connectionContext?: import("./mcp/connection-context.js").ConnectionContext;
  mutationReceipts?: MutationReceiptStore;
  globalRecoveryAllowed?: boolean;
  /** Enforce the durable presentation gate on human decisions. Defaults to true; false is for isolated unit harnesses only. */
  requireApprovalPresentation?: boolean;
}

function isReviewer(role?: PrincipalRole): boolean {
  return role === "reviewer";
}

/**
 * Server-validated scope for a generic approval option. The option is the
 * authenticated grant breadth: an option that declares no scope authorizes
 * exactly one execution. Client-supplied scope is never consulted here —
 * resolve() independently rejects any requested scope the option does not
 * carry, so a broader durable grant cannot be smuggled through this path.
 */
export function genericApprovalScope(option: { scope?: "once" | "work_session" | "workspace" }): "once" | "work_session" | "workspace" {
  return option.scope ?? "once";
}

function liveOwner(config: PolicyToolConfig): string | undefined {
  return mcpOwnerContextId(config.connectionContext ?? {}) ?? config.ownerContextId;
}

function ownerPrincipalId(config: PolicyToolConfig): string | undefined {
  const owner = liveOwner(config);
  if (!owner) return undefined;
  const match = /^(?:v2:)?principal:([^|]+)\|/.exec(owner);
  return match ? match[1] : undefined;
}

function authorityErrorResponse(authority: { kind: "none"; reason: ReviewerAuthorityReason }) {
  return { content: [{ type: "text" as const, text: reviewerAuthorityErrorText(authority) }], isError: true as const };
}

function resolvePolicyReviewerAuthority(config: PolicyToolConfig): ReviewerAuthority {
  return resolveReviewerAuthority({
    principalRole: config.principalRole,
    connectionContext: config.connectionContext,
    ownerContextId: config.ownerContextId,
    globalRecoveryAllowed: config.globalRecoveryAllowed,
  });
}

function isGlobalRecoveryAuthority(authority: ReviewerAuthority): boolean {
  // The central resolver already accounts for explicit global grants. A
  // stateful session with no owner is not itself proof of global authority.
  return authority.kind === "global_recovery";
}

/**
 * Durable owner scope for reviewer tools, resolved through the central
 * reviewer-authority resolver. A denied authority has no owner (callers deny
 * first); an explicit global authority has no owner (the intentional global
 * surface).
 */
function reviewerOwnerContextId(config: PolicyToolConfig): string | undefined {
  const authority = resolvePolicyReviewerAuthority(config);
  return authority.kind === "none" ? undefined : authority.ownerContextId;
}

/**
 * Durable reviewer identity used to bind approval presentation and
 * acknowledgement. This is always derived from server-validated authority;
 * the client may echo it back but can never choose it.
 */
function reviewerPresentationContextId(
  config: PolicyToolConfig,
  authority: ReviewerAuthority,
): string | undefined {
  const explicit = config.connectionContext?.reviewerContextId?.trim();
  if (explicit) return explicit;
  if (authority.kind === "stateless_scoped") return authority.reviewContextId;
  if (authority.kind === "global_recovery") return `global-recovery:${authority.principalId}`;
  if (authority.kind === "stateful") {
    return authority.ownerContextId ?? `stateful-reviewer:${authority.mcpSessionId}`;
  }
  return undefined;
}

/**
 * Server-side presentation gate for human approval decisions. A decision is
 * accepted only when the durable presentation row proves this exact card was
 * rendered to and acknowledged by this reviewer context: same approval,
 * workspace, reviewer context, delivery correlation, presentation correlation
 * and UI generation, and not expired. The UI's disabled button is never the
 * authorization boundary.
 */
function presentationGateDenial(
  config: PolicyToolConfig,
  authority: ReviewerAuthority,
  approvalId: string,
  approvalWorkspaceId: string,
  presented: { workspaceId?: string; uiGeneration?: string; deliveryCorrelationId?: string; presentationCorrelationId?: string },
) {
  if (config.requireApprovalPresentation === false || !config.approvalRequests) return undefined;
  const deny = (text: string, reason: "missing" | "stale" | "unauthorized" | "unpresented") => {
    config.approvalRequests?.recordPresentationAttempt(approvalId, reason);
    return {
      content: [{ type: "text" as const, text: `Decision rejected: ${text}` }],
      structuredContent: { status: "rejected" as const, approvalId, reason },
      isError: true as const,
    };
  };
  const presentation = config.approvalRequests.getPresentation(approvalId);
  if (!presentation) return deny("the approval has no durable presentation record.", "missing");
  if (presentation.state === "expired") return deny("the approval presentation expired.", "stale");
  if (presentation.state === "presentation_unavailable") return deny("the approval could not be presented to a reviewer.", "unpresented");
  if (presentation.state !== "acknowledged") return deny(`the approval card has not been presented and acknowledged (state ${presentation.state}).`, "unpresented");
  const expectedReviewerContextId = reviewerPresentationContextId(config, authority);
  if (!expectedReviewerContextId || presentation.reviewerContextId !== expectedReviewerContextId) {
    return deny("the approval was presented to another reviewer context.", "unauthorized");
  }
  if (!presented.workspaceId || presented.workspaceId !== approvalWorkspaceId) return deny("the decision does not bind the approval's workspace.", "unauthorized");
  if (!presented.uiGeneration || presented.uiGeneration !== presentation.uiGeneration) return deny("the decision does not bind the acknowledged UI generation.", "stale");
  if (!presented.deliveryCorrelationId || presented.deliveryCorrelationId !== presentation.deliveryCorrelationId) return deny("the decision does not bind the current delivery correlation.", "stale");
  if (!presented.presentationCorrelationId || presented.presentationCorrelationId !== presentation.presentationCorrelationId) return deny("the decision does not bind the current presentation correlation.", "stale");
  return undefined;
}

function approvalPresentationProjection(config: PolicyToolConfig, approvalId: string) {
  const authority = resolvePolicyReviewerAuthority(config);
  const reviewerContextId = authority.kind === "none"
    ? undefined
    : reviewerPresentationContextId(config, authority);
  const presentation = config.approvalRequests?.getPresentation(approvalId);
  return {
    state: (presentation?.state ?? "pending") as ApprovalPresentationState,
    ...(reviewerContextId ? { reviewerContextId } : {}),
    ...(presentation?.deliveryCorrelationId ? { deliveryCorrelationId: presentation.deliveryCorrelationId } : {}),
    ...(presentation?.deliveryRequestedAt ? { deliveryRequestedAt: presentation.deliveryRequestedAt } : {}),
    ...(presentation?.presentedAt ? { presentedAt: presentation.presentedAt } : {}),
    ...(presentation?.presentationCorrelationId ? { presentationCorrelationId: presentation.presentationCorrelationId } : {}),
    ...(presentation?.uiGeneration ? { uiGeneration: presentation.uiGeneration } : {}),
    ...(presentation?.acknowledgedAt ? { acknowledgedAt: presentation.acknowledgedAt } : {}),
    ...(presentation?.decisionCommittedAt ? { decisionCommittedAt: presentation.decisionCommittedAt } : {}),
    ...(presentation?.expiredAt ? { expiredAt: presentation.expiredAt } : {}),
    ...(presentation?.unavailableReason ? { unavailableReason: presentation.unavailableReason } : {}),
    ...(presentation?.updatedAt ? { updatedAt: presentation.updatedAt } : {}),
  };
}

function approvalOwnedByAnotherContext(
  config: PolicyToolConfig,
  authority: ReviewerAuthority,
  approvalOwnerContextId?: string,
): boolean {
  if (!approvalOwnerContextId) return false;
  if (isGlobalRecoveryAuthority(authority)) return false;
  const reviewerOwner = authority.kind === "none" ? undefined : authority.ownerContextId;
  return !reviewerOwner || approvalOwnerContextId !== reviewerOwner;
}

/**
 * Capability-aware grant authorization:
 * - Denied authority never owns any grant.
 * - Explicit global-recovery capability may manage grants across scopes.
 * - A scoped reviewer sees and manages ONLY grants within its own trusted
 *   ownerContextId scope (or work-session grants belonging to that exact
 *   ownerContextId). Same principal with a different scoped context is denied.
 */
function grantAuthorizedForAuthority(
  config: PolicyToolConfig,
  authority: ReviewerAuthority,
  grant: { principalId: string; scope: string; scopeId: string },
): boolean {
  if (authority.kind === "none") return false;
  if (isGlobalRecoveryAuthority(authority)) return true;
  const scopedOwner = authority.ownerContextId;
  if (!scopedOwner) return false;
  if (grant.principalId === scopedOwner) return true;
  if (grant.scope === "work_session") {
    return config.workSessions?.get(grant.scopeId)?.ownerContextId === scopedOwner;
  }
  return false;
}

function runAtomicPersistence<T>(config: PolicyToolConfig, fn: () => T): T {
  if (config.db) {
    return config.db.sqlite.transaction(fn)();
  }
  return fn();
}

function workspaceAppCallableMeta() {
  return workspaceAppCallableToolMeta();
}

function registerMutationPolicyTool(
  server: McpServer,
  name: string,
  definition: unknown,
  config: PolicyToolConfig,
  handler: (input: any) => Promise<unknown> | unknown,
): void {
  registerAppTool(server, name as any, definition as any, (async (input: any) => {
    const { clientMutationId, ...request } = input as { clientMutationId?: string } & Record<string, unknown>;
    return runWithMutationReceipt({
      store: config.mutationReceipts,
      principalId: [mutationPrincipalId(config.principalId, config.principalRole), liveOwner(config)].filter(Boolean).join("|owner:"),
      operation: name,
      clientMutationId,
      request,
      execute: () => handler(input),
    });
  }) as any);
}

const approvalOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  effect: z.enum(["approve", "deny", "changes_requested"]),
  scope: z.enum(["once", "work_session", "workspace"]).optional(),
});

/**
 * Lifecycle classification for a pending approval. A direct MCP approval
 * returns `approval_required` immediately, so ZERO live waiters is its normal
 * shape — it is still awaiting a human decision, not orphaned. Only a direct
 * operation whose reattachment window has actually elapsed (no retry arrived
 * in time) is an abandoned operation.
 */
export type ApprovalLifecycleState =
  | "pending_human_approval"
  | "detached_live_waiter"
  | "abandoned_operation";

function approvalLifecycleState(approval: {
  workSessionId?: string;
  origin?: "direct_mcp" | "work_session";
  liveWaiterCount: number;
  reattachDeadline?: string;
}): ApprovalLifecycleState {
  const nowIso = new Date().toISOString();
  const blocking = approval.origin === "work_session" || Boolean(approval.workSessionId);
  if (blocking) {
    // Work-session approvals park their caller; a missing live waiter there
    // genuinely means the waiting invocation detached.
    return approval.liveWaiterCount > 0 ? "pending_human_approval" : "detached_live_waiter";
  }
  if (approval.reattachDeadline && approval.reattachDeadline <= nowIso) return "abandoned_operation";
  return "pending_human_approval";
}

/** Exact per-approval status contract. Unlike the pending-only list tools,
 * this reports terminal state (approved/denied/expired/cancelled) and
 * one-shot consumption, so reviewers never infer an outcome from absence. */
export const approvalStatusSchema = z.object({
  approvalId: z.string(),
  found: z.boolean(),
  status: z.enum(["pending", "approved", "denied", "expired", "cancelled", "unknown"]),
  consumed: z.boolean(),
  consumedAt: z.string().optional(),
  resolvedAt: z.string().optional(),
  optionId: z.string().optional(),
  effect: z.enum(["approve", "deny", "changes_requested"]).optional(),
  scope: z.enum(["once", "work_session", "workspace"]).optional(),
  reviewerId: z.string().optional(),
  reason: z.string().optional(),
  workspaceId: z.string().optional(),
  workSessionId: z.string().optional(),
  origin: z.enum(["direct_mcp", "work_session"]).optional(),
});

const approvalPresentationSchema = z.object({
  state: z.enum(["pending", "delivery_pending", "presented", "acknowledged", "decision_committed", "expired", "presentation_unavailable"]),
  reviewerContextId: z.string().optional(),
  deliveryCorrelationId: z.string().optional(),
  deliveryRequestedAt: z.string().optional(),
  presentedAt: z.string().optional(),
  presentationCorrelationId: z.string().optional(),
  uiGeneration: z.string().optional(),
  acknowledgedAt: z.string().optional(),
  decisionCommittedAt: z.string().optional(),
  expiredAt: z.string().optional(),
  unavailableReason: z.string().optional(),
  updatedAt: z.string().optional(),
});

/** Canonical approval-card contract shared by list/open tools and the UI. */
export const approvalCardSchema = z.object({
  id: z.string(),
  approvalId: z.string(),
  kind: z.string(),
  workspaceId: z.string(),
  workspaceSessionId: z.string(),
  workSessionId: z.string().optional(),
  runId: z.string().optional(),
  agentId: z.string().optional(),
  tool: z.string(),
  title: z.string(),
  description: z.string().optional(),
  risk: z.string().optional(),
  path: z.string().optional(),
  command: z.string().optional(),
  commandSha256: z.string().optional(),
  commandLength: z.number().optional(),
  previewTruncated: z.boolean().optional(),
  origin: z.enum(["direct_mcp", "work_session"]).optional(),
  conversationId: z.string().optional(),
  ownerContextId: z.string().optional(),
  orphanedAt: z.string().optional(),
  reattachDeadline: z.string().optional(),
  liveWaiterCount: z.number(),
  state: z.enum(["pending_human_approval", "detached_live_waiter", "abandoned_operation"]),
  requestedAt: z.string(),
  createdAt: z.string(),
  expiresAt: z.string().optional(),
  options: z.array(approvalOptionSchema),
  presentation: approvalPresentationSchema.optional(),
});

function policyApprovalToCard(a: ReturnType<PolicyEngine["getPendingApprovals"]>[number]) {
  const liveWaiterCount = a.liveWaiterId ? 1 : 0;
  return {
    id: a.id,
    approvalId: a.id,
    kind: "tool",
    workspaceId: a.workspaceId,
    workspaceSessionId: a.workspaceId,
    workSessionId: a.workSessionId,
    runId: a.runId,
    agentId: a.agentId,
    tool: a.tool,
    title: `Approve ${a.tool}`,
    path: a.path,
    command: a.command,
    commandSha256: a.commandDigest,
    commandLength: a.commandLength,
    previewTruncated: a.commandLength !== undefined && a.command !== undefined && a.commandLength > a.command.length,
    origin: a.origin,
    conversationId: a.conversationId,
    ownerContextId: a.ownerContextId,
    orphanedAt: a.orphanedAt,
    reattachDeadline: a.reattachDeadline,
    liveWaiterCount,
    state: approvalLifecycleState({
      workSessionId: a.workSessionId,
      origin: a.origin,
      liveWaiterCount,
      reattachDeadline: a.reattachDeadline,
    }),
    requestedAt: a.requestedAt,
    createdAt: a.requestedAt,
    expiresAt: a.expiresAt,
    options: a.options ?? [],
  };
}

function genericApprovalToCard(a: ApprovalRequest) {
  const liveWaiterCount = a.liveWaiterCount ?? 0;
  return {
    id: a.approvalId,
    approvalId: a.approvalId,
    kind: a.kind,
    workspaceId: a.workspaceSessionId,
    workspaceSessionId: a.workspaceSessionId,
    workSessionId: a.workSessionId,
    runId: a.runId,
    agentId: a.agentId,
    tool: a.tool ?? a.kind,
    title: a.title,
    description: a.description,
    risk: a.risk,
    path: a.path,
    command: a.command,
    commandSha256: (a as { commandDigest?: string }).commandDigest,
    commandLength: (a as { commandLength?: number }).commandLength,
    previewTruncated: (a as { commandLength?: number }).commandLength !== undefined && a.command !== undefined && (a as { commandLength?: number }).commandLength! > a.command.length,
    origin: a.origin,
    conversationId: a.conversationId,
    ownerContextId: a.ownerContextId,
    orphanedAt: a.orphanedAt,
    reattachDeadline: a.reattachDeadline,
    liveWaiterCount,
    state: approvalLifecycleState({
      workSessionId: a.workSessionId,
      origin: a.origin,
      liveWaiterCount,
      reattachDeadline: a.reattachDeadline,
    }),
    requestedAt: a.createdAt,
    createdAt: a.createdAt,
    expiresAt: a.expiresAt,
    options: a.options,
  };
}

function listAllApprovals(config: PolicyToolConfig, workspaceId?: string) {
  const authority = resolvePolicyReviewerAuthority(config);
  const all = [
    ...config.policyEngine.getPendingApprovals(workspaceId).map(policyApprovalToCard),
    ...(config.approvalRequests?.listPending(workspaceId)
      .filter((request) => request.kind !== "tool")
      .map(genericApprovalToCard) ?? []),
  ];
  const globallyAuthorized = isGlobalRecoveryAuthority(authority);
  const owner = authority.kind === "none" ? undefined : authority.ownerContextId;
  const scoped = globallyAuthorized ? all : owner ? all.filter((approval) => {
    const candidate = approval as { ownerContextId?: string };
    return candidate.ownerContextId === owner;
  }) : [];
  return scoped.map((approval) => ({
    ...approval,
    presentation: approvalPresentationProjection(config, approval.approvalId),
  }));
}

/**
 * Mark delivery pending (when not already tracked) and project canonical
 * approval-presentation metadata for an outbound `approval.open` native-surface
 * action. Derived strictly from server-validated reviewer authority and the
 * shared `ApprovalPresentationStore`.
 */
export function resolveApprovalPresentationForNativeSurface(
  config: PolicyToolConfig,
  approvalId: string,
  fallbackWorkspaceId?: string,
): import("./native-surface/projector.js").ApprovalPresentationMetadata | undefined {
  const authority = resolvePolicyReviewerAuthority(config);
  if (authority.kind === "none") return undefined;
  const pending = config.policyEngine.getPendingApprovals().find((candidate) => candidate.id === approvalId);
  const durable = config.approvalRequests?.get(approvalId);
  const workspaceId = pending?.workspaceId ?? durable?.workspaceSessionId ?? fallbackWorkspaceId;
  if (!workspaceId) return undefined;
  const approvalOwnerContextId = pending?.ownerContextId ?? durable?.ownerContextId;
  if (approvalOwnedByAnotherContext(config, authority, approvalOwnerContextId)) {
    return undefined;
  }
  const existing = config.approvalRequests?.getPresentation(approvalId);
  const presentation = existing?.deliveryCorrelationId
    ? existing
    : (config.approvalRequests?.markDeliveryPending(approvalId, workspaceId) ?? existing);
  const reviewerContextId = reviewerPresentationContextId(config, authority);
  return {
    workspaceId,
    ...(reviewerContextId ? { reviewerContextId } : {}),
    ...(presentation?.deliveryCorrelationId ? { deliveryCorrelationId: presentation.deliveryCorrelationId } : {}),
    ...(presentation?.presentationCorrelationId ? { presentationCorrelationId: presentation.presentationCorrelationId } : {}),
    ...(presentation?.uiGeneration ? { uiGeneration: presentation.uiGeneration } : {}),
    state: presentation?.state ?? "pending",
    presentationRequired: config.requireApprovalPresentation !== false,
  };
}

/** Shared server-side authority for `report_approval_presentation` and `kontrol.approval.present`. */
export function reportApprovalPresentationAuthority(
  config: PolicyToolConfig,
  input: {
    approvalId: string;
    workspaceId: string;
    reviewerContextId: string;
    uiGeneration: string;
    deliveryCorrelationId: string;
  },
) {
  const { approvalId, workspaceId, reviewerContextId, uiGeneration, deliveryCorrelationId } = input;
  if (!isReviewer(config.principalRole)) {
    return {
      content: [{ type: "text" as const, text: "Forbidden: report_approval_presentation requires reviewer authority." }],
      isError: true as const,
    };
  }
  const authority = resolvePolicyReviewerAuthority(config);
  if (authority.kind === "none") return authorityErrorResponse(authority);
  if (!config.approvalRequests) {
    return {
      content: [{ type: "text" as const, text: "Approval presentation storage is unavailable." }],
      isError: true as const,
    };
  }
  const expectedReviewerContextId = reviewerPresentationContextId(config, authority);
  if (!expectedReviewerContextId || reviewerContextId !== expectedReviewerContextId) {
    return {
      content: [{ type: "text" as const, text: "Forbidden: approval presentation belongs to another reviewer context." }],
      structuredContent: { status: "rejected" as const, approvalId, reason: "unauthorized" as const },
      isError: true as const,
    };
  }
  const pending = config.policyEngine.getPendingApprovals().find((candidate) => candidate.id === approvalId);
  const durable = config.approvalRequests.get(approvalId);
  const approvalOwnerContextId = pending?.ownerContextId ?? durable?.ownerContextId;
  if (approvalOwnedByAnotherContext(config, authority, approvalOwnerContextId)) {
    return {
      content: [{ type: "text" as const, text: "Forbidden: approval belongs to another conversation." }],
      structuredContent: { status: "rejected" as const, approvalId, reason: "unauthorized" as const },
      isError: true as const,
    };
  }
  const result = config.approvalRequests.reportPresentation({
    approvalId,
    workspaceSessionId: workspaceId,
    reviewerContextId,
    uiGeneration,
    deliveryCorrelationId,
  });
  if (!result.ok) {
    return {
      content: [{ type: "text" as const, text: result.message }],
      structuredContent: {
        status: "rejected" as const,
        approvalId,
        reason: result.reason,
        ...(result.presentation ? { presentation: approvalPresentationProjection(config, approvalId) } : {}),
      },
      isError: true as const,
    };
  }
  return {
    content: [{ type: "text" as const, text: `Approval ${approvalId} presentation recorded.` }],
    structuredContent: {
      status: "presented" as const,
      approvalId,
      presentation: approvalPresentationProjection(config, approvalId),
    },
  };
}

/** Shared server-side authority for `acknowledge_approval_presentation` and `kontrol.approval.acknowledge`. */
export function acknowledgeApprovalPresentationAuthority(
  config: PolicyToolConfig,
  input: {
    approvalId: string;
    workspaceId: string;
    reviewerContextId: string;
    uiGeneration: string;
    deliveryCorrelationId: string;
    presentationCorrelationId: string;
  },
) {
  const { approvalId, workspaceId, reviewerContextId, uiGeneration, deliveryCorrelationId, presentationCorrelationId } = input;
  if (!isReviewer(config.principalRole)) {
    return {
      content: [{ type: "text" as const, text: "Forbidden: acknowledge_approval_presentation requires reviewer authority." }],
      isError: true as const,
    };
  }
  const authority = resolvePolicyReviewerAuthority(config);
  if (authority.kind === "none") return authorityErrorResponse(authority);
  if (!config.approvalRequests) {
    return {
      content: [{ type: "text" as const, text: "Approval presentation storage is unavailable." }],
      isError: true as const,
    };
  }
  const pending = config.policyEngine.getPendingApprovals().find((candidate) => candidate.id === approvalId);
  const durable = config.approvalRequests.get(approvalId);
  const knownApproval = pending ?? durable;
  if (!knownApproval) {
    const result = config.approvalRequests.acknowledgePresentation({
      approvalId,
      workspaceSessionId: workspaceId,
      reviewerContextId,
      uiGeneration,
      deliveryCorrelationId,
      presentationCorrelationId,
    });
    return {
      content: [{ type: "text" as const, text: result.ok ? "Approval acknowledged." : result.message }],
      structuredContent: {
        status: result.ok ? "acknowledged" as const : "rejected" as const,
        approvalId,
        ...(!result.ok ? { reason: result.reason } : {}),
      },
      isError: !result.ok,
    };
  }
  const expectedReviewerContextId = reviewerPresentationContextId(config, authority);
  if (!expectedReviewerContextId || reviewerContextId !== expectedReviewerContextId) {
    config.approvalRequests.recordPresentationAttempt(approvalId, "unauthorized");
    return {
      content: [{ type: "text" as const, text: "Forbidden: approval presentation belongs to another reviewer context." }],
      structuredContent: { status: "rejected" as const, approvalId, reason: "unauthorized" as const },
      isError: true as const,
    };
  }
  const approvalOwnerContextId = pending?.ownerContextId ?? durable?.ownerContextId;
  if (approvalOwnedByAnotherContext(config, authority, approvalOwnerContextId)) {
    config.approvalRequests.recordPresentationAttempt(approvalId, "unauthorized");
    return {
      content: [{ type: "text" as const, text: "Forbidden: approval belongs to another conversation." }],
      structuredContent: { status: "rejected" as const, approvalId, reason: "unauthorized" as const },
      isError: true as const,
    };
  }
  const result = config.approvalRequests.acknowledgePresentation({
    approvalId,
    workspaceSessionId: workspaceId,
    reviewerContextId,
    uiGeneration,
    deliveryCorrelationId,
    presentationCorrelationId,
  });
  if (!result.ok) {
    return {
      content: [{ type: "text" as const, text: result.message }],
      structuredContent: {
        status: "rejected" as const,
        approvalId,
        reason: result.reason,
        ...(result.presentation ? { presentation: approvalPresentationProjection(config, approvalId) } : {}),
      },
      isError: true as const,
    };
  }
  return {
    content: [{ type: "text" as const, text: `Approval ${approvalId} presentation acknowledged.` }],
    structuredContent: {
      status: "acknowledged" as const,
      approvalId,
      presentation: approvalPresentationProjection(config, approvalId),
    },
  };
}

/** Shared server-side authority for `provide_policy_approval` and native-surface approval decisions. */
export function providePolicyApprovalAuthority(
  config: PolicyToolConfig,
  input: {
    approvalId: string;
    decision?: string;
    optionIndex?: number;
    scope?: ApprovalScope;
    reason?: string;
    workspaceId?: string;
    uiGeneration?: string;
    deliveryCorrelationId?: string;
    presentationCorrelationId?: string;
  },
) {
  const {
    approvalId,
    scope,
    reason,
    workspaceId: presentedWorkspaceId,
    uiGeneration,
    deliveryCorrelationId,
    presentationCorrelationId,
  } = input;
  // SERVER-SIDE ROLE CHECK: reviewer-only tool. The worker (coding agent)
  // must not be able to self-approve its own blocked tool calls, and
  // automated WebUI reviewer connections cannot grant policy approvals (P1-8).
  if (!isReviewer(config.principalRole)) {
    return {
      content: [{ type: "text" as const, text: "Forbidden: provide_policy_approval requires reviewer authority." }],
      isError: true as const,
    };
  }
  if (config.connectionContext?.webuiAutomation === true || config.connectionContext?.authSource === "webui_reviewer_token") {
    return {
      content: [{ type: "text" as const, text: "Forbidden: automated WebUI reviewer cannot issue policy approvals." }],
      isError: true as const,
    };
  }
  const authority = resolvePolicyReviewerAuthority(config);
  if (authority.kind === "none") return authorityErrorResponse(authority);

  const pending = config.policyEngine.getPendingApprovals();
  const match = pending.find((a) => a.id === approvalId);

  let decision = input.decision;
  if (!decision && input.optionIndex !== undefined) {
    const options = match?.options ?? config.approvalRequests?.get(approvalId)?.options ?? [];
    const indexed = options[input.optionIndex - 1];
    if (!indexed) {
      return {
        content: [{ type: "text" as const, text: `Option index ${input.optionIndex} is out of range for approval ${approvalId}.` }],
        isError: true as const,
      };
    }
    decision = indexed.id;
  }
  if (!decision) {
    return {
      content: [{ type: "text" as const, text: `Approval ${approvalId} requires a decision or optionIndex.` }],
      isError: true as const,
    };
  }

  if (!match) {
    const generic = config.approvalRequests?.get(approvalId);
    if (generic?.status === "pending") {
      if (approvalOwnedByAnotherContext(config, authority, generic.ownerContextId)) {
        return { content: [{ type: "text" as const, text: "Forbidden: approval belongs to another conversation." }], isError: true as const };
      }
      const gateDenied = presentationGateDenial(config, authority, approvalId, generic.workspaceSessionId, { workspaceId: presentedWorkspaceId, uiGeneration, deliveryCorrelationId, presentationCorrelationId });
      if (gateDenied) return gateDenied;
      const option = generic.options.find((candidate) => candidate.id === decision);
      if (!option) {
        return {
          content: [{ type: "text" as const, text: `Decision "${decision}" is not one of the options for approval ${approvalId}.` }],
          isError: true as const,
        };
      }
      if (option && option.effect === "changes_requested") {
        const resolved = config.approvalRequests?.resolve(approvalId, {
          status: "denied",
          optionId: decision,
          effect: option.effect,
          reviewerId: config.principalId ?? "reviewer",
          reason: reason ?? "Changes requested",
        });
        config.eventStore.appendEvent({
          type: "approval.resolved",
          sessionId: generic.workSessionId ?? generic.workspaceSessionId,
          payload: { approvalId, kind: generic.kind, decision: "changes_requested", optionId: decision, effect: option.effect, status: resolved?.status ?? "denied", reason, ownerContextId: reviewerOwnerContextId(config) },
        });
        return {
          content: [{ type: "text" as const, text: `Decision recorded: ${decision} for approval ${approvalId}.` }],
          structuredContent: { status: "recorded", approvalId },
        };
      }
      const approve = option.effect === "approve";
      const resolved = config.approvalRequests?.resolve(approvalId, {
        status: approve ? "approved" : "denied",
        optionId: decision,
        effect: option.effect,
        scope: approve ? genericApprovalScope(option) : undefined,
        reviewerId: config.principalId ?? "reviewer",
        reason,
      });
      config.eventStore.appendEvent({
        type: "approval.resolved",
        sessionId: generic.workSessionId ?? generic.workspaceSessionId,
        payload: {
          approvalId,
          kind: generic.kind,
          decision: approve ? "approve" : "deny",
          optionId: decision,
          effect: option?.effect,
          scope: approve ? genericApprovalScope(option) : undefined,
          reviewerId: config.principalId ?? "reviewer",
          status: resolved?.status ?? (approve ? "approved" : "denied"),
          reason,
        },
      });
      return {
        content: [{ type: "text" as const, text: `Decision recorded: ${decision} for approval ${approvalId}.` }],
        structuredContent: { status: "recorded", approvalId },
      };
    }
    return {
      content: [{ type: "text" as const, text: `Approval "${approvalId}" not found.` }],
      isError: true as const,
    };
  }
  if (approvalOwnedByAnotherContext(config, authority, match.ownerContextId)) {
    return { content: [{ type: "text" as const, text: "Forbidden: approval belongs to another conversation." }], isError: true as const };
  }
  const policyGateDenied = presentationGateDenial(config, authority, approvalId, match.workspaceId, { workspaceId: presentedWorkspaceId, uiGeneration, deliveryCorrelationId, presentationCorrelationId });
  if (policyGateDenied) return policyGateDenied;
  if (decision !== "approve" && decision !== "approve_session" && decision !== "approve_workspace" && decision !== "deny") {
    return {
      content: [{ type: "text" as const, text: `Decision "${decision}" is not valid for policy approval ${approvalId}.` }],
      isError: true as const,
    };
  }
  const authorizedOptions = match.options ?? [];
  const authorizedOption = authorizedOptions.find((option) => option.id === decision);
  if (authorizedOptions.length > 0) {
    const expectedEffect = decision === "deny" ? "deny" : "approve";
    const expectedScope = decision === "approve_session"
      ? "work_session"
      : decision === "approve_workspace"
        ? "workspace"
        : "once";
    if (!authorizedOption
      || (authorizedOption.effect ?? expectedEffect) !== expectedEffect
      || (authorizedOption.scope ?? expectedScope) !== expectedScope) {
      return {
        content: [{ type: "text" as const, text: `Decision "${decision}" is not one of the server-authorized options for approval ${approvalId}.` }],
        isError: true as const,
      };
    }
  } else if (
    decision === "approve_workspace"
    || decision === "approve_session"
  ) {
    return {
      content: [{ type: "text" as const, text: `Decision "${decision}" requires authoritative option metadata; legacy optionless approvals permit only one-shot "approve" or "deny".` }],
      isError: true as const,
    };
  }
  if ((decision === "approve_session" || scope === "work_session") && !match.workSessionId) {
    return {
      content: [{ type: "text" as const, text: "This approval has no work session; approve once or choose a workspace grant explicitly." }],
      isError: true as const,
    };
  }
  if (match.workSessionId && (decision === "approve_session" || scope === "work_session") && config.workSessions) {
    const sessionWorkspace = config.workSessions.get(match.workSessionId)?.workspaceSessionId;
    if (sessionWorkspace === undefined || sessionWorkspace !== match.workspaceId) {
      return {
        content: [{ type: "text" as const, text: "This approval's work session does not belong to its workspace; the work-session decision is not available." }],
        isError: true as const,
      };
    }
  }
  const approvalScope: ApprovalScope = authorizedOption?.scope
    ?? (decision === "approve_session"
      ? "work_session"
      : decision === "approve_workspace"
        ? "workspace"
        : "once");
  if (approvalScope === "workspace" && /^(?:transport|ephemeral-workspace):/.test(match.principalId)) {
    return {
      content: [{ type: "text" as const, text: "A durable workspace grant requires a stable authenticated principal. This request is transport-scoped; approve it once or authenticate with a stable principal." }],
      isError: true as const,
    };
  }
  runAtomicPersistence(config, () => {
    if (decision !== "deny" && match.approvalKey) {
      config.policyEngine.recordApproval(
        match.principalId,
        match.approvalKey,
        approvalScope,
        { workspaceId: match.workspaceId, workSessionId: match.workSessionId },
        "reviewer",
      );
    }
    config.policyEngine.resolvePending(
      approvalId,
      decision === "deny" ? "denied" : "approved",
      reason,
      { scope: approvalScope, optionId: decision },
    );
    config.eventStore.appendEvent({
      type: "policy.approval.provided",
      sessionId: match.workSessionId ?? match.workspaceId,
      payload: {
        approvalId,
        decision: decision === "deny" ? "deny" : "approve",
        optionId: decision,
        authorizedOptionScope: authorizedOption?.scope,
        authorizedOptionEffect: authorizedOption?.effect,
        scope: approvalScope,
        reason,
        ownerContextId: reviewerOwnerContextId(config),
      },
    });
  });

  return {
    content: [{ type: "text" as const, text: `Decision recorded: ${decision} for approval ${approvalId}.` }],
    structuredContent: { status: "recorded", approvalId },
  };
}

/**
 * Shared server-side authority for cancelling a pending approval without
 * converting cancellation into a policy denial.
 *
 * Enforces the exact same reviewer role, non-automated WebUI check,
 * owner-context isolation, and ApprovalPresentationStore gate, then resolves
 * with `status: "cancelled"`, `optionId: null`, `effect: null`, and NO grant.
 */
export function cancelPolicyApprovalAuthority(
  config: PolicyToolConfig,
  input: {
    approvalId: string;
    reason?: string;
    workspaceId?: string;
    uiGeneration?: string;
    deliveryCorrelationId?: string;
    presentationCorrelationId?: string;
  },
) {
  const {
    approvalId,
    reason,
    workspaceId: presentedWorkspaceId,
    uiGeneration,
    deliveryCorrelationId,
    presentationCorrelationId,
  } = input;
  if (!isReviewer(config.principalRole)) {
    return {
      content: [{ type: "text" as const, text: "Forbidden: cancelling an approval requires reviewer authority." }],
      isError: true as const,
    };
  }
  if (config.connectionContext?.webuiAutomation === true || config.connectionContext?.authSource === "webui_reviewer_token") {
    return {
      content: [{ type: "text" as const, text: "Forbidden: automated WebUI reviewer cannot cancel policy approvals." }],
      isError: true as const,
    };
  }
  const authority = resolvePolicyReviewerAuthority(config);
  if (authority.kind === "none") return authorityErrorResponse(authority);

  const pending = config.policyEngine.getPendingApprovals();
  const match = pending.find((a) => a.id === approvalId);
  if (!match) {
    const generic = config.approvalRequests?.get(approvalId);
    if (generic?.status === "pending") {
      if (approvalOwnedByAnotherContext(config, authority, generic.ownerContextId)) {
        return { content: [{ type: "text" as const, text: "Forbidden: approval belongs to another conversation." }], isError: true as const };
      }
      const gateDenied = presentationGateDenial(config, authority, approvalId, generic.workspaceSessionId, {
        workspaceId: presentedWorkspaceId,
        uiGeneration,
        deliveryCorrelationId,
        presentationCorrelationId,
      });
      if (gateDenied) return gateDenied;
      runAtomicPersistence(config, () => {
        config.approvalRequests?.resolve(approvalId, {
          status: "cancelled",
          reviewerId: config.principalId ?? "reviewer",
          reason: reason ?? "Cancelled by reviewer",
        });
        config.eventStore.appendEvent({
          type: "approval.cancelled",
          sessionId: generic.workSessionId ?? generic.workspaceSessionId,
          payload: {
            approvalId,
            kind: generic.kind,
            decision: "cancel",
            status: "cancelled",
            optionId: null,
            effect: null,
            reviewerId: config.principalId ?? "reviewer",
            reason: reason ?? "Cancelled by reviewer",
            ownerContextId: reviewerOwnerContextId(config),
          },
        });
      });
      return {
        content: [{ type: "text" as const, text: `Approval ${approvalId} cancelled.` }],
        structuredContent: { status: "cancelled", approvalId },
      };
    }
    return {
      content: [{ type: "text" as const, text: `Approval "${approvalId}" not found.` }],
      isError: true as const,
    };
  }

  if (approvalOwnedByAnotherContext(config, authority, match.ownerContextId)) {
    return { content: [{ type: "text" as const, text: "Forbidden: approval belongs to another conversation." }], isError: true as const };
  }
  const policyGateDenied = presentationGateDenial(config, authority, approvalId, match.workspaceId, {
    workspaceId: presentedWorkspaceId,
    uiGeneration,
    deliveryCorrelationId,
    presentationCorrelationId,
  });
  if (policyGateDenied) return policyGateDenied;

  runAtomicPersistence(config, () => {
    // Deliberately record NO policy grant and NO optionId/effect.
    config.policyEngine.resolvePending(
      approvalId,
      "cancelled",
      reason ?? "Cancelled by reviewer",
    );
    config.eventStore.appendEvent({
      type: "policy.approval.cancelled",
      sessionId: match.workSessionId ?? match.workspaceId,
      payload: {
        approvalId,
        decision: "cancel",
        status: "cancelled",
        optionId: null,
        effect: null,
        reason: reason ?? "Cancelled by reviewer",
        ownerContextId: reviewerOwnerContextId(config),
      },
    });
  });

  return {
    content: [{ type: "text" as const, text: `Approval ${approvalId} cancelled.` }],
    structuredContent: { status: "cancelled", approvalId },
  };
}

/**
 * MCP tools for policy approval workflow.
 *
 * The WebUI (or any client) uses these to:
 *   1. List pending tool-call approvals
 *   2. Submit an approval decision (approve / approve-for-session / deny)
 *
 * When a decision is submitted, it emits a policy.approval.provided event
 * that resolves the blocked tool call's waiter.
 */
export function registerPolicyTools(
  server: McpServer,
  config: PolicyToolConfig,
): void {
  const approvalCenterMeta = workspaceAppRenderToolMeta();

  registerAppTool(
    server,
    "open_approval_center",
    {
      title: "Open approval center",
      description: "Render all pending Kontrol approval requests in an actionable iframe.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Filter by workspace session ID."),
      },
      outputSchema: {
        // P0: hosts that drop _meta.card must still see the complete approval
        // payload; tool + summary mirror the card envelope here.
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
        // Explicit workspace binding: the workspace this center is scoped to,
        // or null when pending approvals span several workspaces (or none
        // exist). Never inferred by the client.
        workspaceId: z.string().nullable(),
        // The global chooser projection: every workspace that currently has
        // pending approvals, with its count. Lets a reviewer pick a workspace
        // when approvals span more than one instead of silently binding one.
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
      // An explicit filter binds that exact workspace; otherwise a single
      // populated workspace binds itself and an ambiguous set stays null so
      // the client offers the chooser instead of guessing.
      const resolvedWorkspaceId = workspaceId ?? (workspaces.length === 1 ? workspaces[0].workspaceId : null);
      const scopeSuffix = workspaces.length > 1 ? ` across ${workspaces.length} workspaces` : "";
      return {
        content: [{ type: "text" as const, text: `${approvals.length} pending approval(s)${scopeSuffix}.` }],
        structuredContent: {
          tool: "open_approval_center",
          approvals,
          count: approvals.length,
          workspaceId: resolvedWorkspaceId,
          workspaces,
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
          reason: z.string(),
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
      const approvalInterfaceAvailable = true;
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
            available: approvalInterfaceAvailable,
            reason: approvalInterfaceAvailable
              ? "The approval center (open_approval_center) and the pending-approvals entry point are always reachable."
              : "No approval interface is available; escalate to an operator instead of proceeding.",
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
      const owner = reviewerOwnerContextId(config);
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
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { status: z.string(), approvalId: z.string() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    config,
    async ({ approvalId, decision, scope, reason, workspaceId: presentedWorkspaceId, uiGeneration, deliveryCorrelationId, presentationCorrelationId }) =>
      providePolicyApprovalAuthority(config, {
        approvalId,
        decision,
        scope,
        reason,
        workspaceId: presentedWorkspaceId,
        uiGeneration,
        deliveryCorrelationId,
        presentationCorrelationId,
      }),
  );

  registerAppTool(
    server,
    "list_policy_grants",
    {
      title: "List policy grants",
      description: "List durable effective policy approvals. Reviewer-only; scope filters are optional.",
      inputSchema: {
        scope: z.enum(["work_session", "workspace"]).optional(),
        scopeId: z.string().min(1).optional(),
        workspaceId: z.string().min(1).optional().describe("Return effective workspace grants and work-session grants for this workspace, in bounded pages."),
        afterId: z.string().min(1).optional().describe("Cursor from the previous workspace-scoped grant page."),
        limit: z.number().int().min(1).max(200).optional(),
      },
      outputSchema: { grants: z.array(z.object({
        id: z.string(), principalId: z.string(), scope: z.string(), scopeId: z.string(), approvalKey: z.string(), createdAt: z.string(), expiresAt: z.string().optional(), reviewerId: z.string().optional(),
      })), nextCursor: z.string().optional() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ scope, scopeId, workspaceId, afterId, limit }) => {
      const authority = resolvePolicyReviewerAuthority(config);
      if (authority.kind === "none") return authorityErrorResponse(authority);
      const scopedOwner = authority.ownerContextId;
      if (workspaceId) {
        if (scope || scopeId) {
          return { content: [{ type: "text" as const, text: "Workspace-scoped grant listing cannot be combined with scope filters." }], isError: true };
        }
        const page = config.policyEngine.listGrantsForWorkspace(workspaceId, afterId, limit, scopedOwner, ownerPrincipalId(config));
        const grants = page.grants.filter((grant) => grantAuthorizedForAuthority(config, authority, grant));
        return {
          content: [{ type: "text" as const, text: `${grants.length} effective policy grant(s) in this page.` }],
          structuredContent: { grants, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
        };
      }
      if (afterId) {
        return { content: [{ type: "text" as const, text: "afterId requires workspaceId." }], isError: true };
      }
      const grants = config.policyEngine.listGrants(scope as ApprovalScope | undefined, scopeId)
        .filter((grant) => grantAuthorizedForAuthority(config, authority, grant));
      return { content: [{ type: "text" as const, text: `${grants.length} effective policy grant(s).` }], structuredContent: { grants } };
    },
  );

  registerMutationPolicyTool(
    server,
    "revoke_policy_grant",
    {
      title: "Revoke policy grant",
      description:
        "Revoke EXACTLY ONE durable policy approval by its grant id (the id returned by list_policy_grants). "
        + "Other grants in the same scope are untouched. To revoke every grant in a scope at once, use "
        + "revoke_policy_grants instead. Reviewer-only.",
      inputSchema: {
        grantId: z.string().min(1).describe("Exact grant id from list_policy_grants."),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { status: z.string(), grantId: z.string() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    config,
    async ({ grantId }) => {
      // 1. Load the exact grant.
      const grant = config.policyEngine.listGrants().find((candidate) => candidate.id === grantId);
      // 2. Resolve the calling reviewer's authority.
      const authority = resolvePolicyReviewerAuthority(config);
      if (authority.kind === "none") return authorityErrorResponse(authority);
      if (!grant) {
        return { content: [{ type: "text" as const, text: `Unknown or already-revoked policy grant: ${grantId}.` }], isError: true };
      }
      // 3-4. Verify ownership or global-recovery authority and scope boundaries.
      if (!grantAuthorizedForAuthority(config, authority, grant)) {
        return { content: [{ type: "text" as const, text: "Forbidden: policy grant is outside this reviewer's authorized scope." }], isError: true };
      }
      // 5-6. Persist the revocation and append its audit event atomically.
      runAtomicPersistence(config, () => {
        config.policyEngine.revokeGrant(grantId);
        config.eventStore.appendEvent({
          type: "policy.grants.revoked",
          sessionId: grant.scopeId,
          payload: {
            scope: grant.scope,
            scopeId: grant.scopeId,
            grantId,
            principalId: grant.principalId,
            ownerContextId: authority.ownerContextId,
            exact: true,
          },
        });
      });
      // 7. Return an authoritative result.
      return {
        content: [{ type: "text" as const, text: `Revoked policy grant ${grantId} (${grant.scope}:${grant.scopeId}).` }],
        structuredContent: { status: "revoked", grantId },
      };
    },
  );

  registerMutationPolicyTool(
    server,
    "revoke_policy_grants",
    {
      title: "Revoke policy grants (bulk)",
      description:
        "BULK: revoke ALL durable policy approvals for an exact work session or workspace scope — every grant, "
        + "every principal, every approval key in that scope. For a single grant, use revoke_policy_grant with "
        + "the grant id. Reviewer-only.",
      inputSchema: {
        scope: z.enum(["work_session", "workspace"]),
        scopeId: z.string().min(1),
        clientMutationId: z.string().min(1).max(200).optional(),
      },
      outputSchema: { status: z.string(), scope: z.string(), scopeId: z.string() },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    config,
    async ({ scope, scopeId }) => {
      const authority = resolvePolicyReviewerAuthority(config);
      if (authority.kind === "none") return authorityErrorResponse(authority);
      const grants = config.policyEngine.listGrants(scope as ApprovalScope | undefined, scopeId);
      if (grants.some((grant) => !grantAuthorizedForAuthority(config, authority, grant))) {
        return { content: [{ type: "text" as const, text: "Forbidden: scope contains grants outside this reviewer's authorized scope." }], isError: true };
      }
      runAtomicPersistence(config, () => {
        config.policyEngine.revokeScope(scope as ApprovalScope, scopeId);
        config.eventStore.appendEvent({
          type: "policy.grants.revoked",
          sessionId: scopeId,
          payload: { scope, scopeId, bulk: true, ownerContextId: authority.ownerContextId },
        });
      });
      return { content: [{ type: "text" as const, text: `Revoked ${scope} policy grants for ${scopeId}.` }], structuredContent: { status: "revoked", scope, scopeId } };
    },
  );
}
