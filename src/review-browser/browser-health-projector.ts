/**
 * BrowserHealthProjector — read-only health projection over physical Chrome
 * process ownership, CDP connectivity, durable provider auth state, bindings,
 * and queued/active/uncertain/blocked browser turns.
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
      };
    },
  };
}
