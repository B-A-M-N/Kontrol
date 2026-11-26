/**
 * Canonical review-routing defaults shared across every entry point:
 *   - dispatch planner (`src/bridge/dispatch/review-route-planner.ts`)
 *   - route materializer (`src/review-routing/materializer.ts`)
 *   - `configure_review_loop` MCP tool (`src/bridge/handoff-tools/route-tools.ts`)
 *   - `kontrol review-loop` CLI (`src/cli.ts`)
 *   - `WebUiReviewBootstrap` (`src/webui-projects/bootstrap.ts`)
 */
import type { WebUiConversationMode } from "../webui-projects/types.js";
import type { ReviewDeliveryTransport, ReviewRoutePurpose } from "../review-handoff/route-store.js";

export const DEFAULT_REVIEW_LOOP_MAX_ROUNDS = 5;
export const DEFAULT_SUPERVISOR_MAX_ROUNDS = 10;

export function resolveDefaultMaxRounds(purpose: ReviewRoutePurpose = "review_loop"): number {
  return purpose === "supervisor_transport"
    ? DEFAULT_SUPERVISOR_MAX_ROUNDS
    : DEFAULT_REVIEW_LOOP_MAX_ROUNDS;
}

export function resolveDefaultConversationMode(input: {
  transport: ReviewDeliveryTransport;
  hasProjectBinding: boolean;
  /** Whether the selected native provider supports `persistent_session_thread` (defaults true for supported native providers). */
  supportsPersistentSessionThread?: boolean;
}): WebUiConversationMode {
  switch (input.transport) {
    case "mcp_app":
      return "pinned_conversation";
    case "native_cdp":
      if (input.hasProjectBinding) return "persistent_project_thread";
      return input.supportsPersistentSessionThread !== false
        ? "persistent_session_thread"
        : "isolated_review";
    case "manual":
      return "isolated_review";
  }
}

export interface VerifiedReviewerContext {
  readonly principalId: string;
  readonly contextId: string;
  readonly source: "trusted_owner" | "transport_session" | "authenticated_principal";
  readonly authenticated: true;
}

/**
 * Syntactic hygiene guard only — rejects blank strings and known non-interactive
 * placeholders. Do NOT use this alone as an authentication boundary; interactive
 * MCP routes should consume a `VerifiedReviewerContext` produced by the server's
 * authenticated connection-context machinery.
 */
export function isActionableReviewerContext(contextId?: string | null): contextId is string {
  const trimmed = contextId?.trim();
  if (!trimmed) return false;
  if (trimmed === "unknown-owner" || trimmed === "local-cli-operator") return false;
  if (trimmed.startsWith("cli:")) return false;
  return true;
}
