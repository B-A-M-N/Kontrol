/**
 * Canonical inbound MCP entrypoint for `io.kontrol.nativeSurface` hosts:
 * `dispatch_native_surface_host_action`.
 *
 * Enforces:
 * - Conditional registration ONLY when `io.kontrol.nativeSurface` was explicitly negotiated.
 * - Strict session/workspace/agent consistency validation against authoritative
 *   work-session and current bound execution-target state (post-handoff).
 * - Full `ApprovalPresentationStore` gate for both approval decisions AND
 *   approval cancellations (`cancelPolicyApprovalAuthority`).
 * - Exact-worker prompt delivery (`agent_prompt`) failing closed with
 *   `worker_not_promptable` when the bound worker cannot receive/resume prompts.
 * - Shared message authorities (`postReviewerMessageAuthority` /
 *   `resolveAgentMessageAuthority`) so WebUI and native-TUI stay 100% identical.
 * - Replay-safe `clientMutationId` idempotency via `runWithMutationReceipt`.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import type { BridgeConfig } from "../bridge/context.js";
import { resolveBoundExecutionTarget } from "../bridge/execution-target.js";
import { postReviewerMessageAuthority, resolveAgentMessageAuthority } from "../bridge/message-tools.js";
import { forbidden, isReviewer, liveOwnerContextId, requireWorkSessionMutation } from "../bridge/shared.js";
import { mutationPrincipalId, runWithMutationReceipt } from "../mutation-receipts.js";
import {
  acknowledgeApprovalPresentationAuthority,
  cancelPolicyApprovalAuthority,
  providePolicyApprovalAuthority,
  reportApprovalPresentationAuthority,
  type PolicyToolConfig,
} from "../policy-tools.js";
import {
  nativeSurfaceHostActionInputSchema,
  translateNativeSurfaceHostAction,
} from "./host-actions.js";
import { NATIVE_SURFACE_DISPATCH_TOOL, parseNativeSurfaceCapability } from "./types.js";

const TERMINAL_SESSION_STATUSES = new Set([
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

function validateSessionWorkspaceAndAgent(
  bridge: BridgeConfig,
  input: {
    sessionId: string;
    callerWorkspaceId?: string;
    expectedAgent?: string;
    requireAgentTarget?: boolean;
  },
):
  | {
      ok: true;
      session: NonNullable<ReturnType<BridgeConfig["workSessions"]["get"]>>;
      run?: ReturnType<BridgeConfig["agentRegistry"]["getRunByWorkSessionId"]>;
      boundAgent?: { id: string; name: string; capabilities: readonly string[] };
    }
  | {
      ok: false;
      reason: string;
      message: string;
    } {
  const session = bridge.workSessions.get(input.sessionId);
  if (!session) {
    return { ok: false, reason: "session_not_found", message: `Session ${input.sessionId} not found.` };
  }
  if (input.callerWorkspaceId && input.callerWorkspaceId !== session.workspaceSessionId) {
    return {
      ok: false,
      reason: "native_surface_workspace_context_mismatch",
      message: `Session ${input.sessionId} belongs to workspace ${session.workspaceSessionId}, not ${input.callerWorkspaceId}.`,
    };
  }
  const run = bridge.agentRegistry.getRunByWorkSessionId(input.sessionId);
  let boundAgent: { id: string; name: string; capabilities: readonly string[] } | undefined;
  if (run) {
    const resolved = resolveBoundExecutionTarget({
      config: bridge,
      runId: run.runId,
      workSessionId: input.sessionId,
      enforceCommittedHandoff: true,
    });
    if (resolved.ok) {
      boundAgent = {
        id: resolved.agent.id,
        name: resolved.agent.name,
        capabilities: resolved.agent.capabilities,
      };
    } else {
      // Fall back to latest dispatch attempt / run's bound agentId when no
      // live dispatch attempt exists yet (e.g. seeded or freshly transitioned run).
      const latestAttempt = bridge.agentRegistry.getLatestDispatchAttemptForRun?.(run.runId);
      const currentAgentId = latestAttempt?.agentId ?? run.agentId;
      const alive = currentAgentId
        ? bridge.agentRegistry.listAlive().find((a) => a.id === currentAgentId)
        : undefined;
      if (alive) {
        boundAgent = { id: alive.id, name: alive.name, capabilities: alive.capabilities };
      } else if (currentAgentId) {
        boundAgent = {
          id: currentAgentId,
          name: run.agentName,
          capabilities: [],
        };
      }
    }
  }
  if (input.expectedAgent) {
    if (!boundAgent) {
      if (input.requireAgentTarget) {
        return {
          ok: false,
          reason: "native_surface_agent_context_mismatch",
          message: `Session ${input.sessionId} has no bound execution target matching agent "${input.expectedAgent}".`,
        };
      }
    } else if (input.expectedAgent !== boundAgent.id && input.expectedAgent !== boundAgent.name) {
      return {
        ok: false,
        reason: "native_surface_agent_context_mismatch",
        message: `Agent "${input.expectedAgent}" does not match current bound execution target "${boundAgent.name}" (${boundAgent.id}) for session ${input.sessionId}.`,
      };
    }
  }
  return { ok: true, session, run, boundAgent };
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
        "Kontrol-authoritative inbound entrypoint for io.kontrol.nativeSurface TUI hosts. Validates session/workspace/agent identity strictly, enforces ApprovalPresentationStore gates for decisions and cancellations, routes prompts to exact promptable/resumable workers, and executes with clientMutationId replay safety.",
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

        // For approval commands that also supplied a workSessionId, verify the
        // session's authoritative workspace matches before proceeding.
        if (
          config.bridge
          && (command.kind === "approval_present"
            || command.kind === "approval_acknowledge"
            || command.kind === "approval_decide"
            || command.kind === "approval_cancel")
          && command.sessionId
        ) {
          const scopeCheck = validateSessionWorkspaceAndAgent(config.bridge, {
            sessionId: command.sessionId,
            callerWorkspaceId: command.workspaceId,
          });
          if (!scopeCheck.ok) {
            return {
              content: [{ type: "text" as const, text: scopeCheck.message }],
              structuredContent: {
                status: "rejected",
                kind: command.kind,
                authority: "kontrol" as const,
                sessionId: command.sessionId,
                approvalId: command.approvalId,
                reason: scopeCheck.reason,
              },
              isError: true,
            };
          }
        }

        switch (command.kind) {
          case "agent_prompt": {
            const bridge = config.bridge;
            if (!bridge || !bridge.agentMessages) {
              return {
                content: [{ type: "text" as const, text: "Agent-prompt authority is unavailable." }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "unavailable" },
                isError: true,
              };
            }
            const access = requireWorkSessionMutation(bridge, command.sessionId);
            if (access) return access;
            const scope = validateSessionWorkspaceAndAgent(bridge, {
              sessionId: command.sessionId,
              callerWorkspaceId: command.workspaceId,
              expectedAgent: command.expectedAgent,
              requireAgentTarget: true,
            });
            if (!scope.ok) {
              return {
                content: [{ type: "text" as const, text: scope.message }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, sessionId: command.sessionId, reason: scope.reason },
                isError: true,
              };
            }
            if (TERMINAL_SESSION_STATUSES.has(scope.session.status)) {
              return {
                content: [{ type: "text" as const, text: `Session ${command.sessionId} is terminal (${scope.session.status}).` }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, sessionId: command.sessionId, reason: "session_terminal" },
                isError: true,
              };
            }
            if (!scope.run || !scope.boundAgent) {
              return {
                content: [{ type: "text" as const, text: `Session ${command.sessionId} has no bound promptable worker.` }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, sessionId: command.sessionId, reason: "worker_not_promptable" },
                isError: true,
              };
            }

            // 1. If the worker has an open gating question/blocker with an active
            //    wait, route the untargeted prompt directly into that exact wait.
            const openMessages = bridge.agentMessages.list(command.sessionId, { openOnly: true });
            const activeWaits = openMessages
              .map((m) => ({ message: m, wait: bridge.agentMessages!.getActiveWaitForMessage(m.id) }))
              .filter((entry) => Boolean(entry.wait));
            if (activeWaits.length === 1) {
              const target = activeWaits[0]!;
              const res = await resolveAgentMessageAuthority(bridge, {
                sessionId: command.sessionId,
                messageId: target.message.id,
                reply: command.text,
              });
              const isErr = "isError" in res && res.isError === true;
              const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
              return {
                content: res.content,
                structuredContent: {
                  status: typeof sc.status === "string" ? sc.status : (isErr ? "rejected" : "pending_delivery"),
                  kind: command.kind,
                  authority: "kontrol" as const,
                  sessionId: command.sessionId,
                  messageId: target.message.id,
                  ...(typeof sc.replyId === "string" ? { replyId: sc.replyId } : {}),
                },
                ...(isErr ? { isError: true } : {}),
              };
            }

            // 2. Otherwise require explicit interactive prompt/resume capability
            //    (`native-reviewer-prompt` or `native-reply-resume`) on the exact
            //    bound execution target; fail closed if the worker cannot receive
            //    or resume interactive prompts (never silently fall back to a note).
            const supportsPrompt =
              scope.boundAgent.capabilities.includes("native-reviewer-prompt")
              || scope.boundAgent.capabilities.includes("native-reply-resume");
            if (!supportsPrompt) {
              return {
                content: [{
                  type: "text" as const,
                  text: `Worker "${scope.boundAgent.name}" (${scope.boundAgent.id}) is not actively awaiting a reply and does not advertise native-reviewer-prompt or native-reply-resume. Use kontrol.reviewer.note to record a passive note.`,
                }],
                structuredContent: {
                  status: "rejected",
                  kind: command.kind,
                  authority: "kontrol" as const,
                  sessionId: command.sessionId,
                  reason: "worker_not_promptable",
                },
                isError: true,
              };
            }

            const run = scope.run;
            const boundAgent = scope.boundAgent;
            const commit = () => {
              const promptMsg = bridge.agentMessages!.post({
                workSessionId: command.sessionId,
                runId: run.runId,
                kind: "clarification_request",
                author: "reviewer",
                title: "Native TUI prompt",
                body: command.text,
              });
              bridge.agentMessages!.waitForReply({
                messageId: promptMsg.id,
                workSessionId: command.sessionId,
                runId: run.runId,
                attempt: run.attemptNumber ?? 1,
                expectsReply: true,
                resumeOnReply: boundAgent.capabilities.includes("native-reply-resume"),
              });
              const accepted = bridge.agentMessages!.acceptReply({
                messageId: promptMsg.id,
                workSessionId: command.sessionId,
                body: command.text,
                reviewerPrincipalId: bridge.principalId ?? `role:${bridge.principalRole ?? "reviewer"}`,
              }).reply;
              const event = bridge.eventStore.appendEvent({
                type: "agent.message.reply_accepted",
                sessionId: command.sessionId,
                payload: {
                  messageId: promptMsg.id,
                  replyId: accepted.id,
                  replyRevision: accepted.replyRevision,
                  status: accepted.status,
                  replyBody: accepted.body,
                  deliveryAttemptNumber: run.attemptNumber ?? 1,
                  destinationAgentId: boundAgent.id,
                  destinationAgentName: boundAgent.name,
                  replyToKind: "native_surface_prompt",
                },
              }, { publish: false });
              bridge.dispatchOutbox?.enqueue({
                eventType: "agent.reply.ready",
                aggregateId: accepted.id,
                aggregateRevision: accepted.replyRevision,
                payload: { replyId: accepted.id, messageId: promptMsg.id, workSessionId: command.sessionId },
              });
              return { promptMsg, accepted, event };
            };
            const committed = bridge.db ? bridge.db.sqlite.transaction(commit)() : commit();
            bridge.eventStore.publishEvents([committed.event]);
            return {
              content: [{ type: "text" as const, text: `Dispatched prompt ${committed.accepted.id} to worker ${boundAgent.name} (${boundAgent.id}).` }],
              structuredContent: {
                status: committed.accepted.status,
                kind: command.kind,
                authority: "kontrol" as const,
                sessionId: command.sessionId,
                messageId: committed.promptMsg.id,
                replyId: committed.accepted.id,
              },
            };
          }

          case "post_reviewer_message": {
            const bridge = config.bridge;
            if (!bridge) {
              return {
                content: [{ type: "text" as const, text: "Agent-message authority is unavailable." }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "unavailable" },
                isError: true,
              };
            }
            const scope = validateSessionWorkspaceAndAgent(bridge, {
              sessionId: command.sessionId,
              callerWorkspaceId: command.workspaceId,
              expectedAgent: command.expectedAgent,
            });
            if (!scope.ok) {
              return {
                content: [{ type: "text" as const, text: scope.message }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, sessionId: command.sessionId, reason: scope.reason },
                isError: true,
              };
            }
            const res = postReviewerMessageAuthority(bridge, {
              sessionId: command.sessionId,
              title: command.title,
              body: command.body,
            });
            const isErr = "isError" in res && res.isError === true;
            const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
            return {
              content: res.content,
              structuredContent: {
                status: typeof sc.status === "string" ? sc.status : (isErr ? "rejected" : "open"),
                kind: command.kind,
                authority: "kontrol" as const,
                sessionId: command.sessionId,
                ...(typeof sc.messageId === "string" ? { messageId: sc.messageId } : {}),
              },
              ...(isErr ? { isError: true } : {}),
            };
          }

          case "resolve_agent_message": {
            const bridge = config.bridge;
            if (!bridge) {
              return {
                content: [{ type: "text" as const, text: "Agent-message authority is unavailable." }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "unavailable" },
                isError: true,
              };
            }
            const scope = validateSessionWorkspaceAndAgent(bridge, {
              sessionId: command.sessionId,
              callerWorkspaceId: command.workspaceId,
              expectedAgent: command.expectedAgent,
            });
            if (!scope.ok) {
              return {
                content: [{ type: "text" as const, text: scope.message }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, sessionId: command.sessionId, reason: scope.reason },
                isError: true,
              };
            }
            const res = await resolveAgentMessageAuthority(bridge, {
              sessionId: command.sessionId,
              messageId: command.messageId,
              reply: command.reply,
            });
            const isErr = "isError" in res && res.isError === true;
            const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
            return {
              content: res.content,
              structuredContent: {
                status: typeof sc.status === "string" ? sc.status : (isErr ? "rejected" : "pending_delivery"),
                kind: command.kind,
                authority: "kontrol" as const,
                sessionId: command.sessionId,
                messageId: command.messageId,
                ...(typeof sc.replyId === "string" ? { replyId: sc.replyId } : {}),
              },
              ...(isErr ? { isError: true } : {}),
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
            const scope = validateSessionWorkspaceAndAgent(bridge, {
              sessionId: command.sessionId,
              callerWorkspaceId: command.workspaceId,
              expectedAgent: command.expectedAgent,
            });
            if (!scope.ok) {
              return {
                content: [{ type: "text" as const, text: scope.message }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, sessionId: command.sessionId, reason: scope.reason },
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

          case "approval_cancel": {
            if (!config.policy) {
              return {
                content: [{ type: "text" as const, text: "Policy approval authority is unavailable." }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "unavailable" },
                isError: true,
              };
            }
            const res = cancelPolicyApprovalAuthority(config.policy, command);
            const isErr = "isError" in res && res.isError === true;
            const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
            return {
              content: res.content,
              structuredContent: {
                status: typeof sc.status === "string" ? sc.status : (isErr ? "rejected" : "cancelled"),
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
