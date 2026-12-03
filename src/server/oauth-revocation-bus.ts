/**
 * K-REV-002: In-process notification bus connecting committed OAuth authority
 * changes (client revocation, token revocation, restrictive scope ceilings) to
 * active MCP session/transport invalidation.
 *
 * The OAuth provider publishes AFTER the durable store mutation commits; the
 * MCP HTTP layer subscribes and force-terminates affected sessions. This is
 * deliberately not an event emitter with wildcard semantics: subscribers get
 * the exact clientIds and token fingerprint scopes so matching is precise and
 * idempotent.
 *
 * Bounded reconciliation: the publisher must never throw into the OAuth
 * mutation path, and subscriber callbacks must never block it — failures are
 * logged by the subscriber, not propagated here.
 */

export interface OAuthAuthorityChange {
  kind: "client_revoked" | "token_revoked" | "scope_ceiling_narrowed";
  /** Affected OAuth client id(s). */
  clientIds: string[];
  /** For token_revoked / scope_ceiling_narrowed: the new scope ceiling, when applicable. */
  narrowedScopes?: string[];
}

type Listener = (change: OAuthAuthorityChange) => void;

const listeners = new Set<Listener>();

export function onOAuthAuthorityChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishOAuthAuthorityChange(change: OAuthAuthorityChange): void {
  for (const listener of [...listeners]) {
    try {
      listener(change);
    } catch {
      // A failing subscriber must never break the OAuth mutation that already
      // committed. The subscriber owns its error handling.
    }
  }
}

/** Test-only: drop every listener so isolated suites never observe each other. */
export function resetOAuthAuthorityListenersForTest(): void {
  listeners.clear();
}
