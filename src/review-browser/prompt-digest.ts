/**
 * Provider-neutral prompt normalization, digesting, and browser-readiness
 * error definitions shared across `review-browser/dispatch/*` and all WebUI
 * provider drivers (B-002).
 */
import { createHash } from "node:crypto";

export type BrowserReadinessStatus =
  | "login_required"
  | "verification_required"
  | "identity_provider_rejected"
  | "identity_provider_unsupported_browser"
  | "session_expired"
  | "authentication_handoff_failed"
  | "connector_authorization_required"
  | "composer_unavailable"
  | "wrong_conversation"
  | "navigation_unconfirmed"
  | "browser_transport_failed"
  | "browser_disconnected";

export type BrowserReadiness =
  | { status: "ready"; conversationUrl: string; conversationKey: string }
  | { status: "generation_active"; conversationUrl: string; conversationKey: string }
  | { status: BrowserReadinessStatus; detail?: string };

export class BrowserReadinessError extends Error {
  constructor(readonly readiness: BrowserReadiness["status"]) {
    super(`Reviewer browser is not ready: ${readiness}.`);
    this.name = "BrowserReadinessError";
  }
}

export function normalizePromptText(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim();
}

export function promptNormalizedSha256(value: string): string {
  return createHash("sha256").update(normalizePromptText(value), "utf8").digest("hex");
}
