/**
 * Authorized bounded subtask delegation MCP tool (R-003, F-001, F-004, F-005, F-018, F-020, F-025..F-027).
 */
import * as z from "zod/v4";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "../../bridge/context.js";
import { isReviewer, livePrincipalId, workspaceAppModelAndAppMeta } from "../../bridge/shared.js";
import { createDelegationAuthority } from "../delegation-authority.js";
import type { ParticipantStore } from "../store.js";
import { resolvePrincipalAuthorizedWorkspaces } from "../workspace-authority.js";
import { participantErrorResponse, resolveCallerParticipant } from "./shared.js";

export function registerParticipantDelegationTools(
  server: McpServer,
  config: BridgeConfig,
  store: ParticipantStore,
): void {
  const delegation = config.db
    ? createDelegationAuthority({
        db: config.db,
        participants: store,
        workSessions: config.workSessions,
        eventStore: config.eventStore,
        agentRegistry: config.agentRegistry,
      })
    : undefined;

  registerAppTool(
    server,
    "delegate_subtask",
    {
      title: "Delegate bounded child subtask",
      description: "Create an authorized, root-budget-, concurrency-, and deadline-bounded child work session assigned to an approved target participant, persisting full immutable task text and canonical execution reservation.",
      inputSchema: {
        parentWorkSessionId: z.string().min(1),
        task: z.string().min(1),
        targetParticipantId: z.string().min(1),
        delegatingParticipantId: z.string().min(1).optional(),
        completionPolicy: z.enum(["agent_completion", "reviewer_approval_required", "webui_approval_required"]).optional(),
        baselineSnapshotKind: z.string().min(1).optional(),
        baselineSnapshotRef: z.string().min(1).optional(),
        clientMutationId: z.string().min(1).max(128).optional(),
        maxDepth: z.number().int().min(0).max(8).optional(),
        maxSubtasks: z.number().int().min(1).max(32).optional(),
        maxConcurrentSubtasks: z.number().int().min(1).max(16).optional(),
        maxRuntimeMs: z.number().int().min(10_000).max(86_400_000).optional(),
        rootDeadlineAt: z.string().min(1).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input) => {
      if (!delegation) {
        return participantErrorResponse(new Error("Delegation authority requires a SQLite-backed Kontrol runtime."));
      }
      try {
        const hasTransportParticipant = Boolean(config.connectionContext?.authenticatedParticipant || config.connectionContext?.participantAuthError);
        const delegatingAsParticipant = hasTransportParticipant || Boolean(input.delegatingParticipantId);
        let caller: { participantId: string; trustedTransportAuthenticated: true } | undefined;
        if (delegatingAsParticipant) {
          caller = resolveCallerParticipant(config, store, {
            participantId: input.delegatingParticipantId,
          });
        }
        const operatorPrincipal = !delegatingAsParticipant && isReviewer(config.principalRole) && !config.connectionContext?.webuiAutomation
          ? (livePrincipalId(config) ?? config.principalId ?? "reviewer")
          : undefined;

        const parentSession = config.workSessions.get(input.parentWorkSessionId);
        const principalWorkspaces = resolvePrincipalAuthorizedWorkspaces(
          config.workspaces,
          parentSession?.workspaceSessionId ?? "",
          config.connectionContext,
        ).principalAuthorizedWorkspaceIds;

        const result = delegation.delegateSubtask({
          parentWorkSessionId: input.parentWorkSessionId,
          task: input.task,
          targetParticipantId: input.targetParticipantId,
          delegatingParticipantId: caller?.participantId,
          trustedTransportAuthenticated: caller?.trustedTransportAuthenticated,
          operatorReviewerPrincipalId: operatorPrincipal,
          completionPolicy: input.completionPolicy,
          baselineSnapshotKind: input.baselineSnapshotKind,
          baselineSnapshotRef: input.baselineSnapshotRef,
          clientMutationId: input.clientMutationId,
          rootDeadlineAt: input.rootDeadlineAt,
          principalAuthorizedWorkspaceIds: principalWorkspaces,
          budget: {
            ...(input.maxDepth !== undefined ? { maxDepth: input.maxDepth } : {}),
            ...(input.maxSubtasks !== undefined ? { maxSubtasks: input.maxSubtasks } : {}),
            ...(input.maxConcurrentSubtasks !== undefined ? { maxConcurrentSubtasks: input.maxConcurrentSubtasks } : {}),
            ...(input.maxRuntimeMs !== undefined ? { maxRuntimeMs: input.maxRuntimeMs } : {}),
          },
        });
        return {
          content: [{
            type: "text" as const,
            text: `Delegated child work session ${result.childWorkSessionId} (depth=${result.delegationDepth}, assignment=${result.assignmentId}) to participant ${result.assignedParticipantId}.`,
          }],
          structuredContent: { ok: true, ...result },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );
}
