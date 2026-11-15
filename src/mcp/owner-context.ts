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
  conversationId?: string;
  conversationLabel?: string;
}): string | undefined {
  const trusted = context.trustedOwnerContextId?.trim();
  if (trusted) return trusted;
  const principal = (context.principalId ?? context.authenticatedPrincipalId)?.trim();
  const transport = (context.transportSessionId ?? context.mcpSessionId)?.trim();
  if (!transport) return undefined;
  return principal
    ? `${VERSIONED_OWNER_PREFIX}principal:${principal}|transport:${transport}`
    : `${VERSIONED_OWNER_PREFIX}transport:${transport}`;
}
