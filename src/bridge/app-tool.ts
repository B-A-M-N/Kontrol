/**
 * Mutation wrapper around registerAppTool (idempotency receipts, durable
 * execution ownership, authoritative settlement provenance, and historical
 * post-closure replay).
 */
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
import {
  authorizeHistoricalSettlementReplay,
  getDeliverySettlementCommit,
  hashNormalizedSettlementRequest,
  protocolForSettlementOperation,
  type SettlementOperationName,
} from "../review-browser/settlement-provenance.js";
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

function isSettlementOperation(name: string): name is SettlementOperationName {
  return WEBUI_AUTOMATION_MUTATION_ALLOWLIST.has(name);
}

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

function expectedReplayResourceId(name: SettlementOperationName, input: Record<string, unknown>): string | undefined {
  if (name === "provide_review_feedback") {
    return typeof input.handoffId === "string" ? input.handoffId : typeof input.submissionId === "string" ? input.submissionId : undefined;
  }
  if (name === "resolve_agent_message") return typeof input.messageId === "string" ? input.messageId : undefined;
  if (name === "submit_supervisor_decision") return typeof input.decisionId === "string" ? input.decisionId : undefined;
  return typeof input.approvalId === "string" ? input.approvalId : undefined;
}

/**
 * Authoritative pending-receipt crash reconciliation.
 *
 * Called ONLY when the durable receipt owner belongs to a dead/former runtime
 * generation (`disposition === "abandoned_owner"`). NEVER called while an
 * active execution still holds ownership.
 *
 * Reconstructs committed outcomes exclusively from the immutable
 * `delivery_settlement_commits` table written inside the authoritative SQLite
 * transaction — NEVER from fuzzy feedback comments, reply text, or omitted-
 * field wildcards, and NEVER fires duplicate supervisor/continuation wakes.
 */
async function reconcilePendingSettlement(
  config: BridgeConfig,
  name: SettlementOperationName,
  input: any,
  principalId: string,
): Promise<PendingReceiptReconciliation<unknown>> {
  if (!config.db) return { kind: "uncertain" };

  const deliveryId = typeof input?.deliveryId === "string" ? input.deliveryId.trim() : undefined;
  if (deliveryId) {
    const commit = getDeliverySettlementCommit(config.db, deliveryId);
    if (commit) {
      const expectedProtocol = protocolForSettlementOperation(name);
      if (commit.protocol !== expectedProtocol || commit.principalId !== principalId) {
        return {
          kind: "conflict",
          message: `Conflict: delivery ${deliveryId} was already committed under different protocol or principal provenance.`,
        };
      }
      const expectedReqSha = hashNormalizedSettlementRequest(name, input);
      if (commit.normalizedRequestSha256 !== expectedReqSha) {
        return {
          kind: "conflict",
          message: `Conflict: delivery ${deliveryId} was already committed with different settlement content.`,
        };
      }
      return { kind: "completed", result: commit.result };
    }
  }

  // No immutable settlement provenance row exists for this delivery yet.
  // Permit safe retry ONLY when durable authoritative state conclusively proves
  // the mutation never committed and the target is still active.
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
    // Committed without matching delivery_settlement_commits provenance -> refuse to guess!
    return { kind: "uncertain" };
  }

  if (name === "resolve_agent_message") {
    if (!config.agentMessages || typeof input?.sessionId !== "string" || typeof input?.messageId !== "string") {
      return { kind: "uncertain" };
    }
    const existing = config.agentMessages.get(input.messageId);
    if (!existing || existing.workSessionId !== input.sessionId) return { kind: "uncertain" };
    const replyRow = config.db.sqlite.prepare(
      "select id from agent_message_replies where message_id = ? and work_session_id = ? limit 1",
    ).get(input.messageId, input.sessionId) as { id: string } | undefined;
    if (replyRow) return { kind: "uncertain" };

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
    if (deliveryId) {
      const turn = config.db.sqlite.prepare("select state from review_browser_turns where id = ? limit 1")
        .get(deliveryId) as { state?: string } | undefined;
      if (turn?.state === "superseded" || turn?.state === "failed") {
        return {
          kind: "stale",
          result: {
            content: [{ type: "text", text: `Consultation delivery ${deliveryId} is already ${turn.state}.` }],
            isError: true as const,
          },
        };
      }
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
      "select id from work_session_feedback where submission_id = ? and work_session_id = ? limit 1",
    ).get(targetSubmissionId, input.sessionId) as { id: string } | undefined;
    if (fbRow) {
      // Feedback row exists without matching delivery_settlement_commits provenance:
      // refuse to guess from similar comments or omitted defaults!
      return { kind: "uncertain" };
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
    if (!deliveryId || typeof input?.approvalId !== "string") return { kind: "uncertain" };
    const turn = config.db.sqlite.prepare("select state from review_browser_turns where id = ? limit 1")
      .get(deliveryId) as { state?: string } | undefined;
    if (!turn) return { kind: "uncertain" };
    if (turn.state === "superseded" || turn.state === "failed") {
      return {
        kind: "stale",
        result: {
          content: [{ type: "text", text: `Approval notice delivery ${deliveryId} is already ${turn.state}.` }],
          isError: true as const,
        },
      };
    }
    if (turn.state === "settled") return { kind: "uncertain" };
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
    const deliveryId = typeof input?.deliveryId === "string" ? input.deliveryId.trim() : undefined;
    const authenticatedPrincipalId = config.connectionContext?.authenticatedPrincipalId;
    const settlementOp = isSettlementOperation(name) ? name : undefined;
    const deliveryScopedClient = Boolean(settlementOp)
      && config.principalRole === "client"
      && typeof input?.settlementCapability === "string"
      && Boolean(deliveryId && authenticatedPrincipalId);

    const receiptPrincipalId = deliveryScopedClient
      ? `authenticated-client:${authenticatedPrincipalId}`
      : [mutationPrincipalId(config.principalId, config.principalRole), liveOwnerContextId(config)].filter(Boolean).join("|owner:");
    const effectiveClientMutationId = deliveryScopedClient ? `delivery-settlement:${deliveryId}` : clientMutationId;

    // P0 #3 (Historical Settlement Replay): separate immutable historical
    // result replay from active-route new-mutation authorization. Runs BEFORE
    // active-route checks so terminal closure, browser restart, or route
    // supersession NEVER blocks exact authenticated replay of an already-
    // committed settlement — and NEVER reopens routes or runs any mutation.
    if (settlementOp && deliveryId && config.db) {
      const effectiveSettlementPrincipal = deliveryScopedClient
        ? authenticatedPrincipalId
        : (authenticatedPrincipalId ?? config.principalId ?? `role:${config.principalRole ?? "reviewer"}`);
      const replayCheck = authorizeHistoricalSettlementReplay({
        database: config.db,
        operation: settlementOp,
        deliveryId,
        authenticatedPrincipalId: effectiveSettlementPrincipal,
        settlementCapability: typeof input?.settlementCapability === "string" ? input.settlementCapability : undefined,
        requireCapability: deliveryScopedClient,
        expectedResourceId: expectedReplayResourceId(settlementOp, input),
        expectedWorkSessionId: typeof input?.sessionId === "string" ? input.sessionId : undefined,
        expectedRouteEpoch: typeof input?.routeEpoch === "number" ? input.routeEpoch : undefined,
        requestInput: input,
      });
      if (replayCheck.ok) {
        // If an abandoned pending receipt existed from a crash right after the
        // authoritative commit, finalize it cleanly so future replays are cached.
        if (config.mutationReceipts && effectiveClientMutationId) {
          const probe = config.mutationReceipts.begin({
            principalId: receiptPrincipalId,
            operation: name,
            clientMutationId: effectiveClientMutationId,
            request,
          });
          if (probe.kind === "pending" && probe.disposition === "abandoned_owner") {
            config.mutationReceipts.resolvePending({
              principalId: receiptPrincipalId,
              operation: name,
              clientMutationId: effectiveClientMutationId,
              request,
              expectedExecutionId: probe.ownerExecutionId ?? null,
              expectedRuntimeGenerationId: probe.ownerRuntimeGenerationId ?? null,
              outcome: "complete",
              result: replayCheck.commit.result,
            });
          } else if (probe.kind === "new") {
            try {
              config.mutationReceipts.complete({
                principalId: receiptPrincipalId,
                operation: name,
                clientMutationId: effectiveClientMutationId,
                request,
                result: replayCheck.commit.result,
                executionId: probe.ownership.executionId,
              });
            } catch {
              config.mutationReceipts.releaseExecution?.(probe.ownership.executionId);
            }
          }
        }
        return replayCheck.commit.result;
      }
      if (replayCheck.kind === "conflict") {
        return {
          content: [{ type: "text" as const, text: replayCheck.message }],
          isError: true as const,
        };
      }
      if (replayCheck.kind === "forbidden") {
        return {
          content: [{ type: "text" as const, text: `Delivery replay authorization failed (${replayCheck.code}): ${replayCheck.message}` }],
          isError: true as const,
        };
      }
    }

    let deliveryAuthority: { kind: "delivery_scoped_webui"; principalId: string; deliveryId: string; envelope: DurableTurnEnvelope } | undefined;
    if (deliveryScopedClient) {
      let authorization;
      if (name === "provide_review_feedback") {
        if (!config.db || typeof input.sessionId !== "string" || typeof input.submissionId !== "string"
          || typeof input.reviewEpoch !== "number" || typeof input.diffSha256 !== "string"
          || typeof input.handoffId !== "string" || typeof input.routeEpoch !== "number") {
          return {
            content: [{ type: "text", text: "Delivery-scoped feedback requires the exact session, submission, review epoch, diff hash, handoff, route epoch, and settlement capability." }],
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
            content: [{ type: "text", text: "Delivery-scoped agent message settlement requires exact sessionId, messageId, deliveryId, and settlementCapability." }],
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
            content: [{ type: "text", text: "Delivery-scoped approval-notice acknowledgement requires exact approvalId, deliveryId, and settlementCapability." }],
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
            content: [{ type: "text", text: "Delivery-scoped supervisor settlement requires exact decisionId, deliveryId, and settlementCapability." }],
            isError: true as const,
          };
        }
        const decisionRow = config.modelDecisions?.getById(input.decisionId);
        if (!decisionRow) {
          return {
            content: [{ type: "text", text: `Supervisor decision ${input.decisionId} was not found.` }],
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
        return { content: [{ type: "text", text: `Delivery authorization failed (${authorization.code}): ${authorization.message}` }], isError: true as const };
      }
      deliveryAuthority = {
        kind: "delivery_scoped_webui",
        principalId: authenticatedPrincipalId!,
        deliveryId: deliveryId!,
        envelope: authorization.envelope,
      };
    }

    const effectiveSettlementPrincipal = deliveryScopedClient
      ? authenticatedPrincipalId!
      : (authenticatedPrincipalId ?? config.principalId ?? `role:${config.principalRole ?? "reviewer"}`);

    return runWithMutationReceipt({
      store: config.mutationReceipts,
      principalId: receiptPrincipalId,
      operation: name,
      // The same authenticated principal can safely retry a delivery after a
      // connector reconnect; changed verdict/content conflicts at this stable
      // per-delivery receipt key and can never create a second continuation.
      clientMutationId: effectiveClientMutationId,
      request,
      ...(settlementOp && config.db ? {
        reconcilePending: () => reconcilePendingSettlement(config, settlementOp, input, effectiveSettlementPrincipal),
      } : {}),
      execute: async () => {
        try {
          return await handler(input, deliveryAuthority);
        } catch (error) {
          // Uncertain exception (possibly after an authoritative commit): NEVER
          // mark retryable and NEVER abandon the durable mutation receipt.
          return {
            content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
            isError: true as const,
          };
        }
      },
    });
  }) as any);
}
