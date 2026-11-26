/**
 * Explicit recovery and watchdog abandonment for uncertain or draft-stranded
 * browser review attempts (B-009, Section 5).
 *
 * Consolidates shared recovery admission validation across both
 * `resolveUncertainAttemptForRetry` and `resolvePreparedDraftForRetry`, while
 * retaining distinct preconditions for definitely-unsent drafts versus
 * potentially-accepted uncertain submissions.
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
import { normalizeStoredConversationPolicy } from "../conversation-policy.js";
import { evaluateDurableAttemptDisposition } from "../../review-browser/targets/target-lifecycle-authority.js";
import {
  ACTIVE_TURN_STATES,
  resolveAttemptConversationAuthority,
  sha256,
  type BrowserTurnEventSink,
} from "./types.js";

function validateSharedRecoveryAdmission(
  database: DatabaseHandle,
  input: {
    attemptId: string;
    reviewThreadId: string;
    routeEpoch: number;
    expectedState: "uncertain" | "blocked_browser";
    allowedMessageStatuses: readonly string[];
    now: string;
    requireConversationAuthority: boolean;
  },
) {
  const attempt = database.db
    .select()
    .from(reviewBrowserTurns)
    .where(eq(reviewBrowserTurns.id, input.attemptId))
    .get();
  if (
    !attempt
    || attempt.reviewThreadId !== input.reviewThreadId
    || attempt.routeEpoch !== input.routeEpoch
    || attempt.state !== input.expectedState
  ) {
    throw new Error(
      input.expectedState === "uncertain"
        ? "The exact uncertain browser attempt is unavailable or has already been reconciled."
        : "The exact blocked draft attempt is unavailable or not eligible for draft recovery.",
    );
  }
  if (attempt.leaseExpiresAt && Date.parse(attempt.leaseExpiresAt) > Date.parse(input.now)) {
    throw new Error("The browser attempt still has a live dispatch lease; wait for its owner to finish before recovery.");
  }
  const thread = database.db
    .select()
    .from(reviewThreads)
    .where(eq(reviewThreads.id, attempt.reviewThreadId))
    .get();
  const route = thread
    ? database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get()
    : undefined;
  const message = database.db
    .select()
    .from(reviewThreadMessages)
    .where(eq(reviewThreadMessages.id, attempt.reviewMessageId))
    .get();
  const handoff = message
    ? database.db.select().from(reviewHandoffs).where(eq(reviewHandoffs.id, message.handoffId)).get()
    : undefined;
  const convAuthority = !input.requireConversationAuthority
    ? { ok: true }
    : thread
      ? resolveAttemptConversationAuthority(attempt, thread)
      : { ok: false };

  if (
    !thread
    || thread.status !== "active"
    || thread.routeEpoch !== input.routeEpoch
    || !route
    || route.status !== "active"
    || route.routeEpoch !== input.routeEpoch
    || route.deliveryTransport !== "native_cdp"
    || route.browserProfileId !== attempt.profileId
    || thread.browserProfileId !== attempt.profileId
    || !convAuthority.ok
    || !message
    || message.threadId !== thread.id
    || message.routeEpoch !== input.routeEpoch
    || !input.allowedMessageStatuses.includes(message.status)
    || handoff?.status === "feedback_committed"
  ) {
    throw new Error("The attempt no longer matches the active route, exact conversation, or unresolved message; it remains fenced.");
  }

  return { attempt, thread, route, message };
}

export function createAttemptRecovery(deps: {
  database: DatabaseHandle;
  emit?: BrowserTurnEventSink;
  sessionForHandoff: (handoffId: string) => string | undefined;
}) {
  const { database, emit, sessionForHandoff } = deps;

  return {
    resolveUncertainAttemptForRetry(input: {
      attemptId: string;
      reviewThreadId: string;
      routeEpoch: number;
      reviewerPrincipalId: string;
      confirmPromptAbsent: true;
      inspectionEvidence: string;
    }): { messageId: string; messageRevision: number; resolutionSha256: string } {
      const inspectionEvidence = input.inspectionEvidence.trim();
      if (!input.reviewerPrincipalId.trim() || input.confirmPromptAbsent !== true || inspectionEvidence.length < 12) {
        throw new Error("Recovery requires an authenticated reviewer, explicit prompt-absent confirmation, and a concise inspection note.");
      }
      const now = new Date().toISOString();
      const evidenceSha256 = sha256(inspectionEvidence);
      return database.sqlite.transaction(() => {
        const { attempt, thread, message } = validateSharedRecoveryAdmission(database, {
          attemptId: input.attemptId,
          reviewThreadId: input.reviewThreadId,
          routeEpoch: input.routeEpoch,
          expectedState: "uncertain",
          allowedMessageStatuses: ["presenting", "presented"],
          now,
          requireConversationAuthority: true,
        });
        const updatedAttempt = database.db.update(reviewBrowserTurns).set({
          state: "recovered",
          errorCode: "operator_confirmed_prompt_absent",
          leaseTokenSha256: null,
          leaseExpiresAt: null,
        }).where(and(
          eq(reviewBrowserTurns.id, attempt.id),
          eq(reviewBrowserTurns.state, "uncertain"),
          sql`(${reviewBrowserTurns.leaseExpiresAt} is null or ${reviewBrowserTurns.leaseExpiresAt} <= ${now})`,
        )).run();
        if (updatedAttempt.changes !== 1) throw new Error("The uncertain browser attempt changed while recovery was being committed.");
        const updatedMessage = database.db.update(reviewThreadMessages).set({
          status: "queued",
          revision: sql`${reviewThreadMessages.revision} + 1`,
          updatedAt: now,
        }).where(and(
          eq(reviewThreadMessages.id, message.id),
          eq(reviewThreadMessages.revision, message.revision),
          sql`${reviewThreadMessages.status} in ('presenting', 'presented')`,
        )).run();
        if (updatedMessage.changes !== 1) throw new Error("The reviewer message changed while recovery was being committed.");
        database.db.insert(reviewBrowserTurnResolutions).values({
          attemptId: attempt.id,
          reviewThreadId: thread.id,
          routeEpoch: input.routeEpoch,
          reviewerPrincipalId: input.reviewerPrincipalId,
          resolution: "confirmed_prompt_absent_requeue",
          evidenceSha256,
          createdAt: now,
        }).run();
        return { messageId: message.id, messageRevision: message.revision + 1, resolutionSha256: evidenceSha256 };
      })();
    },

    /**
     * Explicit operator recovery for a stranded pre-send `blocked_browser`
     * draft attempt (B-009, Section 5). Enforces shared route/lease/thread
     * admission, refuses attempts with submission/acceptance evidence, and
     * verifies observed draft digest provenance when supplied.
     */
    resolvePreparedDraftForRetry(input: {
      attemptId: string;
      reviewThreadId: string;
      routeEpoch: number;
      reviewerPrincipalId: string;
      inspectionEvidence: string;
      observedDraftSha256?: string;
      recoveryAction: "confirmed_draft_removed" | "confirmed_current_draft_retained";
    }): { messageId: string; messageRevision: number; resolutionSha256: string; profileId: string } {
      const inspectionEvidence = input.inspectionEvidence.trim();
      if (!input.reviewerPrincipalId.trim() || inspectionEvidence.length < 12) {
        throw new Error("Draft recovery requires an authenticated reviewer and a concise inspection note.");
      }
      if (
        input.recoveryAction !== "confirmed_draft_removed"
        && input.recoveryAction !== "confirmed_current_draft_retained"
      ) {
        throw new Error("Draft recovery requires an explicit recoveryAction ('confirmed_draft_removed' or 'confirmed_current_draft_retained').");
      }
      const now = new Date().toISOString();
      const recoveryAction = input.recoveryAction;
      const suppliedDigest = input.observedDraftSha256?.trim() || undefined;
      const evidenceSha256 = sha256(`${recoveryAction}:${suppliedDigest ?? ""}:${inspectionEvidence}`);
      return database.sqlite.transaction(() => {
        const { attempt, message } = validateSharedRecoveryAdmission(database, {
          attemptId: input.attemptId,
          reviewThreadId: input.reviewThreadId,
          routeEpoch: input.routeEpoch,
          expectedState: "blocked_browser",
          allowedMessageStatuses: ["presenting", "queued"],
          now,
          requireConversationAuthority: false,
        });
        // Preserve uncertainty fencing if prior submission or acceptance cannot be ruled out!
        if (
          attempt.submittedAt
          || attempt.acceptanceEvidenceJson
          || attempt.deliveryPhase === "submission_dispatched"
          || attempt.deliveryPhase === "acceptance_observed"
          || attempt.deliveryPhase === "acceptance_uncertain"
        ) {
          throw new Error(
            "Attempt crossed the submission boundary or carries acceptance evidence; use uncertain-attempt reconciliation instead of draft recovery.",
          );
        }
        const storedObservedSha = attempt.observedDraftSha256 ?? attempt.draftSha256 ?? undefined;
        if (storedObservedSha && !suppliedDigest) {
          throw new Error(
            `Draft recovery requires exact observedDraftSha256 matching the persisted draft (${storedObservedSha}).`,
          );
        }
        if (suppliedDigest && storedObservedSha && suppliedDigest !== storedObservedSha) {
          throw new Error(
            `Observed draft digest mismatch: expected ${storedObservedSha}, got ${suppliedDigest}.`,
          );
        }
        const updatedAttempt = database.db.update(reviewBrowserTurns).set({
          state: "recovered",
          draftPresent: 0,
          errorCode: recoveryAction === "confirmed_current_draft_retained"
            ? "operator_recovered_current_draft_retained"
            : "operator_recovered_prepared_draft",
          leaseTokenSha256: null,
          leaseExpiresAt: null,
        }).where(and(
          eq(reviewBrowserTurns.id, attempt.id),
          eq(reviewBrowserTurns.state, "blocked_browser"),
          sql`(${reviewBrowserTurns.leaseExpiresAt} is null or ${reviewBrowserTurns.leaseExpiresAt} <= ${now})`,
        )).run();
        if (updatedAttempt.changes !== 1) throw new Error("The blocked draft attempt changed during recovery.");
        let nextRevision = message.revision;
        if (message.status === "presenting") {
          const updatedMessage = database.db.update(reviewThreadMessages).set({
            status: "queued",
            revision: sql`${reviewThreadMessages.revision} + 1`,
            updatedAt: now,
          }).where(and(
            eq(reviewThreadMessages.id, message.id),
            eq(reviewThreadMessages.revision, message.revision),
            eq(reviewThreadMessages.status, "presenting"),
          )).run();
          if (updatedMessage.changes !== 1) throw new Error("The reviewer message changed during draft recovery.");
          nextRevision = message.revision + 1;
        }
        database.db.insert(reviewBrowserTurnResolutions).values({
          attemptId: attempt.id,
          reviewThreadId: attempt.reviewThreadId,
          routeEpoch: input.routeEpoch,
          reviewerPrincipalId: input.reviewerPrincipalId,
          resolution: recoveryAction === "confirmed_current_draft_retained"
            ? "prepared_draft_retained_requeue"
            : "prepared_draft_recovered_requeue",
          evidenceSha256,
          createdAt: now,
        }).onConflictDoNothing().run();
        return {
          messageId: message.id,
          messageRevision: nextRevision,
          resolutionSha256: evidenceSha256,
          profileId: attempt.profileId,
        };
      })();
    },

    abandonSupervisorDecision(input: {
      decisionId: string;
      reasonCode: string;
      reason?: string;
    }): { abandonedTurns: number; freshTargets: Array<{ profileId: string; targetId: string; attemptId: string }> } {
      const now = new Date().toISOString();
      const statuses = ACTIVE_TURN_STATES.map(() => "?").join(",");
      const evidenceDigest = sha256(`watchdog_abandoned:${input.decisionId}:${input.reasonCode}:${input.reason ?? ""}`);
      const outcome = database.sqlite.transaction(() => {
        const activeRows = database.sqlite.prepare(`
          select id, review_thread_id as reviewThreadId, route_epoch as routeEpoch,
                 profile_id as profileId, conversation_policy as conversationPolicy,
                 attempt_target_id as attemptTargetId, state,
                 submitted_at as submittedAt, delivery_phase as deliveryPhase,
                 draft_present as draftPresent, observed_draft_kind as observedDraftKind,
                 target_disposition as targetDisposition
          from review_browser_turns
          where review_message_id in (
            select id from review_thread_messages where handoff_id = ? and kind = 'supervisor_decision'
          )
          and state in (${statuses})
        `).all(input.decisionId, ...ACTIVE_TURN_STATES) as Array<{
          id: string;
          reviewThreadId: string;
          routeEpoch: number;
          profileId: string;
          conversationPolicy: string;
          attemptTargetId: string | null;
          state: string;
          submittedAt: string | null;
          deliveryPhase: string | null;
          draftPresent: number | null;
          observedDraftKind: string | null;
          targetDisposition: string | null;
        }>;

        const freshTargets: Array<{ profileId: string; targetId: string; attemptId: string }> = [];
        for (const row of activeRows) {
          const policy = normalizeStoredConversationPolicy(row.conversationPolicy);
          const disposition = evaluateDurableAttemptDisposition({
            ...row,
            conversationPolicy: policy,
          });
          const nextState = disposition === "retain_uncertain_submission" ? "uncertain" : "failed";
          database.sqlite.prepare(`
            update review_browser_turns
            set state = ?, error_code = ?, target_disposition = ?, lease_token_sha256 = null, lease_expires_at = null
            where id = ?
          `).run(nextState, input.reasonCode, disposition, row.id);
          database.db.insert(reviewBrowserTurnResolutions).values({
            attemptId: row.id,
            reviewThreadId: row.reviewThreadId,
            routeEpoch: row.routeEpoch,
            reviewerPrincipalId: "supervisor-watchdog",
            resolution: "watchdog_abandoned",
            reasonCode: input.reasonCode,
            evidenceSha256: evidenceDigest,
            createdAt: now,
          }).onConflictDoNothing().run();
          // K-148-006: Only positively disposable owned fresh targets may be
          // submitted to TargetLifecycleAuthority; uncertain submissions,
          // prepared drafts, foreign drafts, and bound tabs are NEVER closed.
          if (policy === "fresh_ephemeral" && row.attemptTargetId && disposition === "dispose_owned_empty_target") {
            freshTargets.push({ profileId: row.profileId, targetId: row.attemptTargetId, attemptId: row.id });
          }
        }
        database.sqlite.prepare(`
          update review_thread_messages
          set status = 'failed', revision = revision + 1, updated_at = ?
          where handoff_id = ? and kind = 'supervisor_decision'
            and status in ('awaiting_activation', 'queued', 'presenting', 'presented', 'reviewer_claimed')
        `).run(now, input.decisionId);
        return { abandonedTurns: activeRows.length, freshTargets };
      })();
      if (emit && outcome.abandonedTurns > 0) {
        const sess = sessionForHandoff(input.decisionId);
        if (sess) {
          emit("reviewer.browser_turn.terminal", sess, {
            decisionId: input.decisionId,
            reasonCode: input.reasonCode,
            abandonedTurns: outcome.abandonedTurns,
          });
        }
      }
      return outcome;
    },
  };
}
