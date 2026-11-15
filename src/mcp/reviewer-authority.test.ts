/**
 * Reviewer-authority resolver contracts.
 *
 * The modern stateless transport has no persistent mcpSessionId. These cases
 * pin the distinction between an authenticated principal, a stateful transport,
 * a stateless scoped review context, and the explicitly granted global
 * recovery surface — and prove a missing identity is never silently treated
 * as global.
 */
import assert from "node:assert/strict";
import { resolveReviewerAuthority, reviewerAuthorityErrorText } from "./reviewer-authority.js";

const base = { principalRole: "reviewer" as const };

{
  // A non-reviewer is a role failure, not an identity failure.
  const authority = resolveReviewerAuthority({ ...base, principalRole: "client" });
  assert.equal(authority.kind, "none");
  assert.equal(authority.reason, "role_forbidden");
}

{
  // Stateful transport, no conversation: the intentional global surface.
  const authority = resolveReviewerAuthority({
    ...base,
    connectionContext: { authenticatedPrincipalId: "p1", mcpSessionId: "sess-1" },
  });
  assert.equal(authority.kind, "stateful");
  assert.equal(authority.mcpSessionId, "sess-1");
  assert.equal(authority.ownerContextId, undefined);
}

{
  // Stateful transport with an untrusted conversationId header: conversationId
  // is attribution only and never alters ownerContextId.
  const authority = resolveReviewerAuthority({
    ...base,
    connectionContext: { authenticatedPrincipalId: "p1", mcpSessionId: "sess-1", conversationId: "conv-1" },
  });
  assert.equal(authority.kind, "stateful");
  assert.equal(authority.ownerContextId, undefined);
}

{
  // Stateless request with ONLY an untrusted conversationId header must fail
  // closed — conversation headers never establish reviewer authority.
  const authority = resolveReviewerAuthority({
    ...base,
    connectionContext: { authenticatedPrincipalId: "p1", authSource: "oauth", conversationId: "conv-1" },
  });
  assert.equal(authority.kind, "none");
  assert.equal(authority.reason, "review_context_missing");
}

{
  // Stateless scoped by a server-issued trustedOwnerContextId.
  const authority = resolveReviewerAuthority({
    ...base,
    connectionContext: {
      authenticatedPrincipalId: "p1",
      reviewerContextId: "rc_1",
      trustedOwnerContextId: "v2:principal:p1|ctx:rc_1",
    },
  });
  assert.equal(authority.kind, "stateless_scoped");
  assert.equal(authority.reviewContextId, "rc_1");
  assert.equal(authority.ownerContextId, "v2:principal:p1|ctx:rc_1");
}

{
  // Stateless scoped by a server-issued approval correlation.
  const authority = resolveReviewerAuthority({
    ...base,
    connectionContext: { authenticatedPrincipalId: "p1", approvalCorrelationId: "corr-1" },
  });
  assert.equal(authority.kind, "stateless_scoped");
  assert.equal(authority.ownerContextId, "v2:principal:p1|review:corr-1");
}

{
  // Explicit global-recovery capability is honored.
  const authority = resolveReviewerAuthority({
    ...base,
    connectionContext: { authenticatedPrincipalId: "p1", authSource: "reviewer_token", globalRecoveryCapability: true },
  });
  assert.equal(authority.kind, "global_recovery");
  assert.equal(authority.ownerContextId, undefined);
}

{
  // Revoked or expired reviewer-context capability fails closed even if
  // globalRecoveryCapability would otherwise apply.
  const revoked = resolveReviewerAuthority({
    ...base,
    connectionContext: {
      authenticatedPrincipalId: "p1",
      authSource: "reviewer_token",
      globalRecoveryCapability: false,
      reviewerContextDenialReason: "review_context_revoked",
    },
  });
  assert.equal(revoked.kind, "none");
  assert.equal(revoked.reason, "review_context_revoked");
  assert.match(reviewerAuthorityErrorText(revoked), /\[review_context_revoked\]/);
}

{
  // Stateless with no scope and no explicit grant: missing review context,
  // never global.
  const authority = resolveReviewerAuthority({
    ...base,
    connectionContext: { authenticatedPrincipalId: "p1", authSource: "oauth" },
  });
  assert.equal(authority.kind, "none");
  assert.equal(authority.reason, "review_context_missing");
  assert.match(reviewerAuthorityErrorText(authority), /\[review_context_missing\]/);
  assert.doesNotMatch(reviewerAuthorityErrorText(authority), /different role/);
}

{
  // An explicit global-recovery grant is honored for a stateless principal.
  const authority = resolveReviewerAuthority({
    ...base,
    connectionContext: { authenticatedPrincipalId: "p1", authSource: "oauth" },
    globalRecoveryAllowed: true,
  });
  assert.equal(authority.kind, "global_recovery");
}

console.log("reviewer-authority: all assertions passed");
