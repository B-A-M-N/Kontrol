/**
 * BrowserHealthProjector — read-only health projection over physical Chrome
 * process ownership, CDP connectivity, durable provider auth state, bindings,
 * and queued/active/uncertain/blocked browser turns.
 *
 * Also exposes `projectRedactedBrowserHealth` (Section 11) so authorized
 * non-owner orchestration participants / reviewers can observe coarse health
 * states WITHOUT weakening profile-owner checks on control/CDP operations and
 * WITHOUT exposing profile paths, URLs, cookies, or credentials.
 */
import { eq } from "drizzle-orm";
import type { DatabaseHandle } from "../db/client.js";
import { reviewBrowserTurns, reviewThreads } from "../db/schema.js";
import {
  inspectOwnedProcess,
  type CdpAttachDiagnostic,
  type ReviewerBrowserOwnership,
} from "./chrome-process.js";
import type { ReviewerBrowserProfileStore } from "./profile-store.js";
import type { BrowserProcessSupervisor } from "./browser-process-supervisor.js";

export interface BrowserHealthReport {
  browserOwnership: ReviewerBrowserOwnership;
  browserProcess: "running" | "manual_authentication" | "ownership_unknown" | "not_attached" | "stopped";
  cdpConnection: "connected" | "disconnected" | "disabled" | "not_attached";
  consentRequired?: boolean;
  attachDiagnostic?: CdpAttachDiagnostic;
  authState: string;
  manualAuthProvider?: string;
  lastVerifiedAt?: string;
  browserProduct?: string;
  remoteDebuggingEnabled?: boolean;
  browserLaunchDiagnostic?: string;
  bindings: { bound: number; recoveryRequired: number; other: number };
  dispatch: { queued: number; active: number; uncertain: number; blocked: number };
  /** K-011: per-blocked-turn recovery projections for this profile. */
  blockedTurns?: Array<{
    turnId: string;
    workSessionId: string;
    blockingReason: string;
    recoverable: boolean;
    requiredOperatorAction: string;
    lastObservedAt: string;
    possibleSubmissionAccepted: boolean;
  }>;
}

export interface RedactedBrowserHealthProjection {
  provider: string;
  profileConfigured: boolean;
  profileCount: number;
  authState: "authenticated" | "unauthenticated" | "unknown";
  activeTurnCount: number;
  uncertainTurnCount: number;
  blockedAuthTurnCount: number;
  blockedBrowserTurnCount: number;
}

export function projectRedactedBrowserHealth(
  db: DatabaseHandle,
  options?: { provider?: string; configuredProfileId?: string },
): RedactedBrowserHealthProjection {
  const provider = options?.provider?.trim().toLowerCase() || "chatgpt";
  let profileCount = 0;
  let authState: RedactedBrowserHealthProjection["authState"] = "unknown";
  let activeTurnCount = 0;
  let uncertainTurnCount = 0;
  let blockedAuthTurnCount = 0;
  let blockedBrowserTurnCount = 0;

  try {
    const profiles = db.sqlite.prepare(
      "select id, auth_state as authState from review_browser_profiles",
    ).all() as Array<{ id: string; authState?: string | null }>;
    profileCount = profiles.length;
    const target = options?.configuredProfileId
      ? profiles.find((p) => p.id === options.configuredProfileId)
      : (profiles.length === 1 ? profiles[0] : undefined);
    if (target) {
      try {
        const provAuth = db.sqlite.prepare(
          "select auth_state as authState from review_browser_provider_auth where profile_id = ? and provider = ? limit 1",
        ).get(target.id, provider) as { authState?: string | null } | undefined;
        const effective = provAuth?.authState ?? (provider === "chatgpt" ? target.authState : undefined);
        authState = effective === "authenticated" ? "authenticated" : effective ? "unauthenticated" : "unknown";
      } catch {
        authState = target.authState === "authenticated" ? "authenticated" : "unauthenticated";
      }
    }
  } catch { /* table may not exist in minimal fixtures */ }

  try {
    const turns = db.sqlite.prepare(`
      select state, count(*) as c
        from review_browser_turns
       where state in ('leased', 'browser_ready', 'dispatching', 'prompt_accepted', 'model_generating', 'generation_finished', 'awaiting_feedback', 'uncertain', 'blocked_auth', 'blocked_browser')
       group by state
    `).all() as Array<{ state: string; c: number }>;
    for (const row of turns) {
      if (row.state === "uncertain") uncertainTurnCount += row.c;
      else if (row.state === "blocked_auth") blockedAuthTurnCount += row.c;
      else if (row.state === "blocked_browser") blockedBrowserTurnCount += row.c;
      else activeTurnCount += row.c;
    }
  } catch { /* table may not exist in minimal fixtures */ }

  return {
    provider,
    profileConfigured: Boolean(options?.configuredProfileId) || profileCount > 0,
    profileCount,
    authState,
    activeTurnCount,
    uncertainTurnCount,
    blockedAuthTurnCount,
    blockedBrowserTurnCount,
  };
}

export function createBrowserHealthProjector(deps: {
  database: DatabaseHandle;
  profiles: ReviewerBrowserProfileStore;
  supervisor: BrowserProcessSupervisor;
}) {
  return {
    async inspectHealth(profileId: string): Promise<BrowserHealthReport> {
      const profile = deps.profiles.get(profileId);
      if (!profile) throw new Error("Reviewer browser profile is not registered.");
      const chrome = deps.supervisor.getProcess(profileId);
      const manualOwner = !deps.supervisor.hasManualProcess(profileId) && profile.manualAuthPid
        ? await inspectOwnedProcess({
            pid: profile.manualAuthPid,
            processStartIdentity: profile.manualAuthProcessStartIdentity,
            bootIdentity: profile.manualAuthBootIdentity,
          })
        : undefined;
      const manualAuthentication = deps.supervisor.hasManualProcess(profileId) || manualOwner === "same";
      let cdpConnection: "connected" | "disconnected" | "disabled" | "not_attached" = manualAuthentication
        ? "disabled" : chrome ? "disconnected" : "not_attached";
      if (chrome) {
        try {
          const version = await chrome.cdp.send<Record<string, unknown>>("Browser.getVersion", {}, undefined, 2_000);
          cdpConnection = version.product ? "connected" : "disconnected";
        } catch {
          cdpConnection = "disconnected";
        }
      }
      const threadBindings = deps.database.db.select({ status: reviewThreads.conversationBindingStatus })
        .from(reviewThreads).where(eq(reviewThreads.browserProfileId, profileId)).all();
      const turnStates = deps.database.db.select({ state: reviewBrowserTurns.state })
        .from(reviewBrowserTurns).where(eq(reviewBrowserTurns.profileId, profileId)).all();
      const queuedRow = deps.database.sqlite.prepare(`select count(*) as count from review_thread_messages m
        join review_threads t on t.id = m.thread_id where t.browser_profile_id = ? and m.status = 'queued'`).get(profileId) as { count: number };
      const activeStates = new Set([
        "leased", "browser_ready", "dispatching", "prompt_accepted",
        "model_generating", "generation_finished", "awaiting_feedback",
      ]);
      // K-011: per-blocked-turn recovery projections. Each blocked turn names
      // its authoritative reason, whether operator recovery is possible, and
      // whether an uncertain attempt may already have been accepted (so the
      // prompt is NEVER auto-resent). Healthy turns are unaffected — one
      // blocked conversation cannot prevent others from operating.
      const blockedTurnRows = deps.database.sqlite.prepare(`
        select t.id as turnId, t.review_thread_id as reviewThreadId, t.review_message_id as messageId,
               t.state as state, t.error_code as errorCode, t.last_progress_at as lastObservedAt,
               t.acceptance_evidence_json is not null as acceptanceObserved,
               t.submitted_at is not null as submissionObserved
          from review_browser_turns t
         where t.profile_id = ? and t.state in ('blocked_auth', 'blocked_browser')
         order by coalesce(t.last_progress_at, t.created_at) desc limit 50
      `).all(profileId) as Array<{
        turnId: string; reviewThreadId: string; messageId: string;
        state: string; errorCode: string | null; lastObservedAt: string;
        acceptanceObserved: number; submissionObserved: number;
      }>;
      const blockedTurns = blockedTurnRows.map((row) => {
        const authBlocked = row.state === "blocked_auth";
        const errorCode = row.errorCode ?? (authBlocked ? "blocked_auth" : "blocked_browser");
        // A submitted/acceptance-observed turn MUST NOT be resent: recovery
        // is inspection-only until feedback or an explicit operator
        // reconciliation commits.
        const possibleSubmissionAccepted = row.submissionObserved === 1 || row.acceptanceObserved === 1;
        return {
          turnId: row.turnId,
          workSessionId: row.reviewThreadId,
          blockingReason: errorCode,
          recoverable: authBlocked
            ? !possibleSubmissionAccepted
            : true,
          requiredOperatorAction: authBlocked
            ? (possibleSubmissionAccepted
              ? "Inspect the bound conversation; do not resend. Commit feedback or reconcile the uncertain attempt explicitly."
              : "Authenticate manually, then requeue via the recovery tools.")
            : (possibleSubmissionAccepted
              ? "Inspect the bound conversation; do not resend. Commit feedback or reconcile the uncertain attempt explicitly."
              : "Resolve the browser/profile condition, then requeue via the recovery tools."),
          lastObservedAt: row.lastObservedAt,
          possibleSubmissionAccepted,
        };
      });
      const attachDiagnostic = deps.supervisor.getLastAttachDiagnostic(profileId);
      const consentRequired = cdpConnection !== "connected" && attachDiagnostic?.code === "cdp_consent_required";
      return {
        browserOwnership: chrome?.ownership ?? deps.supervisor.ownership,
        browserProcess: manualAuthentication ? "manual_authentication" as const
          : manualOwner === "unknown" ? "ownership_unknown" as const
            : chrome ? "running" as const : profile.status === "stopped" ? "stopped" as const : "not_attached" as const,
        cdpConnection,
        ...(consentRequired ? { consentRequired: true } : {}),
        ...(cdpConnection !== "connected" && attachDiagnostic ? { attachDiagnostic } : {}),
        authState: profile.authState,
        ...(profile.manualAuthProvider ? { manualAuthProvider: profile.manualAuthProvider } : {}),
        ...(profile.lastVerifiedAt ? { lastVerifiedAt: profile.lastVerifiedAt } : {}),
        ...(profile.browserProduct ? { browserProduct: profile.browserProduct } : {}),
        ...(profile.remoteDebuggingEnabled !== undefined ? { remoteDebuggingEnabled: profile.remoteDebuggingEnabled } : {}),
        ...(profile.browserLaunchDiagnostic !== undefined ? { browserLaunchDiagnostic: profile.browserLaunchDiagnostic } : {}),
        bindings: {
          bound: threadBindings.filter((binding) => binding.status === "bound").length,
          recoveryRequired: threadBindings.filter((binding) => binding.status === "recovery_required").length,
          other: threadBindings.filter((binding) => binding.status !== "bound" && binding.status !== "recovery_required").length,
        },
        dispatch: {
          queued: queuedRow.count,
          active: turnStates.filter((turn) => activeStates.has(turn.state)).length,
          uncertain: turnStates.filter((turn) => turn.state === "uncertain").length,
          blocked: turnStates.filter((turn) => ["blocked_auth", "blocked_browser", "failed"].includes(turn.state)).length,
        },
        ...(blockedTurns.length > 0 ? { blockedTurns } : {}),
      };
    },
  };
}
