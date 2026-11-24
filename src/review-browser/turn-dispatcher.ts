import type { DispatchOutbox, DispatchOutboxEvent, OutboxClaim } from "../dispatch-outbox.js";
import type { ReviewerBrowserController } from "./browser-controller.js";
import type { ReviewerJobStore, ReviewerJobClaim } from "../review-thread/reviewer-job-store.js";
import { BrowserReadinessError } from "./chatgpt-page-driver.js";
import type { TurnBaseline } from "./turn-types.js";
import type { ProviderTurnHandle } from "./provider-driver.js";
import { ReviewerTargetError } from "./target-binding.js";
import { computeProjectPolicyReceipt } from "../webui-projects/validation.js";
import { isFreshDispatchPolicy, type BrowserConversationPolicyKind } from "../review-thread/conversation-policy.js";

const EVENT = "reviewer.browser_turn.ready";
const LEASE_MS = 30 * 60_000;
const RENEW_INTERVAL_MS = 5 * 60_000;
const MAX_INFLIGHT_TURNS = 4;
const AUTH_FAILURES = new Set(["login_required", "verification_required", "identity_provider_rejected", "identity_provider_unsupported_browser", "session_expired", "authentication_handoff_failed", "connector_authorization_required"]);
const BINDING_RECOVERY_FAILURES = new Set(["recovery_required", "target_ambiguous", "wrong_conversation"]);
const RETRYABLE_BROWSER_FAILURES = new Set(["navigation_unconfirmed", "browser_transport_failed", "browser_disconnected"]);

export interface ReviewerTurnDispatcher {
  start(): void;
  stopAndDrain(): Promise<void>;
  drainOnce(): Promise<void>;
}

function claimOf(event: DispatchOutboxEvent): OutboxClaim {
  return { eventId: event.id, claimOwner: event.claimedBy ?? "", claimToken: event.claimToken ?? "" };
}

/**
 * Supervise one generation phase with evidence instead of a blind wait. Each
 * iteration renews the attempt lease (so a healthy long generation never loses
 * ownership), captures recoverable partial text, and persists it as a
 * monotonic, idempotent observation. A lost or fenced lease stops supervision
 * without failing the logical wait: the reconciler owns the attempt now.
 * Unknown observations are not terminal; only the phase deadline ends the
 * loop, preserving the caller's uncertain-recovery path.
 */
async function superviseGeneration(options: {
  turn: ProviderTurnHandle;
  conversationUrl: string;
  conversationKey: string;
  expectedProjectId?: string;
  jobs: ReviewerJobStore;
  profileId: string;
  browserGeneration: number;
  claim: ReviewerJobClaim;
  baseline: TurnBaseline;
  phase: "start" | "finish";
  deadlineMs: number;
  intervalMs: number;
  isShutdown: () => boolean;
}): Promise<"generating" | "finished" | "blocked" | "unknown" | "fenced"> {
  const startedAt = Date.now();
  for (;;) {
    if (options.isShutdown()) return "fenced";
    try {
      options.jobs.renewLease({
        attemptId: options.claim.attemptId, leaseToken: options.claim.leaseToken,
        profileId: options.profileId, browserGeneration: options.browserGeneration,
      });
    } catch {
      return "fenced";
    }
    let observed;
    try {
      observed = await options.turn.driver.observeGeneration({
        context: options.turn.context,
        conversationUrl: options.conversationUrl,
        expectedConversationKey: options.conversationKey,
        ...(options.expectedProjectId ? { expectedProjectId: options.expectedProjectId } : {}),
        baseline: options.baseline,
        attemptId: options.claim.attemptId,
      });
    } catch {
      observed = undefined;
    }
    if (observed?.textPrefix !== undefined && observed.textSha256 !== undefined) {
      try {
        options.jobs.recordPartialObservation({
          attemptId: options.claim.attemptId, leaseToken: options.claim.leaseToken,
          profileId: options.profileId, browserGeneration: options.browserGeneration,
          textPrefix: observed.textPrefix, textSha256: observed.textSha256, provenance: `${options.turn.provider}-dom`,
        });
      } catch {
        return "fenced";
      }
    }
    const state = observed?.state ?? "unknown";
    if (options.phase === "start" && (state === "generating" || state === "finished" || state === "blocked")) return state;
    if (options.phase === "finish" && (state === "finished" || state === "blocked")) return state;
    if (Date.now() - startedAt >= options.deadlineMs) return "unknown";
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs));
  }
}

export function createReviewerTurnDispatcher(input: {
  outbox: DispatchOutbox;
  jobs: ReviewerJobStore;
  browser: ReviewerBrowserController;
  drainTimeoutMs?: number;
  /** Interval between generation supervision polls (default 30s). */
  observeIntervalMs?: number;
  /** Per-phase ceiling for generation supervision (default 30min). */
  generationDeadlineMs?: number;
  /**
   * Dispatch prerequisite: verify that an authenticated WebUI MCP connection
   * has acknowledged the required tool catalog for this protocol before
   * sending the wake prompt. Returning false blocks dispatch with
   * `webui_tool_surface_unavailable` instead of hoping the model improvises.
   */
  hasRequiredToolSurface?: (protocol: string, workSessionId: string) => boolean;
  /**
   * Four-state tool-catalog assurance:
   * - `qualified`: explicit catalog-ack accepted OR current real webui_round_trip receipt -> dispatch
   * - `discovered_current`: recent authenticated webui_reviewer_token session completed tools/list
   *   for the exact current toolSurfaceVersion & catalog fingerprint -> dispatch (not `accepted`)
   * - `incompatible`: explicit mismatch / missing required tools -> suspend `webui_tool_surface_unavailable`
   * - `unknown`: insufficient evidence yet -> allow wake unless `requireQualifiedToolSurface` is true
   */
  checkToolSurfaceAssurance?: (protocol: string, workSessionId: string) => "qualified" | "discovered_current" | "incompatible" | "unknown";
  /**
   * When true (e.g. `deploymentProfile === "webui_supervised"`), BOTH `"unknown"`
   * and `"incompatible"` tool-surface states suspend dispatch until a live
   * `webui_reviewer_token` session discovers or acknowledges the current catalog.
   */
  requireQualifiedToolSurface?: boolean;
  /** Narrow server-owned verifier identifying an authentic qualification fixture work session. */
  isQualificationFixtureWorkSession?: (workSessionId: string) => boolean;
  /**
   * Optional per-profile concurrency cap. Fresh-context turns always serialize
   * per profile (at most 1 concurrent fresh-tab turn per profile); set to `1`
   * to also serialize pinned conversations across the same profile.
   */
  maxConcurrentPerProfile?: number;
}): ReviewerTurnDispatcher {
  const workerId = `reviewer-browser-${process.pid}`;
  let stopped = true;
  let running: Promise<void> | undefined;
  let rerunRequested = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let stopPromise: Promise<void> | undefined;

  function markCompleted(claim: OutboxClaim, eventId: string, attemptId?: string): void {
    if (!input.outbox.markCompleted(claim)) {
      console.warn("reviewer_browser_outbox_completion_fenced", { eventId, ...(attemptId ? { attemptId } : {}) });
    }
  }
  function recordAuthenticationBlock(profileId: string, reason: string, provider = "chatgpt"): void {
    const current = input.browser.profiles.get(profileId);
    if (!current || !AUTH_FAILURES.has(reason)) return;
    const normProvider = provider.trim().toLowerCase() || "chatgpt";
    const nextAuthState = reason === "login_required" ? "manual_auth_required" : "auth_blocked";
    try {
      if (typeof input.browser.profiles.upsertProviderAuth === "function") {
        input.browser.profiles.upsertProviderAuth({
          profileId,
          provider: normProvider,
          authState: nextAuthState,
          incrementRevision: false,
          verified: false,
        });
      } else if (normProvider === "chatgpt") {
        input.browser.profiles.transition({
          profileId, expectedGeneration: current.generation,
          status: reason === "login_required" ? "login_required" : "blocked",
          authState: nextAuthState,
        });
      }
    } catch { /* a concurrent generation transition owns the newer profile state */ }
  }
  function recordBrowserTransportFailure(profileId: string, reason: string): void {
    if (!RETRYABLE_BROWSER_FAILURES.has(reason) || !["browser_transport_failed", "browser_disconnected"].includes(reason)) return;
    const current = input.browser.profiles.get(profileId);
    if (!current) return;
    try { input.browser.profiles.transition({ profileId, expectedGeneration: current.generation, status: "recovering" }); }
    catch { /* a concurrent generation transition owns the newer profile state */ }
  }
  const activeTurns = new Map<string, { claim: ReviewerJobClaim; profileId: string; generation: number; crossedDispatchBoundary: boolean; shutdownPersisted: boolean; eventClaim: OutboxClaim }>();
  const conversationTails = new Map<string, Promise<void>>();
  /** Deliberate per-profile concurrency cap (1 concurrent WebUI turn per profile). */
  const profileTails = new Map<string, Promise<void>>();

  async function lockKey(map: Map<string, Promise<void>>, key: string): Promise<() => void> {
    const previous = map.get(key);
    let release!: () => void;
    const tail = new Promise<void>((resolve) => { release = resolve; });
    map.set(key, tail);
    await previous;
    return () => {
      release();
      if (map.get(key) === tail) map.delete(key);
    };
  }

  async function lockConversation(conversationKey: string): Promise<() => void> {
    return lockKey(conversationTails, conversationKey);
  }

  async function lockProfile(profileId: string): Promise<() => void> {
    return lockKey(profileTails, profileId);
  }

  async function handle(event: DispatchOutboxEvent): Promise<void> {
    const eventClaim = claimOf(event);
    const messageId = typeof event.payload.messageId === "string" ? event.payload.messageId : event.aggregateId;
    const profileId = typeof event.payload.profileId === "string" ? event.payload.profileId : undefined;
    let turnClaim: ReviewerJobClaim | undefined;
    let turnState: { claim: ReviewerJobClaim; profileId: string; generation: number; crossedDispatchBoundary: boolean; shutdownPersisted: boolean; eventClaim: OutboxClaim } | undefined;
    let crossedDispatchBoundary = false;
    let leaseHeartbeat: ReturnType<typeof setInterval> | undefined;
    let releaseConversation: (() => void) | undefined;
    let releaseProfile: (() => void) | undefined;
    let freshTarget: { profileId: string; targetId: string } | undefined;
    const isToolSurfaceIncompatible = (protocol: string, workSessionId: string): boolean => {
      if (input.checkToolSurfaceAssurance) {
        const assurance = input.checkToolSurfaceAssurance(protocol, workSessionId);
        // Server-verified qualification fixture authority (NEVER trusts an
        // arbitrary outbox payload flag alone).
        const isAuthorizedQualificationFixture =
          input.isQualificationFixtureWorkSession?.(workSessionId) === true;
        if (input.requireQualifiedToolSurface) {
          // Under `webui_supervised`:
          //  - Production semantic supervisor dispatch requires an actual
          //    `qualified` round-trip receipt, except for a server-verified
          //    qualification fixture establishing the first receipt on a
          //    `discovered_current` catalog.
          //  - Ordinary review-loop deliveries require at least `discovered_current`.
          if (protocol === "kontrol.webui-supervisor-decision.v1" && !isAuthorizedQualificationFixture) {
            return assurance !== "qualified";
          }
          return assurance !== "qualified" && assurance !== "discovered_current";
        }
        return assurance === "incompatible";
      }
      if (input.hasRequiredToolSurface) {
        return !input.hasRequiredToolSurface(protocol, workSessionId);
      }
      return false;
    };
    const verifyAndStampProjectPolicy = async (
      claim: ReviewerJobClaim,
      browserGen: number,
      conversationPolicy: "fresh" | "pinned",
    ): Promise<{ ok: true } | { ok: false; errorCode: string }> => {
      const binding = claim.webuiProjectBinding;
      if (!binding) return { ok: true };
      if (!binding.webuiProjectKey || !binding.webuiProjectUrl) {
        return { ok: false, errorCode: "webui_project_binding_incomplete" };
      }
      let verifiedAccountSha = binding.verifiedAccountIdentitySha256;
      const bindingProvider = (binding.provider || "chatgpt").trim().toLowerCase();
      if (typeof input.browser.verifyWebUiProjectPolicy === "function") {
        const live = await input.browser.verifyWebUiProjectPolicy({
          profileId: profileId!,
          binding: {
            id: binding.id,
            workspaceProjectId: binding.workspaceProjectId ?? "",
            browserProfileId: profileId!,
            provider: bindingProvider,
            webuiProjectKey: binding.webuiProjectKey,
            webuiProjectUrl: binding.webuiProjectUrl,
            projectFingerprint: binding.projectFingerprint,
            contextPolicyVersion: binding.contextPolicyVersion,
            contextPolicySha256: binding.contextPolicySha256,
            memoryMode: "project_only",
            contextIsolationAssurance: "verified",
            sharingStatus: "private",
            verifiedAuthRevision: binding.verifiedAuthRevision,
            verifiedAccountIdentitySha256: binding.verifiedAccountIdentitySha256,
            accountIdentityAssurance: binding.accountIdentityAssurance,
            status: "active",
            revision: binding.revision ?? 1,
            createdAt: "",
            updatedAt: "",
          },
        });
        if (live.status === "authentication_required") {
          return { ok: false, errorCode: "login_required" };
        }
        if (live.status !== "verified_project" || live.projectKey !== binding.webuiProjectKey) {
          return { ok: false, errorCode: "webui_project_verification_failed" };
        }
        if (live.sharingStatus !== "private") {
          return { ok: false, errorCode: live.sharingStatus === "shared" ? "shared_project_not_allowed" : "sharing_status_unverified" };
        }
        if (live.memoryMode !== "project_only" && live.memoryMode !== "memory_disabled") {
          return { ok: false, errorCode: "webui_project_memory_not_isolated" };
        }
        if (live.accountIdentityAssurance !== "verified" || !live.accountIdentitySha256) {
          return { ok: false, errorCode: "webui_account_identity_unverified" };
        }
        if (binding.verifiedAccountIdentitySha256 && live.accountIdentitySha256 !== binding.verifiedAccountIdentitySha256) {
          return { ok: false, errorCode: "webui_project_account_mismatch" };
        }
        if (!live.instructionsReadable) {
          return { ok: false, errorCode: "webui_project_context_unverifiable" };
        }
        if (live.managedContextSha256 !== binding.contextPolicySha256) {
          return { ok: false, errorCode: "webui_project_context_stale" };
        }
        verifiedAccountSha = live.accountIdentitySha256;
      }
      const providerAuth = input.browser.profiles.getProviderAuth?.(profileId!, bindingProvider);
      const effectiveProviderAuthRevision =
        binding.verifiedAuthRevision
        ?? providerAuth?.authRevision
        ?? (bindingProvider === "chatgpt" ? profile?.authRevision : undefined)
        ?? 0;
      const receiptSha256 = computeProjectPolicyReceipt({
        provider: bindingProvider,
        projectKey: binding.webuiProjectKey,
        bindingId: binding.id,
        bindingRevision: binding.revision ?? 1,
        contextPolicyVersion: binding.contextPolicyVersion,
        contextPolicySha256: binding.contextPolicySha256,
        profileId: profileId!,
        browserGeneration: browserGen,
        profileAuthRevision: effectiveProviderAuthRevision,
        accountIdentitySha256: verifiedAccountSha,
        conversationPolicy,
      });
      input.jobs.recordProjectPolicyReceipt?.({
        attemptId: claim.attemptId,
        leaseToken: claim.leaseToken,
        profileId: profileId!,
        browserGeneration: browserGen,
        receiptSha256,
      });
      return { ok: true };
    };
    if (!profileId) {
      input.outbox.markFailed(eventClaim, "review_browser_profile_missing", LEASE_MS);
      return;
    }
    let profile = input.browser.profiles.get(profileId);
    if (!profile) {
      input.outbox.markFailed(eventClaim, "review_browser_profile_unavailable", LEASE_MS);
      return;
    }
    const turnProvider = (input.jobs.peekProvider?.(messageId)?.trim().toLowerCase() || "chatgpt");
    // Physical manual-auth handoff owns the Chromium user-data-dir for all providers.
    if (["manual_auth_in_progress", "handoff_pending"].includes(profile.authState)) {
      input.outbox.markSuspended(eventClaim, `review_browser_auth_suspended:${profile.authState}`);
      return;
    }
    // Provider-scoped auth block: only suspend this turn when THIS turn's provider is blocked/logged out.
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
      // Bound fresh-context concurrency to 1 active WebUI turn per profile (or
      // all turns per profile when explicitly configured with maxConcurrentPerProfile=1).
      if (isFresh || input.maxConcurrentPerProfile === 1) {
        releaseProfile = await lockProfile(profileId);
      }
      if (stopped) {
        input.outbox.markFailed(eventClaim, "shutdown_before_dispatch", LEASE_MS);
        return;
      }
      // P0.23: Ensure a live browser process exists BEFORE claiming any turn so an
      // unclean restart (where DB says status=ready but in-memory process map is empty)
      // refreshes to the new authoritative generation before claim/transition.
      if (typeof input.browser.ensureProfileReady === "function") {
        profile = await input.browser.ensureProfileReady(profileId);
      } else if (!profile.generation || profile.status === "stopped" || profile.status === "recovering" || profile.status === "blocked") {
        profile = await input.browser.startProfile(profileId, profile.mode);
      }
      let turn: ProviderTurnHandle;
      let targetId: string | undefined;
      if (!isFresh) {
        // Pinned conversation: restore and verify exact target BEFORE claiming
        // an attempt so ambiguous/unauthenticated targets suspend cleanly.
        const restored = await input.browser.restoreThread(threadId);
        if (restored.readiness?.status === "generation_active") {
          input.outbox.release(eventClaim, 5_000, "bound_conversation_generation_active");
          return;
        }
        if (stopped) {
          input.outbox.markFailed(eventClaim, "shutdown_before_dispatch", LEASE_MS);
          return;
        }
        const authoritativeGeneration = restored.target.browserGeneration || profile.generation;
        if (authoritativeGeneration !== profile.generation) {
          profile = { ...profile, generation: authoritativeGeneration };
        }
        turnClaim = input.jobs.claim({ messageId, profileId, browserGeneration: profile.generation, leaseMs: LEASE_MS });
        if (!turnClaim) {
          markCompleted(eventClaim, event.id);
          return;
        }
        if (isToolSurfaceIncompatible(turnClaim.protocol, turnClaim.workSessionId)) {
          input.jobs.transition({
            attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId,
            browserGeneration: profile.generation, nextStatus: "blocked_browser",
            errorCode: "webui_tool_surface_unavailable",
          });
          input.outbox.markSuspended(eventClaim, "webui_tool_surface_unavailable");
          return;
        }
        turn = restored;
        targetId = restored.target.targetId;
      } else {
        // Fresh context: claim first (no pre-bound conversation required), check
        // required WebUI MCP tool catalog, then provision a fresh ChatGPT tab.
        turnClaim = input.jobs.claim({ messageId, profileId, browserGeneration: profile.generation, leaseMs: LEASE_MS });
        if (!turnClaim) {
          markCompleted(eventClaim, event.id);
          return;
        }
        if (isToolSurfaceIncompatible(turnClaim.protocol, turnClaim.workSessionId)) {
          input.jobs.transition({
            attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId,
            browserGeneration: profile.generation, nextStatus: "blocked_browser",
            errorCode: "webui_tool_surface_unavailable",
          });
          input.outbox.markSuspended(eventClaim, "webui_tool_surface_unavailable");
          return;
        }
        // Live exact-turn Project-policy verification on a temporary target BEFORE
        // creating the fresh conversation target.
        const policyCheck = await verifyAndStampProjectPolicy(turnClaim, profile.generation, "fresh");
        if (!policyCheck.ok) {
          const authBlocked = AUTH_FAILURES.has(policyCheck.errorCode);
          if (authBlocked) recordAuthenticationBlock(profileId, policyCheck.errorCode, turnClaim.webuiProvider ?? turnProvider);
          input.jobs.transition({
            attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId,
            browserGeneration: profile.generation,
            nextStatus: authBlocked ? "blocked_auth" : "blocked_browser",
            errorCode: policyCheck.errorCode,
          });
          if (authBlocked) input.outbox.markSuspended(eventClaim, `review_browser_auth_suspended:${policyCheck.errorCode}`);
          else input.outbox.markFailed(eventClaim, policyCheck.errorCode, LEASE_MS);
          return;
        }
        const fresh = await input.browser.createFreshTurnTarget({
          profileId,
          attemptId: turnClaim.attemptId,
          projectBinding: turnClaim.webuiProjectBinding,
        });
        turn = fresh;
        targetId = fresh.target.targetId;
        freshTarget = { profileId, targetId };
        // P0: Persist durable fresh targetId BEFORE browser_ready / dispatching
        // so crash/uncertainty after send always retains a durable handle to the preserved tab.
        input.jobs.bindFreshAttemptTarget?.({
          attemptId: turnClaim.attemptId,
          leaseToken: turnClaim.leaseToken,
          profileId,
          browserGeneration: profile.generation,
          targetId,
        });
      }
      if (stopped) {
        input.jobs.transition({ attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId, browserGeneration: profile.generation, nextStatus: "blocked_browser", errorCode: "shutdown_before_dispatch" });
        input.outbox.markFailed(eventClaim, "shutdown_before_dispatch", LEASE_MS);
        return;
      }
      // For pinned Project-bound turns, run live exact-turn Project-policy verification
      // and stamp the receipt before browser_ready -> dispatching.
      if (!isFresh && turnClaim.webuiProjectBinding) {
        const policyCheck = await verifyAndStampProjectPolicy(turnClaim, profile.generation, "pinned");
        if (!policyCheck.ok) {
          const authBlocked = AUTH_FAILURES.has(policyCheck.errorCode);
          if (authBlocked) recordAuthenticationBlock(profileId, policyCheck.errorCode, turnClaim.webuiProvider ?? turnProvider);
          input.jobs.transition({
            attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId,
            browserGeneration: profile.generation,
            nextStatus: authBlocked ? "blocked_auth" : "blocked_browser",
            errorCode: policyCheck.errorCode,
          });
          if (authBlocked) input.outbox.markSuspended(eventClaim, `review_browser_auth_suspended:${policyCheck.errorCode}`);
          else input.outbox.markFailed(eventClaim, policyCheck.errorCode, LEASE_MS);
          return;
        }
      }
      input.jobs.transition({ attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId, browserGeneration: profile.generation, nextStatus: "browser_ready" });
      turnState = { claim: turnClaim, profileId, generation: profile.generation, crossedDispatchBoundary: false, shutdownPersisted: false, eventClaim };
      activeTurns.set(turnClaim.attemptId, turnState);
      leaseHeartbeat = setInterval(() => {
        try { input.jobs.renewLease({ attemptId: turnClaim!.attemptId, leaseToken: turnClaim!.leaseToken, profileId: profileId!, browserGeneration: profile!.generation, leaseMs: LEASE_MS }); }
        catch { /* a stale generation cannot renew; the durable attempt remains fenced */ }
      }, RENEW_INTERVAL_MS);
      if (!isFresh && turnClaim.conversationKey) {
        releaseConversation = await lockConversation(turnClaim.conversationKey);
      }
      if (stopped || turnState.shutdownPersisted) return;
      let baseline: TurnBaseline = isFresh
        ? { conversationKey: "", userMessageCount: 0, assistantMessageCount: 0, capturedAt: new Date().toISOString() }
        : await turn.driver.captureTurnBaseline({
          context: turn.context,
          conversationUrl: turn.target.conversationUrl,
          expectedConversationKey: turn.target.conversationKey,
          ...(turn.target.projectKey ? { expectedProjectId: turn.target.projectKey } : {}),
        });
      if (stopped) {
        input.jobs.transition({ attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId, browserGeneration: profile.generation, nextStatus: "blocked_browser", errorCode: "shutdown_before_dispatch" });
        input.outbox.markFailed(eventClaim, "shutdown_before_dispatch", LEASE_MS);
        return;
      }
      // Persist the irreversible boundary before the only send action.
      input.jobs.transition({ attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId, browserGeneration: profile.generation, nextStatus: "dispatching" });
      crossedDispatchBoundary = true;
      turnState!.crossedDispatchBoundary = true;
      const result = isFresh
        ? await turn.driver.submitFreshTurn({
          context: turn.context, promptText: turnClaim.prompt, attemptId: turnClaim.attemptId,
          ...(turn.target.projectKey ? { expectedProjectId: turn.target.projectKey } : {}),
        })
        : await turn.driver.submitTurn({
          context: turn.context, conversationUrl: turn.target.conversationUrl,
          expectedConversationKey: turnClaim.conversationKey!, promptText: turnClaim.prompt,
          attemptId: turnClaim.attemptId, baseline,
          ...(turn.target.projectKey ? { expectedProjectId: turn.target.projectKey } : {}),
        });
      if (turnState!.shutdownPersisted) return;
      if (result.status === "accepted") {
        if (isFresh && result.conversationUrl && result.conversationKey && result.conversationFingerprint) {
          if (turnClaim.conversationPolicy.kind === "fresh_persistent" && input.jobs.bindPersistentThreadConversation) {
            // Promote the first persistent_project_thread conversation to durable review_threads identity.
            input.jobs.bindPersistentThreadConversation({
              reviewThreadId: turnClaim.reviewThreadId,
              attemptId: turnClaim.attemptId,
              leaseToken: turnClaim.leaseToken,
              profileId,
              browserGeneration: profile.generation,
              conversationUrl: result.conversationUrl,
              conversationKey: result.conversationKey,
              conversationFingerprint: result.conversationFingerprint,
              targetId,
            });
          } else {
            // isolated_review (fresh_ephemeral): bind to the ATTEMPT only, never the durable reviewer thread.
            input.jobs.bindFreshAttemptConversation({
              attemptId: turnClaim.attemptId,
              leaseToken: turnClaim.leaseToken,
              profileId,
              browserGeneration: profile.generation,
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
        input.jobs.transition({ attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId, browserGeneration: profile.generation, nextStatus: "prompt_accepted" });
        markCompleted(eventClaim, event.id, turnClaim.attemptId);
        const supervision = {
          turn,
          conversationUrl: result.conversationUrl ?? turn.target.conversationUrl,
          conversationKey: result.conversationKey,
          ...(turn.target.projectKey ? { expectedProjectId: turn.target.projectKey } : {}),
          jobs: input.jobs, profileId, browserGeneration: profile.generation,
          claim: turnClaim, baseline,
          deadlineMs: input.generationDeadlineMs ?? 30 * 60_000,
          intervalMs: input.observeIntervalMs ?? 30_000,
          isShutdown: () => turnState!.shutdownPersisted,
        };
        let generation = await superviseGeneration({ ...supervision, phase: "start" });
        if (turnState!.shutdownPersisted || generation === "fenced") return;
        if (generation === "generating") {
          input.jobs.transition({ attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId, browserGeneration: profile.generation, nextStatus: "model_generating" });
          generation = await superviseGeneration({ ...supervision, phase: "finish" });
          if (turnState!.shutdownPersisted || generation === "fenced") return;
        }
        if (generation === "finished") {
          input.jobs.transition({ attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId, browserGeneration: profile.generation, nextStatus: "generation_finished" });
          input.jobs.transition({ attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId, browserGeneration: profile.generation, nextStatus: "awaiting_feedback" });
        } else {
          if (generation === "blocked") recordAuthenticationBlock(profileId, "session_expired", turn.provider);
          input.jobs.transition({ attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId, browserGeneration: profile.generation,
            nextStatus: "uncertain", errorCode: generation === "blocked" ? "authentication_lost_during_review" : "generation_observation_unavailable" });
        }
      } else if (result.status === "uncertain") {
        if (AUTH_FAILURES.has(result.reason)) recordAuthenticationBlock(profileId, result.reason, turn.provider);
        input.jobs.transition({ attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId, browserGeneration: profile.generation, nextStatus: "uncertain", errorCode: result.reason });
        markCompleted(eventClaim, event.id, turnClaim.attemptId);
      } else {
        const authBlocked = AUTH_FAILURES.has(result.reason);
        const blocked = authBlocked || ["authentication_handoff_failed", "connector_authorization_required"].includes(result.reason);
        if (authBlocked) recordAuthenticationBlock(profileId, result.reason, turn.provider);
        else recordBrowserTransportFailure(profileId, result.reason);
        input.jobs.transition({ attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId, browserGeneration: profile.generation, nextStatus: blocked ? "blocked_auth" : "blocked_browser", errorCode: result.reason });
        if (authBlocked) input.outbox.markSuspended(eventClaim, `review_browser_auth_suspended:${result.reason}`);
        else if (BINDING_RECOVERY_FAILURES.has(result.reason)) {
          input.browser.requireBindingRecovery(threadId, result.reason);
          input.outbox.markSuspended(eventClaim, `reviewer.browser_binding_suspended:${result.reason}`);
        }
        else if (RETRYABLE_BROWSER_FAILURES.has(result.reason)) input.outbox.release(eventClaim, 5_000, result.reason);
        else input.outbox.markFailed(eventClaim, result.reason, LEASE_MS);
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      console.error(`[kontrol] review-browser turn dispatch error (attempt=${turnClaim?.attemptId ?? "none"}, crossedDispatchBoundary=${crossedDispatchBoundary}): ${errMsg}`);
      const latest = input.outbox.get(event.id);
      if (turnClaim) {
        const profile = input.browser.profiles.get(profileId!);
        const readiness = error instanceof BrowserReadinessError ? error.readiness : undefined;
        const authBlocked = readiness !== undefined && AUTH_FAILURES.has(readiness);
        const retryableBrowserFailure = readiness !== undefined && RETRYABLE_BROWSER_FAILURES.has(readiness);
        if (authBlocked) recordAuthenticationBlock(profileId!, readiness!, turnClaim.webuiProvider ?? turnProvider);
        else if (retryableBrowserFailure) recordBrowserTransportFailure(profileId!, readiness!);
        if (profile) {
          try {
            input.jobs.transition({ attemptId: turnClaim.attemptId, leaseToken: turnClaim.leaseToken, profileId: profileId!, browserGeneration: profile.generation,
              nextStatus: crossedDispatchBoundary ? "uncertain" : authBlocked ? "blocked_auth" : "blocked_browser",
              errorCode: crossedDispatchBoundary ? "dispatch_result_unavailable" : authBlocked ? readiness : "browser_not_ready_before_dispatch" });
          } catch { /* a stale/fenced attempt remains durable for reconciliation */ }
        }
        if (latest?.status === "claimed") {
          if (crossedDispatchBoundary) markCompleted(eventClaim, event.id, turnClaim.attemptId);
          else if (authBlocked) input.outbox.markSuspended(eventClaim, `review_browser_auth_suspended:${readiness}`);
          else if (error instanceof ReviewerTargetError && BINDING_RECOVERY_FAILURES.has(error.code)) {
            input.outbox.markSuspended(eventClaim, `reviewer.browser_binding_suspended:${error.code}`);
          }
          else if (retryableBrowserFailure) input.outbox.release(eventClaim, 5_000, readiness!);
          else input.outbox.markFailed(eventClaim, "browser_not_ready_before_dispatch", LEASE_MS);
        }
      } else if (latest?.status === "claimed") {
        const latestProfile = input.browser.profiles.get(profileId!);
        const latestProviderAuth = input.browser.profiles.getProviderAuth?.(profileId!, turnProvider);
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
          input.outbox.markFailed(eventClaim, error instanceof Error ? error.message.slice(0, 300) : "browser_dispatch_failed", LEASE_MS);
        }
      }
    } finally {
      if (leaseHeartbeat) clearInterval(leaseHeartbeat);
      if (turnClaim) activeTurns.delete(turnClaim.attemptId);
      // P1-2: Definitely-unsent fresh targets are cleaned up immediately;
      // once crossedDispatchBoundary is true, preserve the tab for settlement or reconciliation.
      if (freshTarget && !crossedDispatchBoundary) {
        await input.browser.closeFreshTurnTarget?.(freshTarget.profileId, freshTarget.targetId).catch(() => undefined);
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
      input.outbox.reapExpiredClaims(LEASE_MS);
      let recovery: ReturnType<ReviewerJobStore["reconcileExpiredAttempts"]>;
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
          && (event = input.outbox.claimNext(workerId, LEASE_MS, [EVENT]))) {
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
    const next = input.outbox.listPending(1, [EVENT])[0];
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
        new Promise<false>((resolve) => { timeout = setTimeout(() => resolve(false), Math.max(1, input.drainTimeoutMs ?? 5_000)); }),
      ]);
      if (timeout) clearTimeout(timeout);
      if (drained || activeTurns.size === 0) return;
      for (const current of activeTurns.values()) {
        try {
          input.jobs.transition({
            attemptId: current.claim.attemptId, leaseToken: current.claim.leaseToken,
            profileId: current.profileId, browserGeneration: current.generation,
            nextStatus: current.crossedDispatchBoundary ? "uncertain" : "blocked_browser",
            errorCode: current.crossedDispatchBoundary ? "shutdown_during_dispatch" : "shutdown_before_dispatch",
          });
        } catch { /* a concurrent authoritative transition already fenced this attempt */ }
        if (current.crossedDispatchBoundary) markCompleted(current.eventClaim, current.eventClaim.eventId, current.claim.attemptId);
        else input.outbox.markFailed(current.eventClaim, "shutdown_before_dispatch", LEASE_MS);
        current.shutdownPersisted = true;
      }
    })();
    return stopPromise;
  }

  return {
    start() {
      if (!stopped) return;
      stopPromise = undefined;
      stopped = false;
      unsubscribe = input.outbox.subscribe(() => { void drainOnce(); }, [EVENT]);
      // Reconcile durable work left by a crash before relying on notifications.
      void drainOnce();
    },
    stopAndDrain,
    drainOnce,
  };
}
