/**
 * Failure classification and profile state synchronization for reviewer browser
 * turn dispatch. Distinguishes:
 *  - Authentication / external connector consent blocks
 *  - Binding recovery failures (ambiguous / wrong conversation)
 *  - Retryable transient browser transport failures (when empty & unsent)
 *  - Foreign human-authored drafts (never overwrite; surface actionable block)
 *  - Stranded Kontrol drafts (preserve & expose recovery; never spawn duplicate tabs)
 *  - Permanent protocol/control failures
 */
import type { ReviewerBrowserController } from "../browser-controller.js";

export const AUTH_FAILURES = new Set([
  "login_required",
  "verification_required",
  "identity_provider_rejected",
  "identity_provider_unsupported_browser",
  "session_expired",
  "authentication_handoff_failed",
  "connector_authorization_required",
]);

export const BINDING_RECOVERY_FAILURES = new Set([
  "recovery_required",
  "target_ambiguous",
  "wrong_conversation",
]);

export const RETRYABLE_BROWSER_FAILURES = new Set([
  "navigation_unconfirmed",
  "browser_transport_failed",
  "browser_disconnected",
]);

export const DRAFT_CONFLICT_FAILURES = new Set([
  "foreign_draft_present",
  "kontrol_draft_present",
  "other_kontrol_draft_present",
  "composer_not_empty",
  "composer_empty_before_send",
]);

export type BrowserFailureCategory =
  | "auth_blocked"
  | "binding_recovery"
  | "foreign_draft"
  | "other_kontrol_draft"
  | "kontrol_draft"
  | "retryable_transport"
  | "permanent_browser";

export function classifyBrowserRejection(input: {
  reason: string;
  draftPresent?: boolean;
  foreignDraftPresent?: boolean;
  observedDraftKind?: string;
}): BrowserFailureCategory {
  if (AUTH_FAILURES.has(input.reason)) return "auth_blocked";
  if (input.foreignDraftPresent || input.reason === "foreign_draft_present" || input.observedDraftKind === "foreign_draft") {
    return "foreign_draft";
  }
  if (input.reason === "other_kontrol_draft_present" || input.observedDraftKind === "other_kontrol_draft") {
    return "other_kontrol_draft";
  }
  if (input.draftPresent || input.reason === "kontrol_draft_present" || input.observedDraftKind === "expected_draft") {
    return "kontrol_draft";
  }
  if (BINDING_RECOVERY_FAILURES.has(input.reason)) return "binding_recovery";
  if (RETRYABLE_BROWSER_FAILURES.has(input.reason)) return "retryable_transport";
  return "permanent_browser";
}

export function recordAuthenticationBlock(
  browser: ReviewerBrowserController,
  profileId: string,
  reason: string,
  provider = "chatgpt",
): void {
  const current = browser.profiles.get(profileId);
  if (!current || !AUTH_FAILURES.has(reason)) return;
  const normProvider = provider.trim().toLowerCase() || "chatgpt";
  const nextAuthState = reason === "login_required" ? "manual_auth_required" : "auth_blocked";
  try {
    if (typeof browser.profiles.upsertProviderAuth === "function") {
      browser.profiles.upsertProviderAuth({
        profileId,
        provider: normProvider,
        authState: nextAuthState,
        incrementRevision: false,
        verified: false,
      });
    } else if (normProvider === "chatgpt") {
      browser.profiles.transition({
        profileId,
        expectedGeneration: current.generation,
        status: reason === "login_required" ? "login_required" : "blocked",
        authState: nextAuthState,
      });
    }
  } catch {
    /* a concurrent generation transition owns the newer profile state */
  }
}

export function recordBrowserTransportFailure(
  browser: ReviewerBrowserController,
  profileId: string,
  reason: string,
): void {
  if (!RETRYABLE_BROWSER_FAILURES.has(reason) || !["browser_transport_failed", "browser_disconnected"].includes(reason)) {
    return;
  }
  const current = browser.profiles.get(profileId);
  if (!current) return;
  try {
    browser.profiles.transition({ profileId, expectedGeneration: current.generation, status: "recovering" });
  } catch {
    /* a concurrent generation transition owns the newer profile state */
  }
}
