export const VERSIONED_OWNER_PREFIX = "v2:";

export function isLegacyOwnerContextId(ownerId?: string): boolean {
  const trimmed = ownerId?.trim();
  return Boolean(trimmed && !trimmed.startsWith(VERSIONED_OWNER_PREFIX));
}

/**
 * Canonical owner identity for server-trusted context or transport-scoped MCP state.
 * Client-supplied conversation headers (`conversationId` / `conversationLabel`) are
 * attribution metadata only and NEVER participate in ownership derivation.
 */
export function mcpOwnerContextId(context: {
  trustedOwnerContextId?: string;
  transportSessionId?: string;
  mcpSessionId?: string;
  principalId?: string;
  authenticatedPrincipalId?: string;
  /**
   * K-REV-028A: stable logical client identity (x-kontrol-client-instance,
   * server-normalized via logicalClientIdentity). Bridges approval continuity
   * across transport replacement exactly like the pre-existing logical
   * continuity index. clientInfo fallback NEVER produces one.
   */
  stableClientId?: string;
  conversationId?: string;
  conversationLabel?: string;
}): string | undefined {
  const trusted = context.trustedOwnerContextId?.trim();
  if (trusted) return trusted;
  const principal = (context.principalId ?? context.authenticatedPrincipalId)?.trim();
  const transport = (context.transportSessionId ?? context.mcpSessionId)?.trim();
  if (principal) {
    // K-REV-028A: a server-authenticated principal is the continuity subject.
    // Ownership is principal-scoped — NOT transport-pinned — so an authorized
    // reconnect (same verified principal, new transport) keeps operation
    // continuity, while a different or absent principal never coalesces.
    // Consumption still revalidates principal + workspace + operation at the
    // durable row, so principal-scoping never widens authorization.
    return `${VERSIONED_OWNER_PREFIX}principal:${principal}`;
  }
  const stable = context.stableClientId?.trim();
  if (stable) {
    // Instance-scoped continuity: same declared logical client, fresh
    // transport. Narrower than a server-verified context, strictly more
    // specific than a disposable transport id.
    return `${VERSIONED_OWNER_PREFIX}instance:${stable}`;
  }
  if (!transport) return undefined;
  return `${VERSIONED_OWNER_PREFIX}transport:${transport}`;
}
