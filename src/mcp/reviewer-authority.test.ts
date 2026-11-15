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
  // Stateful transport with a conversation: conversation-scoped owner.
  const authority = resolveReviewerAuthority({
    ...base,
    connectionContext: { authenticatedPrincipalId: "p1", mcpSessionId: "sess-1", conversationId: "conv-1" },
  });
  assert.equal(authority.kind, "stateful");
  assert.equal(authority.ownerContextId, "principal:p1|conversation:conv-1");
}

{
  // Stateless scoped by conversation — the case the old mcpSessionId gate
  // rejected.
  const authority = resolveReviewerAuthority({
    ...base,
    connectionContext: { authenticatedPrincipalId: "p1", conversationId: "conv-1" },
  });
  assert.equal(authority.kind, "stateless_scoped");
  assert.equal(authority.reviewContextId, "conv-1");
  assert.equal(authority.ownerContextId, "principal:p1|conversation:conv-1");
}

{
  // Stateless scoped by a server-issued approval correlation.
  const authority = resolveReviewerAuthority({
    ...base,
    connectionContext: { authenticatedPrincipalId: "p1", approvalCorrelationId: "corr-1" },
  });
  assert.equal(authority.kind, "stateless_scoped");
  assert.equal(authority.ownerContextId, "principal:p1|review:corr-1");
}

{
  // Stateless with no scope and a local reviewer credential: explicit global
  // recovery, not an inferred one.
  const authority = resolveReviewerAuthority({
    ...base,
    connectionContext: { authenticatedPrincipalId: "p1", authSource: "reviewer_token" },
  });
  assert.equal(authority.kind, "global_recovery");
  assert.equal(authority.ownerContextId, undefined);
}

{
  // Stateless with no scope and no explicit grant: missing identity, never
  // global.
  const authority = resolveReviewerAuthority({
    ...base,
    connectionContext: { authenticatedPrincipalId: "p1", authSource: "oauth" },
  });
  assert.equal(authority.kind, "none");
  assert.equal(authority.reason, "reviewer_identity_unavailable");
  assert.match(reviewerAuthorityErrorText(authority), /identity is unavailable/);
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
