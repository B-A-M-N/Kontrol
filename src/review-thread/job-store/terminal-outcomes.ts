/**
 * Durable terminal outcome recording & projection for unrecoverable browser
 * review attempts.
 */
import { and, eq, sql } from "drizzle-orm";
import type { DatabaseHandle } from "../../db/client.js";
import {
  reviewBrowserTurnResolutions,
  reviewBrowserTurns,
  reviewHandoffs,
  reviewRoutes,
  reviewThreadMessages,
  reviewThreads,
} from "../../db/schema.js";
import {
  resolveAttemptConversationAuthority,
  sha256,
  TERMINAL_ELIGIBLE_STATES,
  type BrowserTurnEventSink,
  type TerminalOutcome,
  type TerminalOutcomeInput,
  type TerminalOutcomeRecord,
} from "./types.js";

export function createTerminalOutcomeAuthority(deps: {
  database: DatabaseHandle;
  emit?: BrowserTurnEventSink;
  sessionForThread: (threadId: string) => string | undefined;
}) {
  const { database, emit, sessionForThread } = deps;

  return {
    recordTerminalOutcome(input: TerminalOutcomeInput): TerminalOutcome {
      if (input.classification !== "reviewer_unrecoverable") {
        throw new Error("Unknown terminal reviewer classification; only reviewer_unrecoverable is supported.");
      }
      const reasonCode = input.reasonCode.trim();
      if (!/^[a-z0-9_]{1,120}$/.test(reasonCode)) {
        throw new Error("Terminal outcome requires a bounded snake_case reason code.");
      }
      const inspectionEvidence = input.inspectionEvidence.trim();
      if (!input.reviewerPrincipalId.trim() || inspectionEvidence.length < 12) {
        throw new Error("Terminal outcome requires an authenticated reviewer and a concise inspection note.");
      }
      const now = new Date().toISOString();
      const evidenceSha256 = sha256(inspectionEvidence);
      const outcome = database.sqlite.transaction(() => {
        const attempt = database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, input.attemptId)).get();
        if (!attempt || attempt.reviewThreadId !== input.reviewThreadId || attempt.routeEpoch !== input.routeEpoch) {
          throw new Error("The browser attempt is already terminal or was never dispatched; it cannot be declared terminal.");
        }
        if (attempt.leaseExpiresAt && Date.parse(attempt.leaseExpiresAt) > Date.parse(now)) {
          throw new Error("The browser attempt still has a live dispatch lease; wait for its owner to finish before declaring it terminal.");
        }
        if (!(TERMINAL_ELIGIBLE_STATES as readonly string[]).includes(attempt.state)) {
          throw new Error("The browser attempt is already terminal or was never dispatched; it cannot be declared terminal.");
        }
        const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, attempt.reviewThreadId)).get();
        const route = thread && database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
        const message = database.db.select().from(reviewThreadMessages).where(eq(reviewThreadMessages.id, attempt.reviewMessageId)).get();
        const handoff = message && database.db.select().from(reviewHandoffs).where(eq(reviewHandoffs.id, message.handoffId)).get();
        const convAuthority = thread ? resolveAttemptConversationAuthority(attempt, thread) : { ok: false };
        if (handoff?.status === "feedback_committed") {
          throw new Error("Reviewer feedback is already committed for this handoff; a terminal outcome cannot override a verdict.");
        }
        if (!thread || thread.status !== "active" || thread.routeEpoch !== input.routeEpoch
          || thread.reviewerPrincipalId !== input.reviewerPrincipalId
          || !route || route.status !== "active" || route.routeEpoch !== input.routeEpoch
          || route.deliveryTransport !== "native_cdp" || route.browserProfileId !== attempt.profileId
          || thread.browserProfileId !== attempt.profileId
          || !convAuthority.ok
          || !message || message.threadId !== thread.id || message.routeEpoch !== input.routeEpoch
          || !["presenting", "presented"].includes(message.status)) {
          throw new Error("Only the bound reviewer principal can declare this unresolved attempt terminal on its exact conversation.");
        }
        const latestPartial = database.sqlite.prepare(`select seq, text_sha256 as textSha256
          from review_browser_partial_observations where attempt_id = ? order by seq desc limit 1`)
          .get(attempt.id) as { seq: number; textSha256: string } | undefined;
        const updatedAttempt = database.db.update(reviewBrowserTurns).set({
          state: "failed",
          errorCode: "reviewer_unrecoverable",
          leaseTokenSha256: null,
          leaseExpiresAt: null,
        }).where(and(
          eq(reviewBrowserTurns.id, attempt.id),
          sql`${reviewBrowserTurns.state} in (${sql.join(TERMINAL_ELIGIBLE_STATES.map((status) => sql`${status}`), sql`, `)})`,
          sql`(${reviewBrowserTurns.leaseExpiresAt} is null or ${reviewBrowserTurns.leaseExpiresAt} <= ${now})`,
        )).run();
        if (updatedAttempt.changes !== 1) throw new Error("The browser attempt changed while the terminal outcome was being committed.");
        const updatedMessage = database.db.update(reviewThreadMessages).set({
          status: "failed",
          revision: sql`${reviewThreadMessages.revision} + 1`,
          updatedAt: now,
        }).where(and(
          eq(reviewThreadMessages.id, message.id),
          eq(reviewThreadMessages.revision, message.revision),
          sql`${reviewThreadMessages.status} in ('presenting', 'presented')`,
        )).run();
        if (updatedMessage.changes !== 1) throw new Error("The reviewer message changed while the terminal outcome was being committed.");
        database.db.insert(reviewBrowserTurnResolutions).values({
          attemptId: attempt.id,
          reviewThreadId: thread.id,
          routeEpoch: input.routeEpoch,
          reviewerPrincipalId: input.reviewerPrincipalId,
          resolution: "reviewer_unrecoverable",
          reasonCode,
          evidenceSha256,
          createdAt: now,
        }).run();
        return {
          attemptId: attempt.id,
          classification: "reviewer_unrecoverable" as const,
          reasonCode,
          evidenceSha256,
          partialSeq: latestPartial?.seq ?? null,
          partialSha256: latestPartial?.textSha256 ?? null,
          partialComplete: false as const,
          lastProgressAt: attempt.lastProgressAt ?? undefined,
        };
      })();
      const terminalSession = sessionForThread(input.reviewThreadId);
      if (emit && terminalSession) {
        emit("reviewer.browser_turn.terminal", terminalSession, {
          attemptId: outcome.attemptId,
          classification: outcome.classification,
          reasonCode: outcome.reasonCode,
          evidenceSha256: outcome.evidenceSha256,
          routeEpoch: input.routeEpoch,
        });
      }
      return outcome;
    },

    getTerminalOutcome(input: { reviewThreadId: string }): TerminalOutcomeRecord | undefined {
      const row = database.sqlite.prepare(`select r.attempt_id as attemptId, r.review_thread_id as reviewThreadId,
          r.route_epoch as routeEpoch, r.reviewer_principal_id as reviewerPrincipalId, r.resolution,
          r.reason_code as reasonCode, r.evidence_sha256 as evidenceSha256, r.created_at as createdAt,
          t.state as attemptState, t.error_code as attemptErrorCode, t.last_progress_at as lastProgressAt
        from review_browser_turn_resolutions r
        join review_browser_turns t on t.id = r.attempt_id
        where r.review_thread_id = ? and r.resolution = 'reviewer_unrecoverable'
        order by r.created_at desc, r.attempt_id desc limit 1`)
        .get(input.reviewThreadId) as {
          attemptId: string;
          reviewThreadId: string;
          routeEpoch: number;
          reviewerPrincipalId: string;
          resolution: string;
          reasonCode: string | null;
          evidenceSha256: string;
          createdAt: string;
          attemptState: string;
          attemptErrorCode: string | null;
          lastProgressAt: string | null;
        } | undefined;
      if (!row || row.resolution !== "reviewer_unrecoverable") return undefined;
      const partial = database.sqlite.prepare(`select seq, text_sha256 as textSha256, text_prefix as textPrefix, captured_at as capturedAt
        from review_browser_partial_observations where attempt_id = ? order by seq desc limit 1`)
        .get(row.attemptId) as { seq: number; textSha256: string; textPrefix: string; capturedAt: string } | undefined;
      return {
        attemptId: row.attemptId,
        classification: "reviewer_unrecoverable",
        reasonCode: row.reasonCode ?? "unspecified",
        evidenceSha256: row.evidenceSha256,
        partialSeq: partial?.seq ?? null,
        partialSha256: partial?.textSha256 ?? null,
        partialComplete: false,
        lastProgressAt: row.lastProgressAt ?? undefined,
        reviewThreadId: row.reviewThreadId,
        routeEpoch: row.routeEpoch,
        reviewerPrincipalId: row.reviewerPrincipalId,
        createdAt: row.createdAt,
        attemptState: row.attemptState,
        attemptErrorCode: row.attemptErrorCode,
        partialPrefix: partial?.textPrefix ?? null,
        partialCapturedAt: partial?.capturedAt ?? null,
      };
    },
  };
}
