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
import { createHash } from "node:crypto";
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

const STRICT_TARGET_FAILURE_REASONS = new Set([
  "attempt_not_accepted",
  "handoff_uncommitted",
  "handoff_agent_mismatch",
  "execution_identity_mismatch",
]);

function validateSessionWorkspaceAndAgent(
  bridge: BridgeConfig,
  input: {
    sessionId: string;
    callerWorkspaceId?: string;
    expectedAgent?: string;
    requireStrictExecutionTarget?: boolean;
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

  // Passive operations without `expectedAgent` and without strict target
  // requirement do not need to resolve a live execution endpoint.
  if (!input.expectedAgent && !input.requireStrictExecutionTarget) {
    return { ok: true, session };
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
      // NEVER soften strict handoff/attempt/identity failures into a guess.
      if (input.requireStrictExecutionTarget || STRICT_TARGET_FAILURE_REASONS.has(resolved.reason)) {
        return {
          ok: false,
          reason: resolved.reason,
          message: resolved.detail,
        };
      }
      // Narrow compatibility fallback ONLY when no dispatch attempt exists yet
      // (e.g. seeded run) and no handoff event exists for this session.
      const hasHandoff = bridge.eventStore
        .getEventsForSession(input.sessionId)
        .some((event) => event.type === "session.handoff" && (event.payload as Record<string, unknown>).runId === run.runId);
      if (resolved.reason !== "attempt_not_found" || hasHandoff) {
        return {
          ok: false,
          reason: resolved.reason,
          message: resolved.detail,
        };
      }
      const alive = run.agentId
        ? bridge.agentRegistry.listAlive().find((a) => a.id === run.agentId)
        : undefined;
      if (alive) {
        boundAgent = { id: alive.id, name: alive.name, capabilities: alive.capabilities };
      } else if (run.agentId) {
        boundAgent = { id: run.agentId, name: run.agentName, capabilities: [] };
      }
    }
  } else if (input.requireStrictExecutionTarget) {
    return {
      ok: false,
      reason: "run_not_found",
      message: `Session ${input.sessionId} has no bound ACP run.`,
    };
  }

  if (input.expectedAgent) {
    if (!boundAgent) {
      return {
        ok: false,
        reason: "native_surface_agent_context_mismatch",
        message: `Session ${input.sessionId} has no bound execution target matching agent "${input.expectedAgent}".`,
      };
    }
    if (input.expectedAgent !== boundAgent.id && input.expectedAgent !== boundAgent.name) {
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
        "Kontrol-authoritative inbound entrypoint for io.kontrol.nativeSurface TUI hosts. Validates session/workspace/agent identity strictly, enforces ApprovalPresentationStore gates for decisions and cancellations, routes messageId-targeted replies (kontrol.message.reply or prompt+messageId) to open worker questions (unsolicited prompts fail closed with worker_not_promptable), and executes with clientMutationId replay safety.",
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
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ hostAction, workSessionId, workspaceId, clientMutationId }) => {
      const command = translateNativeSurfaceHostAction(hostAction, {
        workSessionId,
        workspaceId,
      });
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
            if (!bridge) {
              return {
                content: [{ type: "text" as const, text: "Agent-prompt authority is unavailable." }],
                structuredContent: { status: "rejected", kind: command.kind, authority: "kontrol" as const, reason: "unavailable" },
                isError: true,
              };
            }
            const access = requireWorkSessionMutation(bridge, command.sessionId);
            if (access) return access;
            // Strict execution-target resolution with ZERO fallback: uncommitted
            // or mismatched handoffs fail closed immediately.
            const scope = validateSessionWorkspaceAndAgent(bridge, {
              sessionId: command.sessionId,
              callerWorkspaceId: command.workspaceId,
              expectedAgent: command.expectedAgent,
              requireStrictExecutionTarget: true,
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

            // Unsolicited reviewer prompts require an adapter that genuinely
            // advertises and implements `native-reviewer-prompt`. Do NOT reuse
            // `agent_message_replies`, do NOT conflate `native-reply-resume`,
            // and do NOT guess that an untargeted prompt answers an open question
            // without an explicit `messageId`.
            if (!scope.boundAgent.capabilities.includes("native-reviewer-prompt")) {
              return {
                content: [{
                  type: "text" as const,
                  text: `Worker "${scope.boundAgent.name}" (${scope.boundAgent.id}) does not advertise native-reviewer-prompt. To answer a worker question pass messageId; to record a passive note use kontrol.reviewer.note.`,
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

            // Fail closed until an exact-session adapter prompt endpoint is wired
            // and qualified — never report a prompt delivered without real delivery.
            return {
              content: [{
                type: "text" as const,
                text: `Exact-session live reviewer prompt transport is not yet wired for worker "${scope.boundAgent.name}" (${scope.boundAgent.id}). Use messageId to reply to an open clarification or kontrol.reviewer.note for a passive note.`,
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
      const payloadRecord = (hostAction.payload ?? {}) as Record<string, unknown>;
      const fallbackScope =
        workSessionId
        ?? (typeof hostAction.sessionId === "string" && hostAction.sessionId.trim() ? hostAction.sessionId.trim() : undefined)
        ?? (typeof hostAction.session_id === "string" && hostAction.session_id.trim() ? hostAction.session_id.trim() : undefined)
        ?? (typeof payloadRecord.sessionId === "string" && payloadRecord.sessionId.trim() ? payloadRecord.sessionId.trim() : undefined)
        ?? (typeof payloadRecord.session_id === "string" && payloadRecord.session_id.trim() ? payloadRecord.session_id.trim() : undefined)
        ?? (typeof payloadRecord.workSessionId === "string" && payloadRecord.workSessionId.trim() ? payloadRecord.workSessionId.trim() : undefined)
        ?? workspaceId
        ?? (typeof hostAction.workspaceId === "string" && hostAction.workspaceId.trim() ? hostAction.workspaceId.trim() : undefined)
        ?? (typeof payloadRecord.workspaceId === "string" && payloadRecord.workspaceId.trim() ? payloadRecord.workspaceId.trim() : undefined)
        ?? (typeof payloadRecord.workspaceSessionId === "string" && payloadRecord.workspaceSessionId.trim() ? payloadRecord.workspaceSessionId.trim() : undefined)
        ?? "global";
      const canonicalMutationScope = command.supported
        ? (command.sessionId ?? command.workspaceId ?? fallbackScope)
        : fallbackScope;
      const derivedRequestMutationId =
        clientMutationId
        ?? (hostAction.requestId !== undefined && hostAction.requestId !== null && String(hostAction.requestId).trim().length > 0
          ? `native-host:${canonicalMutationScope}:${hostAction.action}:${createHash("sha256").update(String(hostAction.requestId).trim()).digest("hex").slice(0, 32)}`
          : undefined);
      return runWithMutationReceipt({
        store: mutationReceipts,
        principalId: [mutationPrincipalId(principalId, principalRole), ownerScope].filter(Boolean).join("|owner:"),
        operation: NATIVE_SURFACE_DISPATCH_TOOL,
        clientMutationId: derivedRequestMutationId,
        request: { hostAction, workSessionId, workspaceId },
        execute,
      });
    },
  );
}
