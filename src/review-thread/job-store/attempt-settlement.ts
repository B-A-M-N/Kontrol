/**
 * BrowserAttemptSettlement — single normalized exact-route-epoch-fenced
 * settlement primitive shared by:
 *   - settleForFeedback
 *   - settleForAgentMessage
 *   - settleForSupervisorDecision
 *   - settleForHumanApprovalNotice
 *
 * Guarantees that every browser settlement path enforces exact route-epoch
 * fencing when `routeEpoch` is supplied so a stale route generation can never
 * settle an active turn belonging to another route epoch.
 */
import { eq, sql } from "drizzle-orm";
import type { DatabaseHandle } from "../../db/client.js";
import { reviewThreads } from "../../db/schema.js";
import {
  cleansUpTargetAfterTurn,
  normalizeStoredConversationPolicy,
} from "../conversation-policy.js";

export type BrowserMessageSettlementKind =
  | "review_feedback"
  | "agent_message"
  | "supervisor_decision"
  | "human_approval_notice";

export interface SettleBrowserMessageInput {
  kind: BrowserMessageSettlementKind;
  externalId: string;
  routeEpoch?: number;
  terminalState: "feedback_committed" | "settled";
  verdict?: "approve" | "reject" | "changes_requested" | "cancel" | "non_terminal";
}

export interface BrowserCleanupTarget {
  profileId: string;
  targetId: string;
}

export interface BrowserAttemptSettlementDeps {
  database: DatabaseHandle;
  activeStates: readonly string[];
  emit?: (type: string, sessionId: string, payload: Record<string, unknown>) => void;
  sessionForHandoff: (handoffId: string) => string | undefined;
}

export function createBrowserAttemptSettlement(deps: BrowserAttemptSettlementDeps) {
  const { database, activeStates, emit, sessionForHandoff } = deps;
  const statusesSql = activeStates.map(() => "?").join(",");

  function settleBrowserMessage(input: SettleBrowserMessageInput): {
    settledCount: number;
    cleanupTargets: BrowserCleanupTarget[];
  } {
    const now = new Date().toISOString();
    const messageKindClause =
      input.kind === "review_feedback"
        ? "handoff_id = ?"
        : `handoff_id = ? and kind = '${input.kind}'`;

    const epochClause = input.routeEpoch !== undefined ? "route_epoch = ? and " : "";
    const epochParams: unknown[] = input.routeEpoch !== undefined ? [input.routeEpoch] : [];

    const activeRows = database.sqlite.prepare(`
      select profile_id as profileId,
             attempt_target_id as targetId,
             conversation_policy as conversationPolicy,
             review_thread_id as reviewThreadId
        from review_browser_turns
       where ${epochClause}review_message_id in (
               select id from review_thread_messages where ${messageKindClause}
             )
         and state in (${statusesSql})
    `).all(...epochParams, input.externalId, ...activeStates) as Array<{
      profileId: string;
      targetId: string | null;
      conversationPolicy: string;
      reviewThreadId: string;
    }>;

    const cleanupTargets: BrowserCleanupTarget[] = [];
    const verdict = input.verdict ?? "non_terminal";
    for (const row of activeRows) {
      const policy = normalizeStoredConversationPolicy(row.conversationPolicy);
      if (policy === "fresh_ephemeral" && row.targetId) {
        cleanupTargets.push({ profileId: row.profileId, targetId: row.targetId });
      } else if (
        input.kind === "review_feedback"
        && (policy === "fresh_persistent" || policy === "durable_persistent")
        && cleansUpTargetAfterTurn(policy, verdict)
      ) {
        // On terminal verdicts (approve/reject), release Kontrol's live tab
        // binding on review_threads without deleting the remote conversation.
        database.db.update(reviewThreads).set({
          browserTargetId: null,
          revision: sql`${reviewThreads.revision} + 1`,
        }).where(eq(reviewThreads.id, row.reviewThreadId)).run();
      }
    }

    const settled = database.sqlite.prepare(`
      update review_browser_turns
         set state = ?,
             feedback_committed_at = ?,
             lease_token_sha256 = null,
             lease_expires_at = null
       where ${epochClause}review_message_id in (
               select id from review_thread_messages where ${messageKindClause}
             )
         and state in (${statusesSql})
    `).run(input.terminalState, now, ...epochParams, input.externalId, ...activeStates);

    if (input.kind !== "review_feedback") {
      const eligibleStatuses = input.kind === "agent_message"
        ? "('presented', 'presenting')"
        : "('presented', 'presenting', 'queued')";
      database.sqlite.prepare(`
        update review_thread_messages
           set status = 'settled',
               revision = revision + 1,
               updated_at = ?
         where ${epochClause}${messageKindClause}
           and status in ${eligibleStatuses}
      `).run(now, ...epochParams, input.externalId);
    }

    if (input.kind === "review_feedback" && emit && settled.changes > 0) {
      const settleSession = sessionForHandoff(input.externalId);
      if (settleSession) {
        emit("reviewer.browser_turn.settled", settleSession, {
          handoffId: input.externalId,
          routeEpoch: input.routeEpoch,
          settled: settled.changes,
        });
      }
    }

    return { settledCount: settled.changes, cleanupTargets };
  }

  return {
    settleBrowserMessage,
    settleForFeedback(input: { handoffId: string; routeEpoch: number; verdict?: "approve" | "reject" | "changes_requested" | "cancel" | "non_terminal" }): BrowserCleanupTarget[] {
      return settleBrowserMessage({
        kind: "review_feedback",
        externalId: input.handoffId,
        routeEpoch: input.routeEpoch,
        terminalState: "feedback_committed",
        verdict: input.verdict,
      }).cleanupTargets;
    },
    settleForAgentMessage(input: { agentMessageId: string; routeEpoch: number }): BrowserCleanupTarget[] {
      return database.sqlite.transaction(() =>
        settleBrowserMessage({
          kind: "agent_message",
          externalId: input.agentMessageId,
          routeEpoch: input.routeEpoch,
          terminalState: "settled",
        }).cleanupTargets,
      )();
    },
    settleForSupervisorDecision(input: { decisionId: string; routeEpoch?: number }): BrowserCleanupTarget[] {
      return database.sqlite.transaction(() =>
        settleBrowserMessage({
          kind: "supervisor_decision",
          externalId: input.decisionId,
          routeEpoch: input.routeEpoch,
          terminalState: "settled",
        }).cleanupTargets,
      )();
    },
    settleForHumanApprovalNotice(input: { approvalId: string; routeEpoch?: number }): BrowserCleanupTarget[] {
      return database.sqlite.transaction(() =>
        settleBrowserMessage({
          kind: "human_approval_notice",
          externalId: input.approvalId,
          routeEpoch: input.routeEpoch,
          terminalState: "settled",
        }).cleanupTargets,
      )();
    },
  };
}
