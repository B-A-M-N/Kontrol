/**
 * Canonical ReviewerTurnDispatcher — single scheduling loop composing:
 *  - `concurrency.ts`             (profile & conversation lock pools)
 *  - `failure-classifier.ts`      (auth, binding, foreign-draft, Kontrol-draft, transient, permanent)
 *  - `delivery-executor.ts`       (Project policy verification + 2-stage draft-prep / send-boundary)
 *  - `generation-observer.ts`     (lease-renewing partial observation + already-settled handling)
 *  - `attempt-outcome-handler.ts` (accepted / rejected / exception state transitions)
 *  - `shutdown-fencing.ts`        (durable active-turn fencing on drain timeout)
 */
import type { DispatchOutbox, DispatchOutboxEvent, OutboxClaim } from "../../dispatch-outbox.js";
import type { ReviewerJobClaim } from "../../review-thread/reviewer-job-store.js";
import { isFreshDispatchPolicy, type BrowserConversationPolicyKind } from "../../review-thread/conversation-policy.js";
import { BrowserReadinessError } from "../prompt-digest.js";
import type { ProviderTurnHandle } from "../provider-driver.js";
import type { TargetDisposition, TurnBaseline } from "../turn-types.js";
import {
  handleAcceptedTurnResult,
  handleDispatchException,
  handleRejectedTurnResult,
} from "./attempt-outcome-handler.js";
import { KeyedLockPool } from "./concurrency.js";
import { executeTurnDelivery, verifyAndStampProjectPolicy } from "./delivery-executor.js";
import { AUTH_FAILURES, recordAuthenticationBlock } from "./failure-classifier.js";
import { fenceActiveTurnsOnShutdown } from "./shutdown-fencing.js";
import {
  claimOf,
  DISPATCH_LEASE_MS,
  DISPATCH_RENEW_INTERVAL_MS,
  MAX_INFLIGHT_TURNS,
  REVIEW_TURN_EVENT,
  type ActiveTurnState,
  type ReviewerTurnDispatcher,
  type ReviewerTurnDispatcherInput,
} from "./types.js";

export function createReviewerTurnDispatcher(input: ReviewerTurnDispatcherInput): ReviewerTurnDispatcher {
  const workerId = `reviewer-browser-${process.pid}`;
  let stopped = true;
  let running: Promise<void> | undefined;
  let rerunRequested = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let stopPromise: Promise<void> | undefined;

  const activeTurns = new Map<string, ActiveTurnState>();
  const conversationLocks = new KeyedLockPool();
  const profileLocks = new KeyedLockPool();

  function markCompleted(claim: OutboxClaim, eventId: string, attemptId?: string): void {
    if (!input.outbox.markCompleted(claim)) {
      console.warn("reviewer_browser_outbox_completion_fenced", { eventId, ...(attemptId ? { attemptId } : {}) });
    }
  }

  function isToolSurfaceIncompatible(protocol: string, workSessionId: string): boolean {
    if (input.checkToolSurfaceAssurance) {
      const assurance = input.checkToolSurfaceAssurance(protocol, workSessionId);
      const isAuthorizedQualificationFixture = input.isQualificationFixtureWorkSession?.(workSessionId) === true;
      if (input.requireQualifiedToolSurface) {
        if (protocol === "kontrol.webui-supervisor-decision.v1" && !isAuthorizedQualificationFixture) {
          return assurance !== "qualified";
        }
        return assurance !== "qualified" && assurance !== "discovered_current";
      }
      return assurance === "incompatible";
    }
    return input.hasRequiredToolSurface ? !input.hasRequiredToolSurface(protocol, workSessionId) : false;
  }

  function failPolicyCheck(
    turnClaim: ReviewerJobClaim,
    eventClaim: OutboxClaim,
    profileId: string,
    generation: number,
    provider: string,
    errorCode: string,
  ): void {
    const authBlocked = AUTH_FAILURES.has(errorCode);
    if (authBlocked) recordAuthenticationBlock(input.browser, profileId, errorCode, provider);
    input.jobs.transition({
      attemptId: turnClaim.attemptId,
      leaseToken: turnClaim.leaseToken,
      profileId,
      browserGeneration: generation,
      nextStatus: authBlocked ? "blocked_auth" : "blocked_browser",
      errorCode,
    });
    if (authBlocked) input.outbox.markSuspended(eventClaim, `review_browser_auth_suspended:${errorCode}`);
    else input.outbox.markFailed(eventClaim, errorCode, DISPATCH_LEASE_MS);
  }

  async function handle(event: DispatchOutboxEvent): Promise<void> {
    const eventClaim = claimOf(event);
    const messageId = typeof event.payload.messageId === "string" ? event.payload.messageId : event.aggregateId;
    const payloadWorkSessionId = typeof event.payload.workSessionId === "string"
      ? event.payload.workSessionId
      : typeof event.payload.sessionId === "string"
        ? event.payload.sessionId
        : undefined;
    if (payloadWorkSessionId && input.checkAdmissionEligibility) {
      const admElig = input.checkAdmissionEligibility(payloadWorkSessionId);
      if (!admElig.allowed) {
        input.outbox.markSuspended(eventClaim, `admission_quarantined:${admElig.reason}: ${admElig.detail}`);
        return;
      }
    }
    const profileId = typeof event.payload.profileId === "string" ? event.payload.profileId : undefined;
    let turnClaim: ReviewerJobClaim | undefined;
    let turnState: ActiveTurnState | undefined;
    let draftPrepared = false;
    let crossedDispatchBoundary = false;
    let leaseHeartbeat: ReturnType<typeof setInterval> | undefined;
    let releaseConversation: (() => void) | undefined;
    let releaseProfile: (() => void) | undefined;
    let freshTarget: { profileId: string; targetId: string } | undefined;
    let freshTargetOwned = false;
    let targetDisposition: TargetDisposition = "dispose_owned_empty_target";
    let isFreshTurn = false;

    if (!profileId) {
      input.outbox.markFailed(eventClaim, "review_browser_profile_missing", DISPATCH_LEASE_MS);
      return;
    }
    let profile = input.browser.profiles.get(profileId);
    if (!profile) {
      input.outbox.markFailed(eventClaim, "review_browser_profile_unavailable", DISPATCH_LEASE_MS);
      return;
    }
    const turnProvider = input.jobs.peekProvider?.(messageId)?.trim().toLowerCase() || "chatgpt";
    if (["manual_auth_in_progress", "handoff_pending"].includes(profile.authState)) {
      input.outbox.markSuspended(eventClaim, `review_browser_auth_suspended:${profile.authState}`);
      return;
    }
    const providerAuth = input.browser.profiles.getProviderAuth?.(profileId, turnProvider);
    const effectiveProviderAuthState = providerAuth?.authState
      ?? (turnProvider === "chatgpt" ? profile.authState : "unknown");
    if (["manual_auth_required", "auth_blocked"].includes(effectiveProviderAuthState)) {
      input.outbox.markSuspended(eventClaim, `review_browser_auth_suspended:${effectiveProviderAuthState}`);
      return;
    }

    try {
      const threadId = typeof event.payload.threadId === "string" ? event.payload.threadId : "";
      const peekedPolicy: BrowserConversationPolicyKind =
        event.payload.conversationPolicy === "fresh_ephemeral"
        || event.payload.conversationPolicy === "fresh_persistent"
        || event.payload.conversationPolicy === "durable_persistent"
        || event.payload.conversationPolicy === "pinned"
          ? event.payload.conversationPolicy
          : event.payload.conversationPolicy === "fresh"
            ? "fresh_ephemeral"
            : (input.jobs.peekConversationPolicy?.(messageId) ?? "pinned");
      const isFresh = isFreshDispatchPolicy(peekedPolicy);
      isFreshTurn = isFresh;
      targetDisposition = isFresh ? "dispose_owned_empty_target" : "retain_bound_conversation";

      if (isFresh || input.maxConcurrentPerProfile === 1) {
        releaseProfile = await profileLocks.acquire(profileId);
      }
      if (stopped) {
        input.outbox.markFailed(eventClaim, "shutdown_before_dispatch", DISPATCH_LEASE_MS);
        return;
      }

      if (typeof input.browser.ensureProfileReady === "function") {
        profile = await input.browser.ensureProfileReady(profileId);
      } else if (!profile.generation || ["stopped", "recovering", "blocked"].includes(profile.status)) {
        profile = await input.browser.startProfile(profileId, profile.mode);
      }

      let turn: ProviderTurnHandle;
      let targetId: string | undefined;
      if (!isFresh) {
        const restored = await input.browser.restoreThread(threadId);
        if (restored.readiness?.status === "generation_active") {
          input.outbox.release(eventClaim, 5_000, "bound_conversation_generation_active");
          return;
        }
        if (stopped) {
          input.outbox.markFailed(eventClaim, "shutdown_before_dispatch", DISPATCH_LEASE_MS);
          return;
        }
        const authoritativeGeneration = restored.target.browserGeneration || profile.generation;
        if (authoritativeGeneration !== profile.generation) profile = { ...profile, generation: authoritativeGeneration };
        turnClaim = input.jobs.claim({ messageId, profileId, browserGeneration: profile.generation, leaseMs: DISPATCH_LEASE_MS });
        if (!turnClaim) {
          markCompleted(eventClaim, event.id);
          return;
        }
        if (input.checkAdmissionEligibility) {
          const admElig = input.checkAdmissionEligibility(turnClaim.workSessionId);
          if (!admElig.allowed) {
            input.jobs.transition({
              attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId,
              browserGeneration: profile.generation, nextStatus: "blocked_browser", errorCode: `admission_quarantined:${admElig.reason}`,
            });
            input.outbox.markSuspended(eventClaim, `admission_quarantined:${admElig.reason}: ${admElig.detail}`);
            return;
          }
        }
        if (isToolSurfaceIncompatible(turnClaim.protocol, turnClaim.workSessionId)) {
          input.jobs.transition({
            attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId,
            browserGeneration: profile.generation, nextStatus: "blocked_browser", errorCode: "webui_tool_surface_unavailable",
          });
          input.outbox.markSuspended(eventClaim, "webui_tool_surface_unavailable");
          return;
        }
        turn = restored;
        targetId = restored.target.targetId;
      } else {
        turnClaim = input.jobs.claim({ messageId, profileId, browserGeneration: profile.generation, leaseMs: DISPATCH_LEASE_MS });
        if (!turnClaim) {
          markCompleted(eventClaim, event.id);
          return;
        }
        if (input.checkAdmissionEligibility) {
          const admElig = input.checkAdmissionEligibility(turnClaim.workSessionId);
          if (!admElig.allowed) {
            input.jobs.transition({
              attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId,
              browserGeneration: profile.generation, nextStatus: "blocked_browser", errorCode: `admission_quarantined:${admElig.reason}`,
            });
            input.outbox.markSuspended(eventClaim, `admission_quarantined:${admElig.reason}: ${admElig.detail}`);
            return;
          }
        }
        if (isToolSurfaceIncompatible(turnClaim.protocol, turnClaim.workSessionId)) {
          input.jobs.transition({
            attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId,
            browserGeneration: profile.generation, nextStatus: "blocked_browser", errorCode: "webui_tool_surface_unavailable",
          });
          input.outbox.markSuspended(eventClaim, "webui_tool_surface_unavailable");
          return;
        }
        // Section 4: Prevent repeated fresh-target creation when the same unresolved
        // conflicting draft digest has already poisoned consecutive fresh attempts.
        const profileConflict = input.jobs.inspectProfileDraftConflict?.({ profileId });
        if (profileConflict?.hasRepeatedConflict) {
          targetDisposition = "dispose_owned_empty_target";
          input.jobs.transition({
            attemptId: turnClaim.attemptId,
            leaseToken: turnClaim.leaseToken,
            profileId,
            browserGeneration: profile.generation,
            nextStatus: "blocked_browser",
            errorCode: "profile_draft_conflict_suspended",
            draftPresent: false,
            ...(profileConflict.observedDraftSha256
              ? {
                  observedDraft: profileConflict.observedDraftKind === "foreign_draft"
                    ? { kind: "foreign_draft", observedSha256: profileConflict.observedDraftSha256, textLength: 0 }
                    : {
                        kind: "other_kontrol_draft",
                        ...(profileConflict.observedDraftAttemptId ? { observedAttemptId: profileConflict.observedDraftAttemptId } : {}),
                        observedSha256: profileConflict.observedDraftSha256,
                      },
                }
              : {}),
            ...(profileConflict.observedDraftOwnerState ? { observedDraftOwnerState: profileConflict.observedDraftOwnerState } : {}),
            targetDisposition,
            requeueMessage: false,
          });
          input.outbox.markSuspended(
            eventClaim,
            `reviewer.browser_profile_draft_conflict:${profileConflict.observedDraftSha256?.slice(0, 12) ?? "unknown"}`,
          );
          return;
        }
        const policyCheck = await verifyAndStampProjectPolicy({
          browser: input.browser, jobs: input.jobs, profileId,
          profileAuthRevision: profile.authRevision, claim: turnClaim,
          browserGen: profile.generation, conversationPolicy: "fresh",
        });
        if (!policyCheck.ok) {
          failPolicyCheck(turnClaim, eventClaim, profileId, profile.generation, turnClaim.webuiProvider ?? turnProvider, policyCheck.errorCode);
          return;
        }
        const fresh = await input.browser.createFreshTurnTarget({
          profileId, attemptId: turnClaim.attemptId, projectBinding: turnClaim.webuiProjectBinding,
        });
        turn = fresh;
        targetId = fresh.target.targetId;
        freshTarget = { profileId, targetId };
        freshTargetOwned = fresh.targetOwnership !== "human_owned_bound";
        input.jobs.bindFreshAttemptTarget?.({
          attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken,
          profileId, browserGeneration: profile.generation, targetId, targetOwnership: freshTargetOwned ? "owned_transient" : "human_owned_bound",
        });
      }

      if (stopped) {
        input.jobs.transition({
          attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId,
          browserGeneration: profile.generation, nextStatus: "blocked_browser", errorCode: "shutdown_before_dispatch",
        });
        input.outbox.markFailed(eventClaim, "shutdown_before_dispatch", DISPATCH_LEASE_MS);
        return;
      }
      if (!isFresh && turnClaim.webuiProjectBinding) {
        const policyCheck = await verifyAndStampProjectPolicy({
          browser: input.browser, jobs: input.jobs, profileId,
          profileAuthRevision: profile.authRevision, claim: turnClaim,
          browserGen: profile.generation, conversationPolicy: "pinned",
        });
        if (!policyCheck.ok) {
          failPolicyCheck(turnClaim, eventClaim, profileId, profile.generation, turnClaim.webuiProvider ?? turnProvider, policyCheck.errorCode);
          return;
        }
      }

      input.jobs.transition({
        attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId,
        browserGeneration: profile.generation, nextStatus: "browser_ready", deliveryPhase: "destination_verified",
      });
      turnState = {
        claim: turnClaim, profileId, generation: profile.generation,
        draftPrepared: false, crossedDispatchBoundary: false, shutdownPersisted: false, eventClaim,
      };
      activeTurns.set(turnClaim.attemptId, turnState);
      leaseHeartbeat = setInterval(() => {
        try {
          input.jobs.renewLease({
            attemptId: turnClaim!.attemptId, leaseToken: turnClaim!.leaseToken,
            profileId, browserGeneration: profile!.generation, leaseMs: DISPATCH_LEASE_MS,
          });
        } catch { /* stale generation cannot renew */ }
      }, DISPATCH_RENEW_INTERVAL_MS);

      if (!isFresh && turnClaim.conversationKey) {
        releaseConversation = await conversationLocks.acquire(turnClaim.conversationKey);
      }
      if (stopped || turnState.shutdownPersisted) return;

      const baseline: TurnBaseline = isFresh
        ? { conversationKey: "", userMessageCount: 0, assistantMessageCount: 0, capturedAt: new Date().toISOString() }
        : await turn.driver.captureTurnBaseline({
          context: turn.context,
          conversationUrl: turn.target.conversationUrl,
          expectedConversationKey: turn.target.conversationKey,
          ...(turn.target.projectKey ? { expectedProjectId: turn.target.projectKey } : {}),
        });
      if (stopped) {
        input.jobs.transition({
          attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId,
          browserGeneration: profile.generation, nextStatus: "blocked_browser", errorCode: "shutdown_before_dispatch",
        });
        input.outbox.markFailed(eventClaim, "shutdown_before_dispatch", DISPATCH_LEASE_MS);
        return;
      }

      const activeClaim = turnClaim;
      const activeProfile = profile;
      const activeState = turnState;
      const result = await executeTurnDelivery({
        turn,
        isFresh,
        claim: activeClaim,
        baseline,
        hydrationTimeoutMs: input.composerHydrationTimeoutMs ?? 15_000,
        onDraftPrepared(draftSha256) {
          draftPrepared = true;
          activeState.draftPrepared = true;
          input.jobs.recordDraftPrepared?.({
            attemptId: activeClaim.attemptId, leaseToken: activeClaim.leaseToken,
            profileId, browserGeneration: activeProfile.generation, draftSha256,
          });
        },
        onBeforeSend() {
          if (stopped || activeState.shutdownPersisted) throw new BrowserReadinessError("browser_disconnected");
          input.jobs.transition({
            attemptId: activeClaim.attemptId, leaseToken: activeClaim.leaseToken,
            profileId, browserGeneration: activeProfile.generation,
            nextStatus: "dispatching", deliveryPhase: "submission_dispatched",
          });
          crossedDispatchBoundary = true;
          activeState.crossedDispatchBoundary = true;
        },
      });
      if (activeState.shutdownPersisted) return;

      if (result.status === "accepted") {
        targetDisposition = "retain_bound_conversation";
        await handleAcceptedTurnResult({
          input, event, eventClaim, profileId, browserGeneration: activeProfile.generation,
          isFresh, targetId, turn, activeClaim, activeState, baseline, result, markCompleted,
        });
      } else if (result.status === "uncertain") {
        targetDisposition = "retain_uncertain_submission";
        if (AUTH_FAILURES.has(result.reason)) recordAuthenticationBlock(input.browser, profileId, result.reason, turn.provider);
        input.jobs.transition({
          attemptId: activeClaim.attemptId, leaseToken: activeClaim.leaseToken,
          profileId, browserGeneration: activeProfile.generation,
          nextStatus: "uncertain", deliveryPhase: "acceptance_uncertain", errorCode: result.reason,
          ...(result.draftPresent !== undefined ? { draftPresent: result.draftPresent } : {}),
          ...(result.observedDraft ? { observedDraft: result.observedDraft } : {}),
          targetDisposition,
        });
        markCompleted(eventClaim, event.id, activeClaim.attemptId);
      } else {
        const rejected = handleRejectedTurnResult({
          input, eventClaim, threadId, profileId, browserGeneration: activeProfile.generation,
          isFresh, turn, activeClaim, activeState, result, draftPrepared, crossedDispatchBoundary,
        });
        draftPrepared = rejected.draftPrepared;
        targetDisposition = rejected.targetDisposition;
      }
    } catch (error) {
      const ex = handleDispatchException({
        input, event, eventClaim, profileId, turnProvider, isFresh: isFreshTurn, turnClaim,
        draftPrepared, crossedDispatchBoundary, error, markCompleted,
      });
      targetDisposition = ex.targetDisposition;
    } finally {
      if (leaseHeartbeat) clearInterval(leaseHeartbeat);
      if (turnClaim) activeTurns.delete(turnClaim.attemptId);
      // Section 7: Explicit TargetDisposition governs transient-target disposal.
      // Never close targets retaining foreign drafts, prepared drafts, uncertain
      // submissions, or operator-owned targets.
      if (freshTarget && freshTargetOwned && targetDisposition === "dispose_owned_empty_target") {
        await input.browser
          .closeFreshTurnTarget?.(freshTarget.profileId, freshTarget.targetId, {
            attemptId: turnClaim?.attemptId,
            disposition: targetDisposition,
            reason: "dispatcher_post_turn_disposal",
          })
          .catch(() => undefined);
      }
      releaseConversation?.();
      releaseProfile?.();
    }
  }

  async function drainOnce(): Promise<void> {
    if (stopped) return;
    if (running) {
      rerunRequested = true;
      await running;
      if (!stopped && rerunRequested) {
        rerunRequested = false;
        return drainOnce();
      }
      return;
    }
    rerunRequested = false;
    running = (async () => {
      input.outbox.reapExpiredClaims(DISPATCH_LEASE_MS);
      let recovery: ReturnType<ReviewerTurnDispatcherInput["jobs"]["reconcileExpiredAttempts"]>;
      do {
        recovery = input.jobs.reconcileExpiredAttempts({ now: new Date().toISOString(), limit: 100 });
        if (recovery.reconciled + recovery.uncertain + recovery.fenced === 100) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      } while (!stopped && recovery.reconciled + recovery.uncertain + recovery.fenced === 100);
      const inFlight = new Set<Promise<void>>();
      while (!stopped) {
        let event: ReturnType<DispatchOutbox["claimNext"]>;
        while (!stopped && inFlight.size < MAX_INFLIGHT_TURNS
          && (event = input.outbox.claimNext(workerId, DISPATCH_LEASE_MS, [REVIEW_TURN_EVENT]))) {
          const task = handle(event).finally(() => inFlight.delete(task));
          inFlight.add(task);
        }
        if (inFlight.size === 0) break;
        await Promise.race(inFlight);
      }
      await Promise.all(inFlight);
    })().finally(() => {
      running = undefined;
      scheduleNextEligible();
    });
    return running;
  }

  function scheduleNextEligible(): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (stopped) return;
    const next = input.outbox.listPending(1, [REVIEW_TURN_EVENT])[0];
    if (!next) return;
    const delay = Math.max(0, Date.parse(next.availableAt) - Date.now());
    timer = setTimeout(() => {
      timer = undefined;
      void drainOnce();
    }, delay);
  }

  function stopAndDrain(): Promise<void> {
    if (stopPromise) return stopPromise;
    stopped = true;
    unsubscribe?.();
    unsubscribe = undefined;
    if (timer) clearTimeout(timer);
    timer = undefined;
    stopPromise = (async () => {
      if (!running) return;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const drained = await Promise.race([
        running.then(() => true),
        new Promise<false>((resolve) => {
          timeout = setTimeout(() => resolve(false), Math.max(1, input.drainTimeoutMs ?? 5_000));
        }),
      ]);
      if (timeout) clearTimeout(timeout);
      if (drained || activeTurns.size === 0) return;
      fenceActiveTurnsOnShutdown(input, activeTurns, markCompleted);
    })();
    return stopPromise;
  }

  return {
    start() {
      if (!stopped) return;
      stopPromise = undefined;
      stopped = false;
      unsubscribe = input.outbox.subscribe(() => { void drainOnce(); }, [REVIEW_TURN_EVENT]);
      void drainOnce();
    },
    stopAndDrain,
    drainOnce,
  };
}
