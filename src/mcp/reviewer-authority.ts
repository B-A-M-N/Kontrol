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
  | "review_context_invalid"
  | "review_context_expired"
  | "review_context_revoked"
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
      /** Server-issued trusted review context ID. */
      reviewContextId: string;
      ownerContextId: string;
    }
  | {
      kind: "external_enrollment";
      principalId: string;
      enrollmentId: string;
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
  if (ctx?.reviewerContextDenialReason) {
    return { kind: "none", reason: ctx.reviewerContextDenialReason };
  }
  const principal = (ctx?.authenticatedPrincipalId ?? "").trim();
  const externalEnrollmentId = ctx?.externalEnrollmentId?.trim();
  if (externalEnrollmentId && principal) {
    return {
      kind: "external_enrollment",
      principalId: principal,
      enrollmentId: externalEnrollmentId,
      ownerContextId: `enrollment:${externalEnrollmentId}`,
    };
  }
  const transport = (ctx?.transportSessionId ?? ctx?.mcpSessionId)?.trim();
  const trustedOwner = ctx?.trustedOwnerContextId?.trim();
  const correlation = ctx?.approvalCorrelationId?.trim();
  const globalAllowed = Boolean(config.globalRecoveryAllowed || ctx?.globalRecoveryCapability);

  // A presented scoped/review-thread context always narrows authority. An
  // explicit global recovery grant wins over the generic transport owner only
  // when no scoped capability was presented for this request.
  const scopedContextPresented = ctx?.reviewerContextScope === "scoped"
    || ctx?.reviewerContextScope === "review_thread"
    || (ctx?.reviewerContextScope !== "global_recovery"
      && Boolean(trustedOwner || correlation || ctx?.reviewerContextId?.trim()));
  if (globalAllowed && !principal && !scopedContextPresented) {
    return { kind: "none", reason: "reviewer_identity_unavailable" };
  }
  if (globalAllowed && Boolean(principal) && !scopedContextPresented
    && (ctx?.reviewerContextScope === "global_recovery" || !ctx?.reviewerContextScope)) {
    return { kind: "global_recovery", principalId: principal, ownerContextId: undefined };
  }

  // Legacy stateful transport: the persistent server-issued session id is the
  // scope. A stateful reviewer with no trusted scoped context and explicit
  // global capability (or legacy local stateful transport) keeps its
  // intentional global surface, while a trustedOwnerContextId scopes it.
  if (transport) {
    const ownerContextId = trustedOwner ?? config.ownerContextId;
    return {
      kind: "stateful",
      principalId: principal,
      mcpSessionId: transport,
      ownerContextId,
    };
  }

  // Modern stateless transport: scope ONLY by a server-issued trusted review
  // context or server-issued correlation — NEVER by client-supplied
  // conversationId headers.
  if (trustedOwner) {
    return {
      kind: "stateless_scoped",
      principalId: principal,
      reviewContextId: ctx?.reviewerContextId?.trim() || trustedOwner,
      ownerContextId: trustedOwner,
    };
  }
  if (correlation && principal) {
    return {
      kind: "stateless_scoped",
      principalId: principal,
      reviewContextId: correlation,
      ownerContextId: `v2:principal:${principal}|review:${correlation}`,
    };
  }

  // No scoped identity. Global recovery is allowed ONLY via an explicit
  // global-recovery capability (never inferred from missing context).
  if (globalAllowed && !scopedContextPresented) {
    return { kind: "global_recovery", principalId: principal, ownerContextId: undefined };
  }
  return { kind: "none", reason: "review_context_missing" };
}

/** Stable, actionable error text for a denied authority. */
export function reviewerAuthorityErrorText(authority: { kind: "none"; reason: ReviewerAuthorityReason }): string {
  switch (authority.reason) {
    case "role_forbidden":
      return "[role_forbidden] Forbidden: this tool requires reviewer authority.";
    case "reviewer_identity_unavailable":
      return "[reviewer_identity_unavailable] Forbidden: the authenticated reviewer identity is unavailable on this transport. Reconnect with a review context or use a scoped reviewer connection.";
    case "review_context_missing":
      return "[review_context_missing] Forbidden: this reviewer connection has no server-issued review-context binding.";
    case "review_context_invalid":
      return "[review_context_invalid] Forbidden: the presented review-context capability is invalid.";
    case "review_context_expired":
      return "[review_context_expired] Forbidden: the presented review-context capability has expired.";
    case "review_context_revoked":
      return "[review_context_revoked] Forbidden: the presented review-context capability has been revoked.";
    case "review_scope_forbidden":
      return "[review_scope_forbidden] Forbidden: the requested scope is outside this reviewer's authority.";
  }
}
