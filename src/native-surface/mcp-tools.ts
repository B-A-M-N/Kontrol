/**
 * Canonical inbound MCP entrypoint for `io.kontrol.nativeSurface` hosts:
 * `dispatch_native_surface_host_action`.
 *
 * Registered ONLY when the client explicitly negotiated
 * `io.kontrol.nativeSurface` (never exposed to ChatGPT WebUI or ordinary MCP
 * clients). Parses upstream v3 `HostAction` envelopes and Kontrol-namespaced
 * extensions, authorizes the exact work session / reviewer context, applies
 * `clientMutationId` idempotency, and invokes Kontrol's underlying authorities
 * directly (never dynamic tool-name dispatch).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import type { BridgeConfig } from "../bridge/context.js";
import { forbidden, isReviewer, liveOwnerContextId, requireWorkSessionMutation } from "../bridge/shared.js";
import { mutationPrincipalId, runWithMutationReceipt } from "../mutation-receipts.js";
import {
  acknowledgeApprovalPresentationAuthority,
  providePolicyApprovalAuthority,
  reportApprovalPresentationAuthority,
  type PolicyToolConfig,
} from "../policy-tools.js";
import {
  nativeSurfaceHostActionInputSchema,
  translateNativeSurfaceHostAction,
} from "./host-actions.js";
import { NATIVE_SURFACE_DISPATCH_TOOL, parseNativeSurfaceCapability } from "./types.js";

const TERMINAL_MESSAGE_STATUSES = new Set([
  "approved",
  "rejected",
  "cancelled",
  "failed",
  "failed_protocol",
]);

export interface NativeSurfaceToolConfig {
  bridge?: BridgeConfig;
  policy?: PolicyToolConfig;
}

export function registerNativeSurfaceTools(
  server: McpServer,
  config: NativeSurfaceToolConfig,
): void {
  const connectionContext = config.bridge?.connectionContext ?? config.policy?.connectionContext;
  const negotiated =
    connectionContext?.nativeSurfaceCapability
    ?? parseNativeSurfaceCapability(connectionContext?.clientCapabilities);
  // Conditionally register ONLY when `io.kontrol.nativeSurface` was explicitly negotiated.
  if (!negotiated) {
    return;
  }

  const mutationReceipts = config.bridge?.mutationReceipts ?? config.policy?.mutationReceipts;
  const principalId = config.bridge?.principalId ?? config.policy?.principalId;
  const principalRole = config.bridge?.principalRole ?? config.policy?.principalRole;

  server.registerTool(
    NATIVE_SURFACE_DISPATCH_TOOL,
    {
      title: "Dispatch native surface host action",
      description:
        "Kontrol-authoritative inbound entrypoint for io.kontrol.nativeSurface TUI hosts. Parses upstream v3 HostActions and Kontrol-namespaced extensions (kontrol.approval.present, kontrol.approval.acknowledge, kontrol.review.feedback), enforces exact work-session/reviewer authority and approval presentation gates, and executes with clientMutationId replay safety.",
      inputSchema: {
        hostAction: nativeSurfaceHostActionInputSchema.describe(
          "Upstream v3 HostAction or Kontrol-namespaced host action object.",
        ),
        workSessionId: z.string().min(1).optional().describe("Explicit Kontrol work session ID context."),
        workspaceId: z.string().min(1).optional().describe("Explicit Kontrol workspace session ID context."),
        clientMutationId: z.string().min(1).max(200).optional().describe("Replay-safe idempotency key for mutations."),
      },
      outputSchema: {
        status: z.string(),
        kind: z.string().optional(),
        authority: z.literal("kontrol"),
        sessionId: z.string().optional(),
        messageId: z.string().optional(),
        replyId: z.string().optional(),
        approvalId: z.string().optional(),
        feedbackId: z.string().optional(),
        verdict: z.string().optional(),
        reason: z.string().optional(),
        presentation: z.record(z.string(), z.unknown()).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ hostAction, workSessionId, workspaceId, clientMutationId }) => {
      const execute = async () => {
        if (!isReviewer(principalRole)) {
          return forbidden(principalRole, NATIVE_SURFACE_DISPATCH_TOOL);
        }
        const liveNegotiated =
          connectionContext?.nativeSurfaceCapability
          ?? parseNativeSurfaceCapability(connectionContext?.clientCapabilities)
          ?? parseNativeSurfaceCapability(
            server.server?.getClientCapabilities?.() as { extensions?: Record<string, unknown> } | undefined,
          );
        if (!liveNegotiated) {
          return {
            content: [{ type: "text" as const, text: "Forbidden: io.kontrol.nativeSurface capability is not active on this connection." }],
            structuredContent: { status: "rejected", authority: "kontrol" as const, reason: "capability_missing" },
            isError: true,
          };
        }

        const command = translateNativeSurfaceHostAction(hostAction, {
          workSessionId,
          workspaceId,
        });
        if (!command.supported) {
          return {
            content: [{ type: "text" as const, text: command.reason }],
            structuredContent: {
              status: "rejected",
              authority: "kontrol" as const,
              reason: command.code,
            },
            isError: true,
          };
        }

        switch (command.kind) {
          case "post_reviewer_message": {
            const bridge = config.bridge;
            if (!bridge || !bridge.agentMessages) {
              return {
                content: [{ type: "text" as const, text: "Agent-message authority is unavailable." }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "unavailable" },
                isError: true,
              };
            }
            const access = requireWorkSessionMutation(bridge, command.sessionId);
            if (access) return access;
            const session = bridge.workSessions.get(command.sessionId);
            if (!session) {
              return {
                content: [{ type: "text" as const, text: `Session ${command.sessionId} not found.` }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "session_not_found" },
                isError: true,
              };
            }
            if (TERMINAL_MESSAGE_STATUSES.has(session.status)) {
              return {
                content: [{ type: "text" as const, text: `Session ${command.sessionId} is terminal (${session.status}).` }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "session_terminal" },
                isError: true,
              };
            }
            const run = bridge.agentRegistry.getRunByWorkSessionId(command.sessionId);
            if (!run) {
              return {
                content: [{ type: "text" as const, text: "No dispatched run for this session; message the worker after dispatch." }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "no_dispatched_run" },
                isError: true,
              };
            }
            const commit = () => {
              const message = bridge.agentMessages!.post({
                workSessionId: command.sessionId,
                runId: run.runId,
                kind: "note",
                author: "reviewer",
                title: command.title,
                body: command.body,
              });
              const event = bridge.eventStore.appendEvent({
                type: "reviewer.message.posted",
                sessionId: command.sessionId,
                payload: {
                  messageId: message.id,
                  kind: message.kind,
                  author: "reviewer",
                  runId: run.runId,
                  ...(command.title ? { title: command.title } : {}),
                  body: command.body,
                },
              }, { publish: false });
              return { message, event };
            };
            const committed = bridge.db ? bridge.db.sqlite.transaction(commit)() : commit();
            bridge.eventStore.publishEvents([committed.event]);
            return {
              content: [{ type: "text" as const, text: `Posted reviewer note ${committed.message.id} to session ${command.sessionId}.` }],
              structuredContent: {
                status: committed.message.status,
                kind: command.kind,
                authority: "kontrol" as const,
                sessionId: command.sessionId,
                messageId: committed.message.id,
              },
            };
          }

          case "resolve_agent_message": {
            const bridge = config.bridge;
            if (!bridge || !bridge.agentMessages) {
              return {
                content: [{ type: "text" as const, text: "Agent-message authority is unavailable." }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "unavailable" },
                isError: true,
              };
            }
            const access = requireWorkSessionMutation(bridge, command.sessionId);
            if (access) return access;
            const existing = bridge.agentMessages.get(command.messageId);
            if (!existing || existing.workSessionId !== command.sessionId) {
              return {
                content: [{ type: "text" as const, text: "Message not found for this session." }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "message_not_found" },
                isError: true,
              };
            }
            const commit = () => {
              const acceptedResult = bridge.agentMessages!.acceptReply({
                messageId: command.messageId,
                workSessionId: command.sessionId,
                body: command.reply,
                reviewerPrincipalId: bridge.principalId ?? `role:${bridge.principalRole ?? "reviewer"}`,
              });
              const accepted = acceptedResult.reply;
              const currentAttempt = existing.runId
                ? bridge.agentRegistry.getLatestDispatchAttemptForRun(existing.runId)
                : undefined;
              const destinationAgent = currentAttempt?.agentId
                ? bridge.agentRegistry.listAlive().find((agent) => agent.id === currentAttempt.agentId)
                : undefined;
              const event = acceptedResult.created
                ? bridge.eventStore.appendEvent({
                    type: "agent.message.reply_accepted",
                    sessionId: command.sessionId,
                    payload: {
                      messageId: command.messageId,
                      replyId: accepted.id,
                      replyRevision: accepted.replyRevision,
                      status: accepted.status,
                      replyBody: accepted.body,
                      deliveryAttemptNumber: currentAttempt?.attemptNumber,
                      destinationAgentId: currentAttempt?.agentId,
                      destinationAgentName: destinationAgent?.name,
                      replyToKind: existing.kind,
                    },
                  }, { publish: false })
                : undefined;
              bridge.dispatchOutbox?.enqueue({
                eventType: "agent.reply.ready",
                aggregateId: accepted.id,
                aggregateRevision: accepted.replyRevision,
                payload: { replyId: accepted.id, messageId: command.messageId, workSessionId: command.sessionId },
              });
              return { accepted, event };
            };
            const committed = bridge.db ? bridge.db.sqlite.transaction(commit)() : commit();
            if (committed.event) bridge.eventStore.publishEvents([committed.event]);
            return {
              content: [{ type: "text" as const, text: `Reply ${committed.accepted.id} accepted for message ${command.messageId}.` }],
              structuredContent: {
                status: committed.accepted.status,
                kind: command.kind,
                authority: "kontrol" as const,
                sessionId: command.sessionId,
                messageId: command.messageId,
                replyId: committed.accepted.id,
              },
            };
          }

          case "review_feedback": {
            const bridge = config.bridge;
            if (!bridge || !bridge.reviewWorkflow) {
              return {
                content: [{ type: "text" as const, text: "Review workflow authority is unavailable." }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "unavailable" },
                isError: true,
              };
            }
            const access = requireWorkSessionMutation(bridge, command.sessionId);
            if (access) return access;
            try {
              const outcome = await bridge.reviewWorkflow.provideFeedback({
                sessionId: command.sessionId,
                submissionId: command.submissionId,
                diffSha256: command.diffSha256,
                reviewEpoch: command.reviewEpoch,
                verdict: command.verdict,
                comments: command.comments,
                requiredActions: command.requiredActions,
                allowedNextActions: command.allowedNextActions,
                reviewerId: bridge.principalId ?? "native-surface-reviewer",
                invocationOrigin: "authenticated_reviewer",
                reviewerOwnerContextId: liveOwnerContextId(bridge),
                reviewerPrincipalId: bridge.principalId,
                ...(command.acceptIncompleteCoverage ? { acceptIncompleteCoverage: true } : {}),
              });
              return {
                content: [{ type: "text" as const, text: `Review feedback (${outcome.verdict}) committed for session ${command.sessionId}.` }],
                structuredContent: {
                  status: outcome.status,
                  kind: command.kind,
                  authority: "kontrol" as const,
                  sessionId: command.sessionId,
                  ...(outcome.feedbackEventId ? { feedbackId: outcome.feedbackEventId } : {}),
                  verdict: outcome.verdict,
                },
              };
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              const code = error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
                ? (error as { code: string }).code
                : "review_feedback_rejected";
              return {
                content: [{ type: "text" as const, text: message }],
                structuredContent: {
                  status: "rejected",
                  kind: command.kind,
                  authority: "kontrol" as const,
                  sessionId: command.sessionId,
                  reason: code,
                },
                isError: true,
              };
            }
          }

          case "approval_present": {
            if (!config.policy) {
              return {
                content: [{ type: "text" as const, text: "Policy approval authority is unavailable." }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "unavailable" },
                isError: true,
              };
            }
            const res = reportApprovalPresentationAuthority(config.policy, command);
            const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
            return {
              content: res.content,
              structuredContent: {
                status: typeof sc.status === "string" ? sc.status : (res.isError ? "rejected" : "presented"),
                kind: command.kind,
                authority: "kontrol" as const,
                approvalId: command.approvalId,
                ...(typeof sc.reason === "string" ? { reason: sc.reason } : {}),
                ...(sc.presentation && typeof sc.presentation === "object"
                  ? { presentation: sc.presentation as Record<string, unknown> }
                  : {}),
              },
              ...(res.isError ? { isError: true } : {}),
            };
          }

          case "approval_acknowledge": {
            if (!config.policy) {
              return {
                content: [{ type: "text" as const, text: "Policy approval authority is unavailable." }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "unavailable" },
                isError: true,
              };
            }
            const res = acknowledgeApprovalPresentationAuthority(config.policy, command);
            const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
            return {
              content: res.content,
              structuredContent: {
                status: typeof sc.status === "string" ? sc.status : (res.isError ? "rejected" : "acknowledged"),
                kind: command.kind,
                authority: "kontrol" as const,
                approvalId: command.approvalId,
                ...(typeof sc.reason === "string" ? { reason: sc.reason } : {}),
                ...(sc.presentation && typeof sc.presentation === "object"
                  ? { presentation: sc.presentation as Record<string, unknown> }
                  : {}),
              },
              ...(res.isError ? { isError: true } : {}),
            };
          }

          case "approval_decide": {
            if (!config.policy) {
              return {
                content: [{ type: "text" as const, text: "Policy approval authority is unavailable." }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "unavailable" },
                isError: true,
              };
            }
            const res = providePolicyApprovalAuthority(config.policy, command);
            const isErr = "isError" in res && res.isError === true;
            const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
            return {
              content: res.content,
              structuredContent: {
                status: typeof sc.status === "string" ? sc.status : (isErr ? "rejected" : "recorded"),
                kind: command.kind,
                authority: "kontrol" as const,
                approvalId: command.approvalId,
                ...(typeof sc.reason === "string" ? { reason: sc.reason } : {}),
              },
              ...(isErr ? { isError: true } : {}),
            };
          }
        }
      };

      const ownerScope = config.bridge ? liveOwnerContextId(config.bridge) : config.policy?.ownerContextId;
      return runWithMutationReceipt({
        store: mutationReceipts,
        principalId: [mutationPrincipalId(principalId, principalRole), ownerScope].filter(Boolean).join("|owner:"),
        operation: NATIVE_SURFACE_DISPATCH_TOOL,
        clientMutationId,
        request: { hostAction, workSessionId, workspaceId },
        execute,
      });
    },
  );
}
