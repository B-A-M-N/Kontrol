/**
 * K-REV-002/013: instance-scoped notification boundary connecting committed
 * OAuth authority changes (client revocation, token revocation, restrictive
 * scope ceilings) to active MCP session/transport invalidation.
 *
 * The bus is created per server instance (createServer) and handed to both
 * the OAuth provider (publisher) and the MCP HTTP lifecycle (subscriber), so
 * two server instances in one process never observe each other's authority
 * changes and no global listener registry exists to leak.
 *
 * The publisher must never throw into the OAuth mutation path, and subscriber
 * callbacks must never block it — failures are logged by the subscriber, not
 * propagated here.
 */

export interface OAuthAuthorityChange {
  kind: "client_revoked" | "token_revoked" | "scope_ceiling_narrowed";
  /** Affected OAuth client id(s). */
  clientIds: string[];
  /**
   * K-REV-008: for token_revoked, the canonical sha256 fingerprint of the
   * revoked access token — the exact credential identity. Sessions admitted
   * under a different token of the same client MUST NOT be terminated by a
   * single-token revocation.
   */
  accessTokenSha256?: string;
  /** For token_revoked / scope_ceiling_narrowed: the new scope ceiling, when applicable. */
  narrowedScopes?: string[];
}

export type OAuthAuthorityListener = (change: OAuthAuthorityChange) => void;

export interface OAuthAuthorityBus {
  /** Publisher side: the OAuth provider announces committed changes. */
  publish(change: OAuthAuthorityChange): void;
  /** Subscriber side: returns this subscription's disposer. */
  subscribe(listener: OAuthAuthorityListener): () => void;
}

export function createOAuthAuthorityBus(): OAuthAuthorityBus {
  const listeners = new Set<OAuthAuthorityListener>();
  return {
    publish(change: OAuthAuthorityChange): void {
      for (const listener of [...listeners]) {
        try {
          listener(change);
        } catch {
          // A failing subscriber must never break the OAuth mutation that
          // already committed. The subscriber owns its error handling.
        }
      }
    },
    subscribe(listener: OAuthAuthorityListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
