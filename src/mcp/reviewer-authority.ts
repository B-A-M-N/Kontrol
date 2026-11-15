/**
 * Central reviewer-authorization resolver.
 *
 * The MCP surface has two transports: the legacy stateful transport (a
 * persistent, server-issued `mcpSessionId`) and the modern stateless transport
 * (per-request execution, no persistent session id). Downstream tools used to
 * equate "has a persistent session id" with "is an authorized reviewer", so a
 * perfectly valid stateless reviewer was rejected as having no identity.
 *
 * This module makes the authority explicit. Every reviewer-only tool consumes
 * `resolveReviewerAuthority` instead of re-interpreting `principalRole`,
 * `mcpSessionId`, and owner state independently.
 *
 * Invariants:
 *   - A missing identity never silently becomes the global recovery row.
 *   - Global recovery is an explicit, separately granted authority.
 *   - A stateless request is scoped by a trusted review context, never by a
 *     manufactured session id.
 */
import type { ConnectionContext } from "./connection-context.js";
import { mcpOwnerContextId } from "./owner-context.js";

export type ReviewerAuthorityReason =
  | "role_forbidden"
  | "reviewer_identity_unavailable"
  | "review_context_missing"
  | "review_scope_forbidden";

export type ReviewerAuthority =
  | {
      kind: "stateful";
      principalId: string;
      mcpSessionId: string;
      /** Durable owner scope; undefined means the intentional global surface. */
      ownerContextId: string | undefined;
    }
  | {
      kind: "stateless_scoped";
      principalId: string;
      /** Trusted review context (conversation or server-issued correlation). */
      reviewContextId: string;
      ownerContextId: string;
    }
  | {
      kind: "global_recovery";
      principalId: string;
      ownerContextId: undefined;
    }
  | { kind: "none"; reason: ReviewerAuthorityReason };

export interface ReviewerAuthorityConfig {
  principalRole?: string;
  connectionContext?: ConnectionContext;
  /** Fallback durable owner recorded by the caller, if any. */
  ownerContextId?: string;
  /**
   * Explicit global-recovery grant. Callers set this only for the intentionally
   * permissive local/tunnel reviewer credential; it is never inferred from the
   * absence of a transport identity.
   */
  globalRecoveryAllowed?: boolean;
}

/**
 * Resolve the reviewer authority for one request. Pure and total: it never
 * throws and always returns a discriminated result the tools can render.
 */
export function resolveReviewerAuthority(config: ReviewerAuthorityConfig): ReviewerAuthority {
  if (config.principalRole !== "reviewer") {
    return { kind: "none", reason: "role_forbidden" };
  }
  const ctx = config.connectionContext;
  const principal = (ctx?.authenticatedPrincipalId ?? "").trim();
  const transport = ctx?.mcpSessionId?.trim();
  const conversation = ctx?.conversationId?.trim();
  const correlation = ctx?.approvalCorrelationId?.trim();

  // Legacy stateful transport: the persistent session id is the scope. A
  // stateful reviewer with no conversation is the intentional global surface,
  // matching the durable owner semantics.
  if (transport) {
    const ownerContextId = ctx && !ctx.conversationId?.trim()
      ? undefined
      : (mcpOwnerContextId(ctx ?? {}) ?? config.ownerContextId);
    return {
      kind: "stateful",
      principalId: principal,
      mcpSessionId: transport,
      ownerContextId,
    };
  }

  // Modern stateless transport: scope by a trusted review context. The
  // conversation scope is the durable owner format already recorded on
  // approvals, so it wins; a bare server-issued correlation is the fallback
  // when no conversation is present.
  if (conversation) {
    return {
      kind: "stateless_scoped",
      principalId: principal,
      reviewContextId: conversation,
      ownerContextId: mcpOwnerContextId(ctx ?? {}) ?? `conversation:${conversation}`,
    };
  }
  if (correlation) {
    return {
      kind: "stateless_scoped",
      principalId: principal,
      reviewContextId: correlation,
      ownerContextId: `principal:${principal}|review:${correlation}`,
    };
  }

  // No scoped identity. Global recovery is allowed only when the caller
  // authenticates with the explicitly permissive local/tunnel reviewer
  // credential (or the caller granted it directly). It is never inferred from
  // the mere absence of a transport identity.
  const globalAllowed = config.globalRecoveryAllowed
    || ctx?.authSource === "reviewer_token"
    || ctx?.authSource === "tunnel_reviewer";
  if (globalAllowed) {
    return { kind: "global_recovery", principalId: principal, ownerContextId: undefined };
  }
  return { kind: "none", reason: "reviewer_identity_unavailable" };
}

/** Stable, actionable error text for a denied authority. */
export function reviewerAuthorityErrorText(authority: { kind: "none"; reason: ReviewerAuthorityReason }): string {
  switch (authority.reason) {
    case "role_forbidden":
      return "Forbidden: this tool requires reviewer authority.";
    case "reviewer_identity_unavailable":
      return "Forbidden: the authenticated reviewer identity is unavailable on this transport. Reconnect with a review context or use a scoped reviewer connection.";
    case "review_context_missing":
      return "Forbidden: this reviewer connection has no review-context binding.";
    case "review_scope_forbidden":
      return "Forbidden: the requested scope is outside this reviewer's authority.";
  }
}
