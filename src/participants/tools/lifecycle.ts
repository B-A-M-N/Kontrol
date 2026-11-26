/**
 * Participant liveness, pull-task claiming (returning full execution envelope),
 * bounded lease renewal, continuation claiming/acknowledgement, hardened
 * cancellation acknowledgement, and graceful leave MCP tools
 * (R-003, F-001, F-005, F-007, F-014, F-020, F-022, F-023).
 */
import * as z from "zod/v4";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { BridgeConfig } from "../../bridge/context.js";
import { workspaceAppModelAndAppMeta } from "../../bridge/shared.js";
import { listPendingCancellationIntentsForParticipant } from "../../review-workflow/cancellation-quiescence.js";
import {
  acknowledgeParticipantContinuation,
  claimParticipantContinuation,
} from "../continuation-bridge.js";
import type { ParticipantStore } from "../store.js";
import { ParticipantError } from "../types.js";
import { resolvePrincipalAuthorizedWorkspaces } from "../workspace-authority.js";
import { participantErrorResponse, resolveCallerParticipant } from "./shared.js";

export function registerParticipantLifecycleTools(
  server: McpServer,
  config: BridgeConfig,
  store: ParticipantStore,
): void {
  registerAppTool(
    server,
    "participant_heartbeat",
    {
      title: "Renew participant heartbeat",
      description: "Renew liveness lease for an approved federated participant authenticated strictly via transport headers. Also returns any pending durable cancellation intents for this participant.",
      inputSchema: {
        participantId: z.string().min(1).optional(),
        ttlSeconds: z.number().int().min(15).max(3600).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ participantId, ttlSeconds }) => {
      try {
        const caller = resolveCallerParticipant(config, store, { participantId });
        const participant = store.heartbeat({
          participantId: caller.participantId,
          trustedTransportAuthenticated: true,
          ttlSeconds,
        });
        const pendingCancellationIntents = config.db
          ? listPendingCancellationIntentsForParticipant(config.db, caller.participantId)
          : [];
        return {
          content: [{ type: "text" as const, text: `Heartbeat renewed for ${participant.participantId} until ${participant.leaseExpiresAt}.${pendingCancellationIntents.length ? ` ${pendingCancellationIntents.length} pending cancellation intent(s).` : ""}` }],
          structuredContent: { ok: true, participant, pendingCancellationIntents },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );

  registerAppTool(
    server,
    "claim_assigned_task",
    {
      title: "Claim assigned work-session task",
      description: "Pull-transport claim for an approved federated participant holding effective task:execute capability; returns the complete immutable ParticipantExecutionEnvelope bound to the canonical work session with lease clamped to assignment and root deadlines.",
      inputSchema: {
        participantId: z.string().min(1).optional(),
        workSessionId: z.string().min(1).optional(),
        workspaceId: z.string().min(1).optional(),
        leaseMs: z.number().int().min(10_000).max(3_600_000).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input) => {
      try {
        const caller = resolveCallerParticipant(config, store, { participantId: input.participantId });
        const targetWorkspaceId = input.workspaceId
          ?? (input.workSessionId ? config.workSessions.get(input.workSessionId)?.workspaceSessionId : undefined);
        const principalWorkspaces = resolvePrincipalAuthorizedWorkspaces(
          config.workspaces,
          targetWorkspaceId ?? "",
          config.connectionContext,
        ).principalAuthorizedWorkspaceIds;

        const claimed = store.claimAssignedTask({
          participantId: caller.participantId,
          trustedTransportAuthenticated: true,
          workSessionId: input.workSessionId,
          workspaceId: input.workspaceId,
          leaseMs: input.leaseMs,
          principalAuthorizedWorkspaceIds: principalWorkspaces,
        });
        if (!claimed) {
          return {
            content: [{ type: "text" as const, text: "No assigned tasks available to claim." }],
            structuredContent: { ok: true, claimed: false },
          };
        }
        config.eventStore.appendEvent({
          type: "participant.task.claimed",
          sessionId: claimed.workSessionId,
          payload: {
            participantId: caller.participantId,
            assignmentId: claimed.claim.assignmentId,
            executionGeneration: claimed.claim.executionGeneration,
            workSessionId: claimed.workSessionId,
            workspaceSessionId: claimed.workspaceSessionId,
            taskSha256: claimed.envelope.taskSha256,
            continuityKind: claimed.envelope.continuityKind,
            leaseExpiresAt: claimed.claim.leaseExpiresAt,
          },
        });
        return {
          content: [{ type: "text" as const, text: `Claimed work session ${claimed.workSessionId} (assignment ${claimed.envelope.assignmentId}, gen=${claimed.claim.executionGeneration}) for participant ${caller.participantId}.` }],
          structuredContent: {
            ok: true,
            claimed: true,
            workSessionId: claimed.workSessionId,
            workspaceSessionId: claimed.workspaceSessionId,
            claim: claimed.claim,
            envelope: claimed.envelope,
          },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );

  registerAppTool(
    server,
    "renew_participant_task_lease",
    {
      title: "Renew participant task execution lease",
      description: "Renew an active execution lease for an exact (workSessionId, assignmentId, executionGeneration), clamped strictly to assignmentDeadline and rootDeadlineAt. Refused on revocation, cancellation, supersession, or expired deadline.",
      inputSchema: {
        workSessionId: z.string().min(1),
        assignmentId: z.string().min(1),
        executionGeneration: z.number().int().min(1),
        leaseMs: z.number().int().min(10_000).max(3_600_000).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input) => {
      try {
        const caller = resolveCallerParticipant(config, store);
        const session = config.workSessions.get(input.workSessionId);
        const principalWorkspaces = resolvePrincipalAuthorizedWorkspaces(
          config.workspaces,
          session?.workspaceSessionId ?? "",
          config.connectionContext,
        ).principalAuthorizedWorkspaceIds;
        const claim = store.renewTaskLease({
          participantId: caller.participantId,
          workSessionId: input.workSessionId,
          assignmentId: input.assignmentId,
          executionGeneration: input.executionGeneration,
          leaseMs: input.leaseMs,
          principalAuthorizedWorkspaceIds: principalWorkspaces,
        });
        return {
          content: [{ type: "text" as const, text: `Renewed lease for ${claim.assignmentId} (gen=${claim.executionGeneration}) until ${claim.leaseExpiresAt}.` }],
          structuredContent: { ok: true, claim },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );

  registerAppTool(
    server,
    "claim_participant_continuation",
    {
      title: "Claim participant review continuation",
      description: "Claim a durable review continuation from Kontrol's canonical ContinuationManager after changes_requested feedback, before acknowledging it to advance executionGeneration.",
      inputSchema: {
        workSessionId: z.string().min(1),
        continuationId: z.string().min(1).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input) => {
      try {
        if (!config.db) throw new ParticipantError("Database unavailable.", "conflict", 409);
        const caller = resolveCallerParticipant(config, store);
        const session = config.workSessions.get(input.workSessionId);
        const principalWorkspaces = resolvePrincipalAuthorizedWorkspaces(
          config.workspaces,
          session?.workspaceSessionId ?? "",
          config.connectionContext,
        ).principalAuthorizedWorkspaceIds;
        const claimed = claimParticipantContinuation(
          {
            db: config.db,
            continuationManager: config.continuationManager,
            workSessions: config.workSessions,
            agentRegistry: config.agentRegistry,
            eventStore: config.eventStore,
          },
          {
            participantId: caller.participantId,
            workSessionId: input.workSessionId,
            continuationId: input.continuationId,
            principalAuthorizedWorkspaceIds: principalWorkspaces,
          },
        );
        return {
          content: [{ type: "text" as const, text: `Claimed continuation ${claimed.continuation.id} (${claimed.continuityKind}) for work session ${input.workSessionId}.` }],
          structuredContent: { ok: true, ...claimed },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );

  registerAppTool(
    server,
    "acknowledge_participant_continuation",
    {
      title: "Acknowledge participant continuation and advance execution generation",
      description: "Atomically acknowledge an exact continuationId on the current (assignmentId, executionGeneration), advancing to executionGeneration + 1, admitting a new canonical dispatch attempt, fencing the prior generation, and returning the updated ParticipantExecutionEnvelope.",
      inputSchema: {
        workSessionId: z.string().min(1),
        assignmentId: z.string().min(1),
        executionGeneration: z.number().int().min(1),
        continuationId: z.string().min(1),
        leaseMs: z.number().int().min(10_000).max(3_600_000).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input) => {
      try {
        if (!config.db) throw new ParticipantError("Database unavailable.", "conflict", 409);
        const caller = resolveCallerParticipant(config, store);
        const session = config.workSessions.get(input.workSessionId);
        const principalWorkspaces = resolvePrincipalAuthorizedWorkspaces(
          config.workspaces,
          session?.workspaceSessionId ?? "",
          config.connectionContext,
        ).principalAuthorizedWorkspaceIds;
        const acked = acknowledgeParticipantContinuation(
          {
            db: config.db,
            continuationManager: config.continuationManager,
            workSessions: config.workSessions,
            agentRegistry: config.agentRegistry,
            eventStore: config.eventStore,
          },
          {
            participantId: caller.participantId,
            workSessionId: input.workSessionId,
            assignmentId: input.assignmentId,
            executionGeneration: input.executionGeneration,
            continuationId: input.continuationId,
            leaseMs: input.leaseMs,
            principalAuthorizedWorkspaceIds: principalWorkspaces,
          },
        );
        return {
          content: [{ type: "text" as const, text: `Acknowledged continuation ${acked.continuation.id}: advanced executionGeneration ${acked.previousExecutionGeneration} -> ${acked.executionGeneration} (${acked.continuityKind}).` }],
          structuredContent: { ok: true, ...acked },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );

  registerAppTool(
    server,
    "acknowledge_participant_cancellation",
    {
      title: "Acknowledge participant task cancellation",
      description: "Affirmatively confirm that a federated participant has stopped execution on a cancelling work session by presenting exact (workSessionId, assignmentId, executionGeneration, cancellationIntentId, terminationReceiptId). Fails closed without fallback on any mismatch or missing evidence.",
      inputSchema: {
        workSessionId: z.string().min(1),
        assignmentId: z.string().min(1),
        executionGeneration: z.number().int().min(1),
        cancellationIntentId: z.string().min(1),
        terminationReceiptId: z.string().min(1),
        participantId: z.string().min(1).optional(),
        reason: z.string().max(300).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ workSessionId, assignmentId, executionGeneration, cancellationIntentId, terminationReceiptId, participantId, reason }) => {
      try {
        const caller = resolveCallerParticipant(config, store, { participantId, allowDraining: true });
        if (!config.reviewWorkflow.acknowledgeParticipantCancellation) {
          // F-014: NEVER fall back to generic finalizeCancellation()!
          throw new ParticipantError(
            "Canonical participant cancellation acknowledgement authority is unavailable.",
            "conflict",
            409,
          );
        }
        const result = config.reviewWorkflow.acknowledgeParticipantCancellation({
          sessionId: workSessionId,
          participantId: caller.participantId,
          assignmentId,
          executionGeneration,
          cancellationIntentId,
          terminationReceiptId,
          reason,
        });
        return {
          content: [{ type: "text" as const, text: `Cancellation confirmed for work session ${workSessionId}; status=${result.status} (receipt=${result.terminationReceiptId}).` }],
          structuredContent: { ok: true, workSessionId, ...result },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );

  registerAppTool(
    server,
    "leave_participation",
    {
      title: "Leave federated participation",
      description: "Gracefully drain or exit orchestration participation for an authenticated participant.",
      inputSchema: {
        participantId: z.string().min(1).optional(),
        reason: z.string().max(300).optional(),
      },
      _meta: workspaceAppModelAndAppMeta(),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ participantId, reason }) => {
      try {
        const caller = resolveCallerParticipant(config, store, { participantId, allowDraining: true });
        const participant = store.leave({
          participantId: caller.participantId,
          trustedTransportAuthenticated: true,
          reason,
        });
        config.eventStore.appendEvent({
          type: "participant.left",
          sessionId: caller.participantId,
          payload: { participantId: caller.participantId, status: participant.enrollmentStatus, reason },
        });
        return {
          content: [{ type: "text" as const, text: `Participant ${caller.participantId} transitioned to ${participant.enrollmentStatus}.` }],
          structuredContent: { ok: true, participant },
        };
      } catch (error) {
        return participantErrorResponse(error);
      }
    },
  );
}
