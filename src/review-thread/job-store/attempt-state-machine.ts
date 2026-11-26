/**
 * Attempt state-machine, draft-phase persistence, project-policy receipt stamping,
 * and conversation-binding mutations for browser review turns.
 *
 * K-001 transactional guarantees:
 *  - `draft_prepared` is persisted BEFORE `dispatching` (the send boundary).
 *  - Once an attempt enters `dispatching`, `blocked_auth`/`blocked_browser`/`failed`
 *    NEVER requeue `review_thread_messages` back to `queued`; post-send uncertainty
 *    remains fenced pending exact reconciliation.
 *  - When `draftPresent` is true (a Kontrol draft sits in the composer), requeue is
 *    suppressed unless explicitly authorized so Kontrol never spawns duplicate tabs
 *    for the same stranded draft.
 */
import { and, eq, sql } from "drizzle-orm";
import type { DatabaseHandle } from "../../db/client.js";
import {
  reviewBrowserTurns,
  reviewRoutes,
  reviewThreadMessages,
  reviewThreads,
} from "../../db/schema.js";
import {
  isDurableDispatchPolicy,
  isFreshDispatchPolicy,
  normalizeStoredConversationPolicy,
  type BrowserConversationPolicyKind,
} from "../conversation-policy.js";
import type {
  ComposerDraftObservation,
  DeliveryPhase,
  DraftOwnerState,
  PromptAcceptanceEvidence,
  TargetDisposition,
  TargetOwnership,
} from "../../review-browser/turn-types.js";
import {
  ACTIVE_TURN_STATES,
  asAttempt,
  sha256,
  type BrowserTurnEventSink,
  type ReviewerAttempt,
} from "./types.js";

export interface TransitionTurnInput {
  attemptId: string;
  leaseToken: string;
  profileId: string;
  browserGeneration: number;
  nextStatus:
    | "browser_ready"
    | "dispatching"
    | "prompt_accepted"
    | "model_generating"
    | "generation_finished"
    | "awaiting_feedback"
    | "uncertain"
    | "blocked_auth"
    | "blocked_browser"
    | "failed";
  errorCode?: string;
  deliveryPhase?: DeliveryPhase;
  draftPresent?: boolean;
  draftSha256?: string;
  observedDraft?: ComposerDraftObservation;
  observedDraftOwnerState?: DraftOwnerState;
  targetDisposition?: TargetDisposition;
  acceptanceEvidence?: PromptAcceptanceEvidence;
  /** Explicitly control whether a pre-dispatch blocked/failed transition requeues the message. */
  requeueMessage?: boolean;
}

export function createAttemptStateMachine(deps: {
  database: DatabaseHandle;
  emit?: BrowserTurnEventSink;
  sessionForThread: (threadId: string) => string | undefined;
}) {
  const { database, emit, sessionForThread } = deps;

  return {
    recordDraftPrepared(input: {
      attemptId: string;
      leaseToken: string;
      profileId: string;
      browserGeneration: number;
      draftSha256: string;
    }): ReviewerAttempt {
      const now = new Date().toISOString();
      return database.sqlite.transaction(() => {
        const row = database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, input.attemptId)).get();
        if (!row || row.profileId !== input.profileId || row.browserGeneration !== input.browserGeneration
          || !row.leaseTokenSha256 || sha256(input.leaseToken) !== row.leaseTokenSha256
          || !row.leaseExpiresAt || Date.parse(row.leaseExpiresAt) <= Date.now()
          || !["leased", "browser_ready"].includes(row.state)) {
          throw new Error("Browser turn lease is stale, expired, or ineligible for draft_prepared recording.");
        }
        database.db.update(reviewBrowserTurns).set({
          deliveryPhase: "draft_prepared",
          draftPreparedAt: now,
          draftSha256: input.draftSha256,
          draftPresent: 1,
          lastProgressAt: now,
        }).where(and(
          eq(reviewBrowserTurns.id, row.id),
          eq(reviewBrowserTurns.leaseTokenSha256, row.leaseTokenSha256),
        )).run();
        return asAttempt(database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, row.id)).get()!);
      })();
    },

    transition(input: TransitionTurnInput): ReviewerAttempt {
      const now = new Date().toISOString();
      let fromState: string | undefined;
      const attempted = database.sqlite.transaction(() => {
        const row = database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, input.attemptId)).get();
        fromState = row?.state;
        if (!row || row.profileId !== input.profileId || row.browserGeneration !== input.browserGeneration
          || !row.leaseTokenSha256 || sha256(input.leaseToken) !== row.leaseTokenSha256
          || !row.leaseExpiresAt || Date.parse(row.leaseExpiresAt) <= Date.now()
          || !ACTIVE_TURN_STATES.includes(row.state as typeof ACTIVE_TURN_STATES[number])) {
          throw new Error("Browser turn lease is stale, expired, or owned by another profile generation.");
        }
        if (["blocked_auth", "blocked_browser", "failed"].includes(input.nextStatus)
          && ["prompt_accepted", "model_generating", "generation_finished", "awaiting_feedback"].includes(row.state)) {
          throw new Error("A submitted review prompt cannot be requeued from a blocked or failed state; reconcile its exact conversation or preserve uncertainty.");
        }
        const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, row.reviewThreadId)).get();
        const route = thread && database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
        if (!thread || !route || route.status !== "active" || route.deliveryTransport !== "native_cdp"
          || route.routeEpoch !== row.routeEpoch || route.browserProfileId !== input.profileId
          || thread.routeEpoch !== row.routeEpoch || thread.browserProfileId !== input.profileId) {
          throw new Error("Browser turn was fenced by route, profile, generation, conversation, or binding revision change.");
        }
        if (isDurableDispatchPolicy(row.conversationPolicy as BrowserConversationPolicyKind)) {
          if (thread.browserGeneration !== input.browserGeneration || thread.conversationBindingStatus !== "bound"
            || thread.conversationFingerprint !== row.conversationFingerprint
            || thread.conversationBindingRevision !== row.bindingRevision) {
            throw new Error("Browser turn was fenced by route, profile, generation, conversation, or binding revision change.");
          }
        }

        const inferredPhase: DeliveryPhase | undefined = input.deliveryPhase ?? (
          input.nextStatus === "browser_ready"
            ? "destination_verified"
            : input.nextStatus === "dispatching"
              ? "submission_dispatched"
              : input.nextStatus === "prompt_accepted"
                ? "acceptance_observed"
                : input.nextStatus === "uncertain"
                  ? "acceptance_uncertain"
                  : undefined
        );
        const update: Record<string, unknown> = {
          state: input.nextStatus,
          errorCode: input.errorCode ?? null,
          ...(inferredPhase ? { deliveryPhase: inferredPhase } : {}),
        };
        if (input.draftPresent !== undefined) {
          update.draftPresent = input.draftPresent ? 1 : 0;
          if (input.draftPresent && !row.draftPreparedAt) update.draftPreparedAt = now;
        }
        if (input.draftSha256 !== undefined) {
          update.draftSha256 = input.draftSha256;
        }
        if (input.observedDraft !== undefined) {
          update.observedDraftKind = input.observedDraft.kind;
          if (input.observedDraft.kind === "expected_draft") {
            update.observedDraftSha256 = input.observedDraft.observedSha256;
            update.observedDraftAttemptId = input.observedDraft.attemptId || row.id;
          } else if (input.observedDraft.kind === "other_kontrol_draft") {
            update.observedDraftSha256 = input.observedDraft.observedSha256;
            update.observedDraftAttemptId = input.observedDraft.observedAttemptId ?? null;
          } else if (input.observedDraft.kind === "foreign_draft") {
            update.observedDraftSha256 = input.observedDraft.observedSha256;
            update.observedDraftAttemptId = null;
          } else {
            update.observedDraftSha256 = null;
            update.observedDraftAttemptId = null;
          }
        }
        if (input.observedDraftOwnerState !== undefined) {
          update.observedDraftOwnerState = input.observedDraftOwnerState;
        }
        if (input.targetDisposition !== undefined) {
          update.targetDisposition = input.targetDisposition;
        }
        if (input.acceptanceEvidence) {
          update.acceptanceEvidenceJson = JSON.stringify(input.acceptanceEvidence);
        }
        if (input.nextStatus === "prompt_accepted") {
          update.submittedAt = now;
          update.draftPresent = 0;
        }
        if (input.nextStatus === "model_generating") {
          update.generationStartedAt = now;
          update.generationStartedObservationId = `${row.id}:chatgpt-dom:start`;
          update.lastProgressAt = now;
        }
        if (input.nextStatus === "generation_finished" || input.nextStatus === "prompt_accepted") {
          update.lastProgressAt = now;
        }
        if (input.nextStatus === "generation_finished") {
          update.generationFinishedAt = now;
          update.generationFinishedObservationId = `${row.id}:chatgpt-dom:finish`;
        }
        if (["blocked_auth", "blocked_browser", "failed"].includes(input.nextStatus)) {
          update.leaseTokenSha256 = null;
          update.leaseExpiresAt = null;
        }
        const changed = database.db.update(reviewBrowserTurns).set(update).where(and(
          eq(reviewBrowserTurns.id, row.id),
          eq(reviewBrowserTurns.leaseTokenSha256, row.leaseTokenSha256),
          eq(reviewBrowserTurns.state, row.state),
        )).run();
        if (changed.changes !== 1) throw new Error("Browser turn status compare-and-swap failed.");

        if (input.nextStatus === "prompt_accepted") {
          database.db.update(reviewThreadMessages).set({
            status: "presented",
            revision: sql`${reviewThreadMessages.revision} + 1`,
            updatedAt: now,
          }).where(and(
            eq(reviewThreadMessages.id, row.reviewMessageId),
            eq(reviewThreadMessages.status, "presenting"),
          )).run();
        }

        // K-001: Only release the message back to `queued` when:
        //   1. The irreversible send boundary (`dispatching`) was NOT crossed.
        //   2. No Kontrol draft is stranded in the composer (unless caller explicitly permits requeue).
        //   3. Caller did not explicitly fence requeuing (`requeueMessage !== false`).
        const effectiveDraftPresent = input.draftPresent ?? Boolean(row.draftPresent);
        const safeToRequeue =
          ["blocked_auth", "blocked_browser", "failed"].includes(input.nextStatus)
          && ["leased", "browser_ready"].includes(row.state)
          && !effectiveDraftPresent
          && input.requeueMessage !== false;

        if (safeToRequeue) {
          database.db.update(reviewThreadMessages).set({
            status: "queued",
            revision: sql`${reviewThreadMessages.revision} + 1`,
            updatedAt: now,
          }).where(and(
            eq(reviewThreadMessages.id, row.reviewMessageId),
            eq(reviewThreadMessages.status, "presenting"),
          )).run();
        }

        return asAttempt(database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, row.id)).get()!);
      })();

      if (emit) {
        const transitionSession = sessionForThread(attempted.reviewThreadId);
        if (transitionSession) {
          emit("reviewer.browser_turn.transition", transitionSession, {
            attemptId: attempted.id,
            from: fromState,
            to: input.nextStatus,
            deliveryPhase: attempted.deliveryPhase,
            draftPresent: attempted.draftPresent,
            routeEpoch: attempted.routeEpoch,
            errorCode: input.errorCode ?? null,
          });
        }
      }
      return attempted;
    },

    bindFreshAttemptTarget(input: {
      attemptId: string;
      leaseToken: string;
      profileId: string;
      browserGeneration: number;
      targetId: string;
      targetOwnership?: TargetOwnership;
    }): ReviewerAttempt {
      return database.sqlite.transaction(() => {
        const row = database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, input.attemptId)).get();
        if (!row || !isFreshDispatchPolicy(row.conversationPolicy as BrowserConversationPolicyKind) || row.profileId !== input.profileId
          || row.browserGeneration !== input.browserGeneration
          || !row.leaseTokenSha256 || sha256(input.leaseToken) !== row.leaseTokenSha256
          || !row.leaseExpiresAt || Date.parse(row.leaseExpiresAt) <= Date.now()) {
          throw new Error("Fresh browser attempt lease is invalid or not eligible for pre-send target binding.");
        }
        database.db.update(reviewBrowserTurns).set({
          attemptTargetId: input.targetId,
          targetOwnership: input.targetOwnership ?? "owned_transient",
        }).where(eq(reviewBrowserTurns.id, row.id)).run();
        return asAttempt(database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, row.id)).get()!);
      })();
    },

    recordProjectPolicyReceipt(input: {
      attemptId: string;
      leaseToken: string;
      profileId: string;
      browserGeneration: number;
      receiptSha256: string;
    }): ReviewerAttempt {
      const now = new Date().toISOString();
      return database.sqlite.transaction(() => {
        const row = database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, input.attemptId)).get();
        if (!row || row.profileId !== input.profileId
          || row.browserGeneration !== input.browserGeneration
          || !row.leaseTokenSha256 || sha256(input.leaseToken) !== row.leaseTokenSha256
          || !row.leaseExpiresAt || Date.parse(row.leaseExpiresAt) <= Date.now()) {
          throw new Error("Browser attempt lease is invalid or not eligible for Project-policy receipt stamping.");
        }
        database.db.update(reviewBrowserTurns).set({
          projectPolicyReceiptSha256: input.receiptSha256,
          projectPolicyVerifiedAt: now,
        }).where(eq(reviewBrowserTurns.id, row.id)).run();
        return asAttempt(database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, row.id)).get()!);
      })();
    },

    bindFreshAttemptConversation(input: {
      attemptId: string;
      leaseToken: string;
      profileId: string;
      browserGeneration: number;
      conversationUrl: string;
      conversationKey: string;
      conversationFingerprint: string;
      targetId?: string;
      observedModelLabel?: string;
    }): ReviewerAttempt {
      return database.sqlite.transaction(() => {
        const row = database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, input.attemptId)).get();
        if (!row || !isFreshDispatchPolicy(row.conversationPolicy as BrowserConversationPolicyKind) || row.profileId !== input.profileId
          || row.browserGeneration !== input.browserGeneration
          || !row.leaseTokenSha256 || sha256(input.leaseToken) !== row.leaseTokenSha256
          || !row.leaseExpiresAt || Date.parse(row.leaseExpiresAt) <= Date.now()) {
          throw new Error("Fresh browser attempt lease is invalid or not eligible for conversation binding.");
        }
        database.db.update(reviewBrowserTurns).set({
          attemptConversationUrl: input.conversationUrl,
          attemptConversationKey: input.conversationKey,
          conversationFingerprint: input.conversationFingerprint,
          attemptTargetId: input.targetId ?? row.attemptTargetId,
          ...(input.observedModelLabel ? { observedModelLabel: input.observedModelLabel } : {}),
        }).where(eq(reviewBrowserTurns.id, row.id)).run();
        return asAttempt(database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, row.id)).get()!);
      })();
    },

    bindPersistentThreadConversation(input: {
      reviewThreadId: string;
      attemptId: string;
      leaseToken: string;
      profileId: string;
      browserGeneration: number;
      conversationUrl: string;
      conversationKey: string;
      conversationFingerprint: string;
      targetId?: string;
      observedModelLabel?: string;
    }): ReviewerAttempt {
      const now = new Date().toISOString();
      const updated = database.sqlite.transaction(() => {
        const row = database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, input.attemptId)).get();
        if (!row || row.reviewThreadId !== input.reviewThreadId
          || normalizeStoredConversationPolicy(row.conversationPolicy) !== "fresh_persistent"
          || row.profileId !== input.profileId
          || row.browserGeneration !== input.browserGeneration
          || !row.leaseTokenSha256 || sha256(input.leaseToken) !== row.leaseTokenSha256
          || !row.leaseExpiresAt || Date.parse(row.leaseExpiresAt) <= Date.now()) {
          throw new Error("Persistent browser attempt lease is invalid or not eligible for durable thread promotion.");
        }
        const thread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, input.reviewThreadId)).get();
        const route = thread && database.db.select().from(reviewRoutes).where(eq(reviewRoutes.id, thread.routeId)).get();
        if (!thread || thread.status !== "active" || thread.routeEpoch !== row.routeEpoch
          || !route || route.status !== "active" || route.routeEpoch !== row.routeEpoch
          || (route.mode !== "persistent_project_thread" && route.mode !== "persistent_session_thread")
          || route.browserProfileId !== input.profileId
          || thread.browserProfileId !== input.profileId
          || (route.webuiProjectBindingId ?? null) !== (row.webuiProjectBindingId ?? null)) {
          throw new Error("Persistent thread promotion was fenced by route mode, epoch, profile, or WebUI Project binding mismatch.");
        }
        if (thread.conversationBindingStatus === "bound") {
          if (thread.conversationKey !== input.conversationKey || thread.conversationFingerprint !== input.conversationFingerprint) {
            throw new Error("Persistent review thread is already bound to a different conversation; refusing to overwrite.");
          }
        } else {
          const promoted = database.db.update(reviewThreads).set({
            conversationUrl: input.conversationUrl,
            conversationKey: input.conversationKey,
            conversationFingerprint: input.conversationFingerprint,
            conversationBindingRevision: (thread.conversationBindingRevision ?? 0) + 1,
            conversationBindingStatus: "bound",
            conversationBindingAssurance: "browser_observed",
            browserProfileId: input.profileId,
            browserGeneration: input.browserGeneration,
            browserTargetId: input.targetId ?? row.attemptTargetId ?? null,
            revision: sql`${reviewThreads.revision} + 1`,
          }).where(and(
            eq(reviewThreads.id, thread.id),
            eq(reviewThreads.revision, thread.revision),
            sql`(${reviewThreads.conversationBindingStatus} is null or ${reviewThreads.conversationBindingStatus} != 'bound')`,
          )).run();
          if (promoted.changes !== 1) {
            throw new Error("Persistent review thread conversation promotion CAS failed.");
          }
        }
        const latestThread = database.db.select().from(reviewThreads).where(eq(reviewThreads.id, thread.id)).get()!;
        database.db.update(reviewBrowserTurns).set({
          attemptConversationUrl: input.conversationUrl,
          attemptConversationKey: input.conversationKey,
          conversationFingerprint: input.conversationFingerprint,
          bindingRevision: latestThread.conversationBindingRevision ?? 1,
          attemptTargetId: input.targetId ?? row.attemptTargetId,
          ...(input.observedModelLabel ? { observedModelLabel: input.observedModelLabel } : {}),
        }).where(eq(reviewBrowserTurns.id, row.id)).run();
        return asAttempt(database.db.select().from(reviewBrowserTurns).where(eq(reviewBrowserTurns.id, row.id)).get()!);
      })();
      if (emit) {
        const sessionId = sessionForThread(input.reviewThreadId);
        if (sessionId) {
          emit("reviewer.thread.persistent_conversation_bound", sessionId, {
            reviewThreadId: input.reviewThreadId,
            attemptId: input.attemptId,
            conversationKey: input.conversationKey,
            conversationFingerprint: input.conversationFingerprint,
            boundAt: now,
          });
        }
      }
      return updated;
    },
  };
}
