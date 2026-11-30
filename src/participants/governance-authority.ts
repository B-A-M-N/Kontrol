/**
 * Explicit Operator Governance Authority for Federated Participants (F-019).
 *
 * Security invariants:
 * - Enrollment approval, capability grant mutation, credential rotation,
 *   participant revocation, and workspace-scope administration require explicit
 *   operator governance authority — NEVER ordinary model-only reviewer authority,
 *   automated WebUI sessions, workers, peers, or federated participants.
 * - Authenticated operator surfaces:
 *     - Local/tunnel operator admin token (`reviewer_token`, `tunnel_reviewer`)
 *     - OAuth owner/admin token carrying broad `kontrol` or explicit
 *       `kontrol:admin` / `kontrol:participant_governance` scopes (NOT narrow
 *       `kontrol:review`-only tokens)
 *     - Explicit operator-only in-process harness where `connectionContext` is
 *       absent and `principalRole === "reviewer"`
 */
import type { BridgeConfig } from "../bridge/context.js";
import type { ConnectionContext } from "../mcp/connection-context.js";
import type { ParticipantGovernanceCapability } from "./types.js";
import {
  OPERATOR_OAUTH_GOVERNANCE_SCOPES,
  isVerifiedTrustedOperator,
} from "./trusted-operator.js";

// K-148 decomposition: the transport-agnostic trusted-operator predicate and
// the operator OAuth governance scope set live in ./trusted-operator.js.
export { OPERATOR_OAUTH_GOVERNANCE_SCOPES, isVerifiedTrustedOperator };

export interface GovernanceAuthorizationResult {
  allowed: boolean;
  reason?: string;
  operatorPrincipalId?: string;
  capability: ParticipantGovernanceCapability;
}

export function authorizeParticipantGovernance(
  config: Pick<BridgeConfig, "principalRole" | "principalId" | "connectionContext">,
  capability: ParticipantGovernanceCapability,
): GovernanceAuthorizationResult {
  const ctx = config.connectionContext;
  if (ctx?.participantAuthError) {
    return {
      allowed: false,
      capability,
      reason: `Forbidden: participant transport authentication failed (${ctx.participantAuthError}); operator governance capability '${capability}' denied.`,
    };
  }
  if (ctx?.authenticatedParticipant) {
    return {
      allowed: false,
      capability,
      reason: `Forbidden: federated participant ${ctx.authenticatedParticipant.participantId} cannot exercise operator governance capability '${capability}'.`,
    };
  }
  if (ctx?.webuiAutomation === true || ctx?.authSource === "webui_reviewer_token") {
    return {
      allowed: false,
      capability,
      reason: `Forbidden: automated WebUI reviewer sessions cannot exercise operator governance capability '${capability}'.`,
    };
  }
  if (config.principalRole !== "reviewer") {
    return {
      allowed: false,
      capability,
      reason: `Forbidden: operator governance capability '${capability}' requires authenticated operator authority (current role: ${config.principalRole ?? "unknown"}).`,
    };
  }

  // If no HTTP connectionContext is attached, this is an explicit local operator
  // in-process harness with principalRole === "reviewer".
  if (!ctx) {
    return {
      allowed: true,
      capability,
      operatorPrincipalId: config.principalId ?? "operator",
    };
  }

  if (ctx.authSource === "reviewer_token" || ctx.authSource === "tunnel_reviewer") {
    return {
      allowed: true,
      capability,
      operatorPrincipalId: ctx.authenticatedPrincipalId ?? config.principalId ?? ctx.authSource,
    };
  }

  if (ctx.authSource === "oauth") {
    const scopes = ctx.oauthScopes ?? [];
    const hasGovernanceScope = scopes.some((scope) => OPERATOR_OAUTH_GOVERNANCE_SCOPES.has(scope));
    if (!hasGovernanceScope) {
      return {
        allowed: false,
        capability,
        reason: `Forbidden: OAuth reviewer lacks operator governance scope required for '${capability}' (model-only review authority is insufficient).`,
      };
    }
    return {
      allowed: true,
      capability,
      operatorPrincipalId: ctx.authenticatedPrincipalId ?? config.principalId ?? "oauth-operator",
    };
  }

  return {
    allowed: false,
    capability,
    reason: `Forbidden: auth source '${ctx.authSource ?? "unknown"}' is not authorized for operator governance capability '${capability}'.`,
  };
}
