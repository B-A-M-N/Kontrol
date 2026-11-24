/**
 * Mutation wrapper around registerAppTool (idempotency receipts)
 *
 * Extracted verbatim from the original acp-bridge.ts god module (P0 refactor):
 * this capability module owns one semantic slice of the reviewer/worker
 * control-plane API and receives the same typed BridgeConfig context.
 */
import { createHash } from "node:crypto";
import { mutationPrincipalId, runWithMutationReceipt, type PendingReceiptReconciliation } from "../mutation-receipts.js";
import type { BridgeConfig } from "./context.js";
import { isAutomatedWebUiReviewer } from "./context.js";
import { liveOwnerContextId } from "./shared.js";
import {
  authorizeWebUiClientAgentMessageDelivery,
  authorizeWebUiClientApprovalNoticeDelivery,
  authorizeWebUiClientDelivery,
  authorizeWebUiClientSupervisorDelivery,
} from "../review-browser/turn-authority.js";
import type { DurableTurnEnvelope } from "../review-browser/turn-authority.js";
import { parseCloudSupervisorDecision } from "../supervisor-model/schema.js";
import { TERMINAL_STATUSES } from "../review-workflow.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";

/**
 * P0-1: Narrow mutation allowlist for automated WebUI reviewer connections.
 * Every other bridge mutation tool (mission control, supervisor admin, dispatch,
 * scheduling, browser admin, handoff, etc.) is fail-closed denied at this
 * central chokepoint.
 */
const WEBUI_AUTOMATION_MUTATION_ALLOWLIST = new Set([
  "submit_supervisor_decision",
  "resolve_agent_message",
  "provide_review_feedback",
  "acknowledge_human_approval_notice",
]);

/**
 * Central automated-WebUI mutation capability check (P0).
 * Called automatically by `registerMutationAppTool` and explicitly by any
 * raw `readOnlyHint: false` bridge tool registered via `registerAppTool`.
 */
export function assertWebUiAutomationMutationAllowed(
  config: Pick<BridgeConfig, "connectionContext">,
  toolName: string,
) {
  if (isAutomatedWebUiReviewer(config) && !WEBUI_AUTOMATION_MUTATION_ALLOWLIST.has(toolName)) {
    return {
      content: [{
        type: "text" as const,
        text: `Forbidden: automated WebUI reviewer is not authorized to invoke "${toolName}". Use the narrow settlement tool for this delivery.`,
      }],
      isError: true as const,
    };
  }
  return undefined;
}

async function reconcilePendingSettlement(
  config: BridgeConfig,
  name: string,
  input: any,
): Promise<PendingReceiptReconciliation<unknown>> {
  if (!config.db) return { kind: "uncertain" };

  if (name === "submit_supervisor_decision") {
    if (!config.modelDecisions || typeof input?.decisionId !== "string") return { kind: "uncertain" };
    const existing = config.modelDecisions.getById(input.decisionId);
    if (!existing) return { kind: "uncertain" };
    const parsed = parseCloudSupervisorDecision({
      decision: input.decision,
      summary: input.summary,
      reasons: input.reasons ?? [],
      findings: input.findings ?? [],
      ...(input.workOrder !== undefined ? { workOrder: input.workOrder } : {}),
      ...(input.routing !== undefined ? { routing: input.routing } : {}),
      ...(input.requestedVerification !== undefined ? { requestedVerification: input.requestedVerification } : {}),
      uncertainty: input.uncertainty ?? [],
    });
    if (!parsed.ok) return { kind: "retry" };
    const expectedSha = createHash("sha256").update(JSON.stringify(parsed.decision)).digest("hex");

    if (existing.dispatchState === "completed") {
      if (existing.responseSha256 === expectedSha) {
        const freshTargets = config.reviewBrowserJobs?.settleForSupervisorDecision({
          decisionId: existing.id,
          ...(typeof input.routeEpoch === "number" ? { routeEpoch: input.routeEpoch } : {}),
        }) ?? [];
        for (const target of freshTargets) {
          await config.reviewBrowserController?.closeFreshTurnTarget(target.profileId, target.targetId).catch(() => undefined);
        }
        config.onSupervisorResume?.(existing.workSessionId);
        return {
          kind: "completed",
          result: {
            content: [{ type: "text", text: `Supervisor decision ${existing.id} committed (${parsed.decision.decision}); reconciled after interrupted completion.` }],
            structuredContent: {
              status: "duplicate" as const,
              decisionId: existing.id,
              workSessionId: existing.workSessionId,
              decision: parsed.decision.decision,
            },
          },
        };
      }
      return {
        kind: "conflict",
        message: `Conflict: supervisor decision ${existing.id} was already committed with different content.`,
      };
    }
    if (existing.dispatchState === "superseded" || existing.dispatchState === "failed") {
      return {
        kind: "stale",
        result: {
          content: [{ type: "text", text: `Supervisor decision ${existing.id} is already ${existing.dispatchState}; delivery is stale.` }],
          isError: true as const,
        },
      };
    }
    if ((existing.dispatchState === "pending" || existing.dispatchState === "dispatched") && !existing.responseSha256) {
      return { kind: "retry" };
    }
    return { kind: "uncertain" };
  }

  if (name === "resolve_agent_message") {
    if (!config.agentMessages || typeof input?.sessionId !== "string" || typeof input?.messageId !== "string") {
      return { kind: "uncertain" };
    }
    const existing = config.agentMessages.get(input.messageId);
    if (!existing || existing.workSessionId !== input.sessionId) return { kind: "uncertain" };
    const replyRow = config.db.sqlite.prepare(
      "select id, body, status from agent_message_replies where message_id = ? and work_session_id = ? order by reply_revision desc limit 1",
    ).get(input.messageId, input.sessionId) as { id: string; body: string; status: string } | undefined;

    const requestedReply = typeof input.reply === "string" && input.reply.trim().length > 0 ? input.reply.trim() : undefined;
    if (requestedReply) {
      if (replyRow) {
        if (replyRow.body === input.reply || replyRow.body.trim() === requestedReply) {
          const route = config.reviewRoutes?.getRouteBySession(input.sessionId);
          if (route?.deliveryTransport === "native_cdp") {
            const freshTargets = config.reviewBrowserJobs?.settleForAgentMessage({
              agentMessageId: input.messageId,
              routeEpoch: typeof input.routeEpoch === "number" ? input.routeEpoch : route.routeEpoch,
            }) ?? [];
            for (const target of freshTargets) {
              await config.reviewBrowserController?.closeFreshTurnTarget(target.profileId, target.targetId).catch(() => undefined);
            }
          }
          return {
            kind: "completed",
            result: {
              content: [{ type: "text", text: `Reply ${replyRow.id} saved; reconciled after interrupted completion.` }],
              structuredContent: { messageId: input.messageId, replyId: replyRow.id, status: replyRow.status },
            },
          };
        }
        return {
          kind: "conflict",
          message: `Conflict: agent message ${input.messageId} already has a committed reply with different content.`,
        };
      }
      const ws = config.workSessions.get(input.sessionId);
      if (ws && TERMINAL_STATUSES.has(ws.status)) {
        return {
          kind: "stale",
          result: {
            content: [{ type: "text", text: `Work session ${input.sessionId} is terminal (${ws.status}); consultation delivery is stale.` }],
            isError: true as const,
          },
        };
      }
      if (typeof input.deliveryId === "string") {
        const turn = config.db.sqlite.prepare("select state from review_browser_turns where id = ? limit 1")
          .get(input.deliveryId) as { state?: string } | undefined;
        if (turn?.state === "superseded" || turn?.state === "failed") {
          return {
            kind: "stale",
            result: {
              content: [{ type: "text", text: `Consultation delivery ${input.deliveryId} is already ${turn.state}.` }],
              isError: true as const,
            },
          };
        }
      }
      if (existing.status === "open") return { kind: "retry" };
      if (existing.status === "resolved") {
        return {
          kind: "conflict",
          message: `Conflict: agent message ${input.messageId} was already resolved without this reply.`,
        };
      }
      return { kind: "uncertain" };
    }

    if (existing.status === "resolved" && !replyRow) {
      return {
        kind: "completed",
        result: {
          content: [{ type: "text", text: `Resolved ${input.messageId}; reconciled after interrupted completion.` }],
          structuredContent: { messageId: input.messageId, status: "resolved" },
        },
      };
    }
    if (existing.status === "open") return { kind: "retry" };
    return { kind: "uncertain" };
  }

  if (name === "provide_review_feedback") {
    if (typeof input?.sessionId !== "string" || typeof input?.verdict !== "string") return { kind: "uncertain" };
    let targetSubmissionId = typeof input.submissionId === "string" ? input.submissionId : undefined;
    let handoffRow: { submission_id: string; status: string } | undefined;
    if (typeof input.handoffId === "string") {
      handoffRow = config.db.sqlite.prepare(
        "select submission_id, status from review_handoffs where id = ? and work_session_id = ? limit 1",
      ).get(input.handoffId, input.sessionId) as { submission_id: string; status: string } | undefined;
      if (!targetSubmissionId && handoffRow?.submission_id) {
        targetSubmissionId = handoffRow.submission_id;
      }
    }
    if (!targetSubmissionId) return { kind: "uncertain" };

    const fbRow = config.db.sqlite.prepare(
      "select id, verdict, comments, required_actions_json, allowed_next_actions_json from work_session_feedback where submission_id = ? and work_session_id = ? limit 1",
    ).get(targetSubmissionId, input.sessionId) as {
      id: string;
      verdict: string;
      comments: string | null;
      required_actions_json: string | null;
      allowed_next_actions_json: string | null;
    } | undefined;

    if (fbRow) {
      const sameVerdict = fbRow.verdict === input.verdict;
      const sameComments = (fbRow.comments ?? "") === (typeof input.comments === "string" ? input.comments : "");
      const storedRequired = fbRow.required_actions_json ? JSON.parse(fbRow.required_actions_json) : [];
      const storedAllowed = fbRow.allowed_next_actions_json ? JSON.parse(fbRow.allowed_next_actions_json) : [];
      const sameRequired = input.requiredActions === undefined
        ? true
        : JSON.stringify(storedRequired) === JSON.stringify(input.requiredActions);
      const sameAllowed = input.allowedNextActions === undefined
        ? true
        : JSON.stringify(storedAllowed) === JSON.stringify(input.allowedNextActions);
      const sameActions = sameRequired && sameAllowed;
      if (sameVerdict && sameComments && sameActions) {
        const session = config.workSessions.get(input.sessionId);
        const status = session?.status ?? (fbRow.verdict === "approve" ? "approved" : fbRow.verdict === "reject" ? "rejected" : "changes_requested");
        return {
          kind: "completed",
          result: {
            content: [{ type: "text", text: `Feedback recorded: ${fbRow.verdict}. Session status: ${status} (reconciled after interrupted completion).` }],
            structuredContent: {
              status,
              verdict: fbRow.verdict,
              submissionId: targetSubmissionId,
            },
          },
        };
      }
      return {
        kind: "conflict",
        message: `Conflict: feedback for submission ${targetSubmissionId} was already committed with different verdict or content.`,
      };
    }

    if (handoffRow?.status === "closed") {
      return {
        kind: "stale",
        result: {
          content: [{ type: "text", text: `Review handoff ${input.handoffId} is already closed; delivery is stale.` }],
          isError: true as const,
        },
      };
    }
    const subRow = config.db.sqlite.prepare(
      "select status from work_session_submissions where id = ? and work_session_id = ? limit 1",
    ).get(targetSubmissionId, input.sessionId) as { status?: string } | undefined;
    if (!subRow) return { kind: "uncertain" };
    if (subRow.status === "pending") return { kind: "retry" };
    return {
      kind: "stale",
      result: {
        content: [{ type: "text", text: `Submission ${targetSubmissionId} is no longer pending (${subRow.status}); delivery is stale.` }],
        isError: true as const,
      },
    };
  }

  if (name === "acknowledge_human_approval_notice") {
    if (typeof input?.deliveryId !== "string" || typeof input?.approvalId !== "string") return { kind: "uncertain" };
    const turn = config.db.sqlite.prepare("select state from review_browser_turns where id = ? limit 1")
      .get(input.deliveryId) as { state?: string } | undefined;
    if (!turn) return { kind: "uncertain" };
    if (turn.state === "settled") {
      return {
        kind: "completed",
        result: {
          content: [{ type: "text", text: `WebUI notice delivery acknowledged for ${input.approvalId} (reconciled).` }],
          structuredContent: { deliveryId: input.deliveryId, approvalId: input.approvalId, settled: true as const },
        },
      };
    }
    if (turn.state === "superseded" || turn.state === "failed") {
      return {
        kind: "stale",
        result: {
          content: [{ type: "text", text: `Approval notice delivery ${input.deliveryId} is already ${turn.state}.` }],
          isError: true as const,
        },
      };
    }
    return { kind: "retry" };
  }

  return { kind: "uncertain" };
}

export function registerMutationAppTool(
  server: McpServer,
  name: string,
  definition: unknown,
  config: BridgeConfig,
  handler: (input: any, authority?: { kind: "delivery_scoped_webui"; principalId: string; deliveryId: string; envelope: DurableTurnEnvelope }) => Promise<unknown> | unknown,
): void {
  registerAppTool(server, name as any, definition as any, (async (input: any) => {
    const autoDenied = assertWebUiAutomationMutationAllowed(config, name);
    if (autoDenied) return autoDenied;
    const { clientMutationId, ...request } = input as { clientMutationId?: string } & Record<string, unknown>;
    const deliveryId = typeof input?.deliveryId === "string" ? input.deliveryId : undefined;
    const authenticatedPrincipalId = config.connectionContext?.authenticatedPrincipalId;
    const deliveryScopedTool =
      name === "provide_review_feedback"
      || name === "resolve_agent_message"
      || name === "submit_supervisor_decision"
      || name === "acknowledge_human_approval_notice";
    const deliveryScopedClient = deliveryScopedTool
      && config.principalRole === "client"
      && typeof input?.settlementCapability === "string"
      && Boolean(deliveryId && authenticatedPrincipalId);
    let deliveryAuthority: { kind: "delivery_scoped_webui"; principalId: string; deliveryId: string; envelope: DurableTurnEnvelope } | undefined;
    if (deliveryScopedClient) {
      let authorization;
      if (name === "provide_review_feedback") {
        if (!config.db || typeof input.sessionId !== "string" || typeof input.submissionId !== "string"
          || typeof input.reviewEpoch !== "number" || typeof input.diffSha256 !== "string"
          || typeof input.handoffId !== "string" || typeof input.routeEpoch !== "number") {
          return {
            content: [{ type: "text" as const, text: "Delivery-scoped feedback requires the exact session, submission, review epoch, diff hash, handoff, route epoch, and settlement capability." }],
            isError: true as const,
          };
        }
        authorization = authorizeWebUiClientDelivery({
          database: config.db,
          deliveryId,
          settlementCapability: input.settlementCapability,
          authenticatedPrincipalId,
          workSessionId: input.sessionId,
          submissionId: input.submissionId,
          reviewEpoch: input.reviewEpoch,
          diffSha256: input.diffSha256,
          handoffId: input.handoffId,
          routeEpoch: input.routeEpoch,
          allowAlreadySettled: true,
        });
      } else if (name === "resolve_agent_message") {
        if (!config.db || typeof input.sessionId !== "string" || typeof input.messageId !== "string") {
          return {
            content: [{ type: "text" as const, text: "Delivery-scoped agent message settlement requires exact sessionId, messageId, deliveryId, and settlementCapability." }],
            isError: true as const,
          };
        }
        authorization = authorizeWebUiClientAgentMessageDelivery({
          database: config.db,
          deliveryId,
          settlementCapability: input.settlementCapability,
          authenticatedPrincipalId,
          workSessionId: input.sessionId,
          messageId: input.messageId,
          routeEpoch: typeof input.routeEpoch === "number" ? input.routeEpoch : undefined,
          allowAlreadySettled: true,
        });
      } else if (name === "acknowledge_human_approval_notice") {
        if (!config.db || typeof input.approvalId !== "string") {
          return {
            content: [{ type: "text" as const, text: "Delivery-scoped approval-notice acknowledgement requires exact approvalId, deliveryId, and settlementCapability." }],
            isError: true as const,
          };
        }
        authorization = authorizeWebUiClientApprovalNoticeDelivery({
          database: config.db,
          deliveryId,
          settlementCapability: input.settlementCapability,
          authenticatedPrincipalId,
          approvalId: input.approvalId,
          allowAlreadySettled: true,
        });
      } else {
        if (!config.db || typeof input.decisionId !== "string") {
          return {
            content: [{ type: "text" as const, text: "Delivery-scoped supervisor settlement requires exact decisionId, deliveryId, and settlementCapability." }],
            isError: true as const,
          };
        }
        const decisionRow = config.modelDecisions?.getById(input.decisionId);
        if (!decisionRow) {
          return {
            content: [{ type: "text" as const, text: `Supervisor decision ${input.decisionId} was not found.` }],
            isError: true as const,
          };
        }
        authorization = authorizeWebUiClientSupervisorDelivery({
          database: config.db,
          deliveryId,
          settlementCapability: input.settlementCapability,
          authenticatedPrincipalId,
          workSessionId: decisionRow.workSessionId,
          decisionId: decisionRow.id,
          routeEpoch: typeof input.routeEpoch === "number" ? input.routeEpoch : undefined,
          allowAlreadySettled: true,
        });
      }
      if (!authorization.ok) {
        return { content: [{ type: "text" as const, text: `Delivery authorization failed (${authorization.code}): ${authorization.message}` }], isError: true as const };
      }
      deliveryAuthority = {
        kind: "delivery_scoped_webui",
        principalId: authenticatedPrincipalId!,
        deliveryId: deliveryId!,
        envelope: authorization.envelope,
      };
    }
    return runWithMutationReceipt({
      store: config.mutationReceipts,
      principalId: deliveryScopedClient
        ? `authenticated-client:${authenticatedPrincipalId}`
        : [mutationPrincipalId(config.principalId, config.principalRole), liveOwnerContextId(config)].filter(Boolean).join("|owner:"),
      operation: name,
      // The same authenticated principal can safely retry a delivery after a
      // connector reconnect; changed verdict/content conflicts at this stable
      // per-delivery receipt key and can never create a second continuation.
      clientMutationId: deliveryScopedClient ? `delivery-settlement:${deliveryId}` : clientMutationId,
      request,
      ...(deliveryScopedTool && config.db ? {
        reconcilePending: () => reconcilePendingSettlement(config, name, input),
      } : {}),
      execute: async () => {
        try {
          return await handler(input, deliveryAuthority);
        } catch (error) {
          // Uncertain exception (possibly after an authoritative commit): NEVER
          // mark retryable and NEVER abandon the durable mutation receipt.
          return {
            content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
            isError: true as const,
          };
        }
      },
    });
  }) as any);
}
