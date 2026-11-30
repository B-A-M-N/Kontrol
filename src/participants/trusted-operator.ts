/**
 * Canonical transport-agnostic trusted-operator identity predicate
 * (K-WAKE-MI-006). Extracted from governance-authority.ts to keep each
 * module under its decomposition ratchet; consumed by both participant
 * governance authorization and reviewer-invocation authority.
 *
 * True ONLY when the connection carries verified operator credentials
 * (local reviewer token, trusted tunnel reviewer, or OAuth with an operator
 * governance scope) and is NOT restricted to an external reviewer catalog,
 * automated WebUI reviewer, federated participant, or worker.
 */
import type { ConnectionContext } from "../mcp/connection-context.js";

/** OAuth scopes that carry operator governance authority. */
export const OPERATOR_OAUTH_GOVERNANCE_SCOPES: ReadonlySet<string> = new Set([
  "kontrol",
  "kontrol:admin",
  "kontrol:participant_governance",
]);

export function isVerifiedTrustedOperator(ctx?: ConnectionContext): boolean {
  if (!ctx) return false;
  if (ctx.participantAuthError) return false;
  if (ctx.authenticatedParticipant) return false;
  if (ctx.webuiAutomation === true || ctx.authSource === "webui_reviewer_token") return false;
  if (
    ctx.invocationReviewerCatalog === true
    || ctx.effectiveMcpProfile === "external_invocation_reviewer"
    || ctx.authSource === "external_reviewer_token"
  ) {
    return false;
  }
  if (ctx.authenticatedRole !== "reviewer") return false;
  if (ctx.authSource === "reviewer_token" || ctx.authSource === "tunnel_reviewer") {
    return true;
  }
  if (ctx.authSource === "oauth") {
    const scopes = ctx.oauthScopes ?? [];
    return scopes.some((scope) => OPERATOR_OAUTH_GOVERNANCE_SCOPES.has(scope));
  }
  return false;
}
