/**
 * Shared types, Zod schemas, card projection helpers, and mutation wrapper
 * for Kontrol's policy approval authority.
 */
import * as z from "zod/v4";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ApprovalRequest, ApprovalRequestManager } from "../approval-requests.js";
import type { DatabaseHandle } from "../db/client.js";
import type { EventStore } from "../event-log.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import { mcpOwnerContextId } from "../mcp/owner-context.js";
import { mutationPrincipalId, runWithMutationReceipt, type MutationReceiptStore } from "../mutation-receipts.js";
import type { PolicyEngine } from "../policy.js";
import type { PrincipalRole } from "../policy-enforcement.js";
import type { WorkSessionManager } from "../work-sessions.js";

export interface PolicyToolConfig {
  db?: DatabaseHandle;
  eventStore: EventStore;
  policyEngine: PolicyEngine;
  approvalRequests?: ApprovalRequestManager;
  workSessions?: WorkSessionManager;
  principalRole?: PrincipalRole;
  principalId?: string;
  ownerContextId?: string;
  connectionContext?: ConnectionContext;
  mutationReceipts?: MutationReceiptStore;
  globalRecoveryAllowed?: boolean;
  requireApprovalPresentation?: boolean;
  /** K-001: live approval-attention targets (Workspace App long-polls). */
  approvalAttentionTargets?: { hasLiveTarget(workspaceSessionId: string): boolean };
  /** K-001: durable observed Workspace App surface activity. */
  approvalSurfaceEvents?: import("../approval-surface.js").ApprovalSurfaceEventStore;
}

export function genericApprovalScope(
  option: { scope?: "once" | "work_session" | "workspace" },
): "once" | "work_session" | "workspace" {
  return option.scope ?? "once";
}

export function liveOwner(config: PolicyToolConfig): string | undefined {
  return mcpOwnerContextId(config.connectionContext ?? {}) ?? config.ownerContextId;
}

export function runAtomicPersistence<T>(config: PolicyToolConfig, fn: () => T): T {
  if (config.db) {
    return config.db.sqlite.transaction(fn)();
  }
  return fn();
}

export function registerMutationPolicyTool(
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

export const approvalOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  effect: z.enum(["approve", "deny", "changes_requested"]),
  scope: z.enum(["once", "work_session", "workspace"]).optional(),
});

export type ApprovalLifecycleState =
  | "pending_human_approval"
  | "detached_live_waiter"
  | "abandoned_operation";

export function approvalLifecycleState(approval: {
  workSessionId?: string;
  origin?: "direct_mcp" | "work_session";
  liveWaiterCount: number;
  reattachDeadline?: string;
}): ApprovalLifecycleState {
  const nowIso = new Date().toISOString();
  const blocking = approval.origin === "work_session" || Boolean(approval.workSessionId);
  if (blocking) {
    return approval.liveWaiterCount > 0 ? "pending_human_approval" : "detached_live_waiter";
  }
  if (approval.reattachDeadline && approval.reattachDeadline <= nowIso) return "abandoned_operation";
  return "pending_human_approval";
}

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

export const approvalPresentationSchema = z.object({
  state: z.enum(["pending", "delivery_pending", "presented", "acknowledged", "decision_committed", "expired", "presentation_unavailable", "recovery_exhausted"]),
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

export function policyApprovalToCard(a: ReturnType<PolicyEngine["getPendingApprovals"]>[number]) {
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

export function genericApprovalToCard(a: ApprovalRequest) {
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
