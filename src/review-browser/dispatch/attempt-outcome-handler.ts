/**
 * Outcome and exception transition handlers for `ReviewerTurnDispatcher`
 * (R-004): accepted turn binding + generation supervision, rejected turn
 * classification, and caught dispatch error fencing.
 */
import type { DispatchOutboxEvent, OutboxClaim } from "../../dispatch-outbox.js";
import type { ReviewerJobClaim } from "../../review-thread/reviewer-job-store.js";
import { BrowserReadinessError, promptNormalizedSha256 } from "../prompt-digest.js";
import type { ProviderTurnHandle } from "../provider-driver.js";
import { ReviewerTargetError } from "../target-binding.js";
import type { PromptSubmission, TargetDisposition, TurnBaseline } from "../turn-types.js";
import {
  AUTH_FAILURES,
  BINDING_RECOVERY_FAILURES,
  classifyBrowserRejection,
  recordAuthenticationBlock,
  recordBrowserTransportFailure,
  RETRYABLE_BROWSER_FAILURES,
} from "./failure-classifier.js";
import { superviseGeneration } from "./generation-observer.js";
import {
  DISPATCH_LEASE_MS,
  type ActiveTurnState,
  type ReviewerTurnDispatcherInput,
} from "./types.js";

export type MarkCompletedFn = (claim: OutboxClaim, eventId: string, attemptId?: string) => void;

export async function handleAcceptedTurnResult(params: {
  input: ReviewerTurnDispatcherInput;
  event: DispatchOutboxEvent;
  eventClaim: OutboxClaim;
  profileId: string;
  browserGeneration: number;
  isFresh: boolean;
  targetId?: string;
  turn: ProviderTurnHandle;
  activeClaim: ReviewerJobClaim;
  activeState: ActiveTurnState;
  baseline: TurnBaseline;
  result: Extract<PromptSubmission, { status: "accepted" }>;
  markCompleted: MarkCompletedFn;
}): Promise<void> {
  const {
    input,
    event,
    eventClaim,
    profileId,
    browserGeneration,
    isFresh,
    targetId,
    activeClaim,
    activeState,
    baseline,
    result,
    markCompleted,
  } = params;
  let turn = params.turn;
  if (isFresh && result.conversationUrl && result.conversationKey && result.conversationFingerprint) {
    if (activeClaim.conversationPolicy.kind === "fresh_persistent" && input.jobs.bindPersistentThreadConversation) {
      input.jobs.bindPersistentThreadConversation({
        reviewThreadId: activeClaim.reviewThreadId,
        attemptId: activeClaim.attemptId,
        leaseToken: activeClaim.leaseToken,
        profileId,
        browserGeneration,
        conversationUrl: result.conversationUrl,
        conversationKey: result.conversationKey,
        conversationFingerprint: result.conversationFingerprint,
        targetId,
      });
    } else {
      input.jobs.bindFreshAttemptConversation({
        attemptId: activeClaim.attemptId,
        leaseToken: activeClaim.leaseToken,
        profileId,
        browserGeneration,
        conversationUrl: result.conversationUrl,
        conversationKey: result.conversationKey,
        conversationFingerprint: result.conversationFingerprint,
        targetId,
      });
    }
    baseline.conversationKey = result.conversationKey;
    turn = {
      ...turn,
      target: { ...turn.target, conversationUrl: result.conversationUrl, conversationKey: result.conversationKey },
    };
  }
  input.jobs.transition({
    attemptId: activeClaim.attemptId,
    leaseToken: activeClaim.leaseToken,
    profileId,
    browserGeneration,
    nextStatus: "prompt_accepted",
    deliveryPhase: "acceptance_observed",
    draftPresent: false,
    ...(result.acceptanceEvidence ? { acceptanceEvidence: result.acceptanceEvidence } : {}),
  });
  markCompleted(eventClaim, event.id, activeClaim.attemptId);

  const supervision = {
    turn,
    conversationUrl: result.conversationUrl ?? turn.target.conversationUrl,
    conversationKey: result.conversationKey,
    ...(turn.target.projectKey ? { expectedProjectId: turn.target.projectKey } : {}),
    jobs: input.jobs,
    profileId,
    browserGeneration,
    claim: activeClaim,
    baseline,
    deadlineMs: input.generationDeadlineMs ?? 30 * 60_000,
    intervalMs: input.observeIntervalMs ?? 30_000,
    isShutdown: () => activeState.shutdownPersisted,
  };
  let generation = await superviseGeneration({ ...supervision, phase: "start" });
  if (activeState.shutdownPersisted || generation === "fenced" || generation === "already_settled") return;
  if (generation === "generating") {
    try {
      input.jobs.transition({
        attemptId: activeClaim.attemptId,
        leaseToken: activeClaim.leaseToken,
        profileId,
        browserGeneration,
        nextStatus: "model_generating",
      });
    } catch {
      return;
    }
    generation = await superviseGeneration({ ...supervision, phase: "finish" });
    if (activeState.shutdownPersisted || generation === "fenced" || generation === "already_settled") return;
  }
  if (generation === "finished") {
    try {
      input.jobs.transition({
        attemptId: activeClaim.attemptId,
        leaseToken: activeClaim.leaseToken,
        profileId,
        browserGeneration,
        nextStatus: "generation_finished",
      });
      input.jobs.transition({
        attemptId: activeClaim.attemptId,
        leaseToken: activeClaim.leaseToken,
        profileId,
        browserGeneration,
        nextStatus: "awaiting_feedback",
      });
    } catch {
      /* concurrent authenticated settlement already finalized the turn */
    }
  } else {
    if (generation === "blocked") recordAuthenticationBlock(input.browser, profileId, "session_expired", turn.provider);
    try {
      input.jobs.transition({
        attemptId: activeClaim.attemptId,
        leaseToken: activeClaim.leaseToken,
        profileId,
        browserGeneration,
        nextStatus: "uncertain",
        errorCode: generation === "blocked" ? "authentication_lost_during_review" : "generation_observation_unavailable",
      });
    } catch {
      /* concurrent authenticated settlement already finalized the turn */
    }
  }
}

export function handleRejectedTurnResult(params: {
  input: ReviewerTurnDispatcherInput;
  eventClaim: OutboxClaim;
  threadId: string;
  profileId: string;
  browserGeneration: number;
  isFresh: boolean;
  turn: ProviderTurnHandle;
  activeClaim: ReviewerJobClaim;
  activeState: ActiveTurnState;
  result: Extract<PromptSubmission, { status: "rejected" }>;
  draftPrepared: boolean;
  crossedDispatchBoundary: boolean;
}): { draftPrepared: boolean; targetDisposition: TargetDisposition } {
  const {
    input,
    eventClaim,
    threadId,
    profileId,
    browserGeneration,
    isFresh,
    turn,
    activeClaim,
    activeState,
    result,
    crossedDispatchBoundary,
  } = params;
  const observed = result.observedDraft;
  const category = classifyBrowserRejection({
    reason: result.reason,
    draftPresent: Boolean(params.draftPrepared || result.draftPresent),
    foreignDraftPresent: result.foreignDraftPresent,
    observedDraftKind: observed?.kind,
  });
  const hasCurrentDraft =
    category === "kontrol_draft"
    || (category === "auth_blocked" && Boolean(params.draftPrepared || result.draftPresent));
  if (hasCurrentDraft) {
    activeState.draftPrepared = true;
  }

  let targetDisposition: TargetDisposition = isFresh
    ? "dispose_owned_empty_target"
    : "retain_bound_conversation";

  if (category === "auth_blocked") {
    targetDisposition = hasCurrentDraft
      ? "retain_prepared_draft"
      : (isFresh ? "dispose_owned_empty_target" : "retain_bound_conversation");
    recordAuthenticationBlock(input.browser, profileId, result.reason, turn.provider);
    input.jobs.transition({
      attemptId: activeClaim.attemptId,
      leaseToken: activeClaim.leaseToken,
      profileId,
      browserGeneration,
      nextStatus: "blocked_auth",
      errorCode: result.reason,
      draftPresent: hasCurrentDraft,
      ...(observed ? { observedDraft: observed } : {}),
      targetDisposition,
      requeueMessage: !hasCurrentDraft && !crossedDispatchBoundary,
    });
    input.outbox.markSuspended(eventClaim, `review_browser_auth_suspended:${result.reason}`);
  } else if (category === "foreign_draft") {
    targetDisposition = "retain_foreign_draft";
    input.jobs.transition({
      attemptId: activeClaim.attemptId,
      leaseToken: activeClaim.leaseToken,
      profileId,
      browserGeneration,
      nextStatus: "blocked_browser",
      errorCode: result.reason,
      draftPresent: false,
      ...(observed ? { observedDraft: observed } : {}),
      observedDraftOwnerState: "foreign_human",
      targetDisposition,
      requeueMessage: false,
    });
    input.outbox.markSuspended(eventClaim, `reviewer.browser_draft_conflict:${result.reason}`);
  } else if (category === "other_kontrol_draft") {
    // B-008: NEVER record activeClaim.prompt digest or claim the current attempt
    // prepared its own draft when another Kontrol attempt's draft was observed!
    targetDisposition = "retain_prepared_draft";
    const ownership = observed
      ? input.jobs.resolveDraftOwnership?.({
          currentAttemptId: activeClaim.attemptId,
          profileId,
          observedDraft: observed,
        })
      : undefined;
    const ownerState = ownership?.ownerState ?? "unknown";
    input.jobs.transition({
      attemptId: activeClaim.attemptId,
      leaseToken: activeClaim.leaseToken,
      profileId,
      browserGeneration,
      nextStatus: "blocked_browser",
      draftPresent: false,
      ...(observed ? { observedDraft: observed } : {}),
      observedDraftOwnerState: ownerState,
      targetDisposition,
      errorCode: result.reason,
      requeueMessage: false,
    });
    input.outbox.markSuspended(eventClaim, `reviewer.browser_draft_conflict:${result.reason}:${ownerState}`);
  } else if (category === "kontrol_draft") {
    targetDisposition = "retain_prepared_draft";
    const exactObservedSha = observed?.kind === "expected_draft"
      ? observed.observedSha256
      : promptNormalizedSha256(activeClaim.prompt);
    input.jobs.transition({
      attemptId: activeClaim.attemptId,
      leaseToken: activeClaim.leaseToken,
      profileId,
      browserGeneration,
      nextStatus: "blocked_browser",
      deliveryPhase: "draft_prepared",
      draftPresent: true,
      draftSha256: exactObservedSha,
      observedDraft: observed ?? {
        kind: "expected_draft",
        attemptId: activeClaim.attemptId,
        observedSha256: exactObservedSha,
      },
      observedDraftOwnerState: "current_active",
      targetDisposition,
      errorCode: result.reason,
      requeueMessage: false,
    });
    input.outbox.markSuspended(eventClaim, `reviewer.browser_draft_preserved:${result.reason}`);
  } else if (category === "binding_recovery") {
    targetDisposition = isFresh ? "dispose_owned_empty_target" : "retain_bound_conversation";
    input.jobs.transition({
      attemptId: activeClaim.attemptId,
      leaseToken: activeClaim.leaseToken,
      profileId,
      browserGeneration,
      nextStatus: "blocked_browser",
      errorCode: result.reason,
      ...(observed ? { observedDraft: observed } : {}),
      targetDisposition,
      requeueMessage: !crossedDispatchBoundary,
    });
    input.browser.requireBindingRecovery(threadId, result.reason);
    input.outbox.markSuspended(eventClaim, `reviewer.browser_binding_suspended:${result.reason}`);
  } else if (category === "retryable_transport") {
    targetDisposition = isFresh ? "dispose_owned_empty_target" : "retain_bound_conversation";
    recordBrowserTransportFailure(input.browser, profileId, result.reason);
    input.jobs.transition({
      attemptId: activeClaim.attemptId,
      leaseToken: activeClaim.leaseToken,
      profileId,
      browserGeneration,
      nextStatus: "blocked_browser",
      errorCode: result.reason,
      ...(observed ? { observedDraft: observed } : {}),
      targetDisposition,
      requeueMessage: !crossedDispatchBoundary,
    });
    input.outbox.release(eventClaim, 5_000, result.reason);
  } else {
    targetDisposition = isFresh ? "dispose_owned_empty_target" : "retain_bound_conversation";
    input.jobs.transition({
      attemptId: activeClaim.attemptId,
      leaseToken: activeClaim.leaseToken,
      profileId,
      browserGeneration,
      nextStatus: "blocked_browser",
      errorCode: result.reason,
      ...(observed ? { observedDraft: observed } : {}),
      targetDisposition,
      requeueMessage: !crossedDispatchBoundary,
    });
    input.outbox.markFailed(eventClaim, result.reason, DISPATCH_LEASE_MS);
  }
  return { draftPrepared: hasCurrentDraft, targetDisposition };
}

export function handleDispatchException(params: {
  input: ReviewerTurnDispatcherInput;
  event: DispatchOutboxEvent;
  eventClaim: OutboxClaim;
  profileId: string;
  turnProvider: string;
  isFresh?: boolean;
  turnClaim?: ReviewerJobClaim;
  draftPrepared: boolean;
  crossedDispatchBoundary: boolean;
  error: unknown;
  markCompleted: MarkCompletedFn;
}): { targetDisposition: TargetDisposition } {
  const {
    input,
    event,
    eventClaim,
    profileId,
    turnProvider,
    isFresh,
    turnClaim,
    draftPrepared,
    crossedDispatchBoundary,
    error,
    markCompleted,
  } = params;
  const targetDisposition: TargetDisposition = crossedDispatchBoundary
    ? "retain_uncertain_submission"
    : draftPrepared
      ? "retain_prepared_draft"
      : isFresh
        ? "dispose_owned_empty_target"
        : "retain_bound_conversation";
  const errMsg = error instanceof Error ? error.message : String(error);
  console.error(
    `[kontrol] review-browser turn dispatch error (attempt=${turnClaim?.attemptId ?? "none"}, draftPrepared=${draftPrepared}, crossedDispatchBoundary=${crossedDispatchBoundary}): ${errMsg}`,
  );
  let latest: ReturnType<typeof input.outbox.get>;
  try {
    latest = input.outbox.get(event.id);
  } catch {
    // The outbox store is already closed — the bounded shutdown phase timed
    // out while this turn was in flight. The durable attempt stays fenced for
    // startup reconciliation; no outbox mutation is possible or safe here.
    return { targetDisposition };
  }
  if (turnClaim) {
    const latestProfile = input.browser.profiles.get(profileId);
    const readiness = error instanceof BrowserReadinessError ? error.readiness : undefined;
    const authBlocked = readiness !== undefined && AUTH_FAILURES.has(readiness);
    const retryableBrowserFailure = readiness !== undefined && RETRYABLE_BROWSER_FAILURES.has(readiness);
    if (authBlocked) recordAuthenticationBlock(input.browser, profileId, readiness!, turnClaim.webuiProvider ?? turnProvider);
    else if (retryableBrowserFailure) recordBrowserTransportFailure(input.browser, profileId, readiness!);
    if (latestProfile) {
      try {
        input.jobs.transition({
          attemptId: turnClaim.attemptId,
          leaseToken: turnClaim.leaseToken,
          profileId,
          browserGeneration: latestProfile.generation,
          nextStatus: crossedDispatchBoundary ? "uncertain" : authBlocked ? "blocked_auth" : "blocked_browser",
          deliveryPhase: crossedDispatchBoundary ? "acceptance_uncertain" : (draftPrepared ? "draft_prepared" : undefined),
          draftPresent: draftPrepared,
          targetDisposition,
          requeueMessage: !crossedDispatchBoundary && !draftPrepared,
          errorCode: crossedDispatchBoundary
            ? "dispatch_result_unavailable"
            : authBlocked
              ? readiness
              : draftPrepared
                ? "draft_prepared_before_error"
                : "browser_not_ready_before_dispatch",
        });
      } catch {
        /* stale/fenced attempt remains durable for reconciliation */
      }
    }
    if (latest?.status === "claimed") {
      if (crossedDispatchBoundary) markCompleted(eventClaim, event.id, turnClaim.attemptId);
      else if (draftPrepared) input.outbox.markSuspended(eventClaim, "reviewer.browser_draft_preserved:draft_prepared_before_error");
      else if (authBlocked) input.outbox.markSuspended(eventClaim, `review_browser_auth_suspended:${readiness}`);
      else if (error instanceof ReviewerTargetError && BINDING_RECOVERY_FAILURES.has(error.code)) {
        input.outbox.markSuspended(eventClaim, `reviewer.browser_binding_suspended:${error.code}`);
      } else if (retryableBrowserFailure) input.outbox.release(eventClaim, 5_000, readiness!);
      else input.outbox.markFailed(eventClaim, "browser_not_ready_before_dispatch", DISPATCH_LEASE_MS);
    }
    return { targetDisposition };
  }
  if (latest?.status !== "claimed") return { targetDisposition };
  const latestProfile = input.browser.profiles.get(profileId);
  const latestProviderAuth = input.browser.profiles.getProviderAuth?.(profileId, turnProvider);
  const latestEffectiveAuth = latestProviderAuth?.authState
    ?? (turnProvider === "chatgpt" ? latestProfile?.authState : undefined);
  const readiness = error instanceof BrowserReadinessError ? error.readiness : undefined;
  if (readiness !== undefined && AUTH_FAILURES.has(readiness)) {
    input.outbox.markSuspended(eventClaim, `review_browser_auth_suspended:${readiness}`);
  } else if (latestProfile && ["manual_auth_in_progress", "handoff_pending"].includes(latestProfile.authState)) {
    input.outbox.markSuspended(eventClaim, `review_browser_auth_suspended:${latestProfile.authState}`);
  } else if (latestEffectiveAuth && ["manual_auth_required", "auth_blocked"].includes(latestEffectiveAuth)) {
    input.outbox.markSuspended(eventClaim, `review_browser_auth_suspended:${latestEffectiveAuth}`);
  } else if (error instanceof ReviewerTargetError && BINDING_RECOVERY_FAILURES.has(error.code)) {
    input.outbox.markSuspended(eventClaim, `reviewer.browser_binding_suspended:${error.code}`);
  } else if (readiness !== undefined && RETRYABLE_BROWSER_FAILURES.has(readiness)) {
    input.outbox.release(eventClaim, 5_000, readiness);
  } else {
    input.outbox.markFailed(
      eventClaim,
      error instanceof Error ? error.message.slice(0, 300) : "browser_dispatch_failed",
      DISPATCH_LEASE_MS,
    );
  }
  return { targetDisposition };
}
