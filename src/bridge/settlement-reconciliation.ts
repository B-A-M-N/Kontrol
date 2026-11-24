/**
 * Protocol-specific authoritative crash reconciliation for abandoned pending
 * mutation receipts (extracted from `src/bridge/app-tool.ts`).
 *
 * Called ONLY when the durable receipt owner belongs to a demonstrably
 * terminated runtime generation (`disposition === "abandoned_owner"`).
 * Reconstructs committed outcomes exclusively from immutable
 * `delivery_settlement_commits` provenance — never from fuzzy text matching or
 * omitted-field wildcards, and never fires duplicate callbacks.
 */
import type { PendingReceiptReconciliation } from "../mutation-receipts.js";
import type { BridgeConfig } from "./context.js";
import {
  getDeliverySettlementCommit,
  hashNormalizedSettlementRequest,
  protocolForSettlementOperation,
  type SettlementOperationName,
} from "../review-browser/settlement-provenance.js";
import { parseCloudSupervisorDecision } from "../supervisor-model/schema.js";
import { TERMINAL_STATUSES } from "../review-workflow.js";

export async function reconcilePendingSettlement(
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
    if (fbRow) return { kind: "uncertain" };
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
